import { createHash } from 'node:crypto';
// Starts the whole system on one machine, wired exactly as on AWS but with stand-ins for the managed parts:
// embedded Postgres for RDS, local/fake-sqs.mjs for SQS, a child process per session for a Fargate task and,
// when no provider key is given, local/fake-openai.mjs for the model.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLlmGateway } from '../llm-gateway/server.mjs';
import { signRegistry } from '../mcp-gateway/registry.mjs';
import { buildRegistry, discover } from '../mcp-gateway/sign-registry.mjs';
import { createMcpGateway, mcpUpstream, postgresAudit } from '../mcp-gateway/server.mjs';
import { createCourseServer } from '../mcp-servers/course.mjs';
import { createPapersServer } from '../mcp-servers/papers.mjs';
import { createServerGateway } from '../server-gateway/server.mjs';
import { localLauncher } from '../server-gateway/launcher.mjs';
import { limits } from '../shared/config.mjs';
import { connect, migrate } from '../shared/db.mjs';
import { createQueue, sqs } from '../shared/queue.mjs';
import { generateKeyPair } from '../shared/tokens.mjs';
import { fakeOpenAI } from './fake-openai.mjs';
import { fakeSqs } from './fake-sqs.mjs';

const up = (server, port = 0) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(server.address().port)); });
const down = server => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); });

export async function startStack({ providerKey = process.env.OPENAI_API_KEY, studentKey = 'local-student-key-0123456789abcdef', publicPort = 0, env = {}, courseTools, papersSearch, registryEdit, version = 'local' } = {}) {
  Object.assign(process.env, env);
  const closers = [];
  // Postgres: DATABASE_URL if one is given (CI service container), else an embedded server in a temp folder.
  let databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tutor-pg-')), port = 20000 + Math.floor(Math.random() * 20000);
    const pg = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password: 'local', port, persistent: false, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    databaseUrl = `postgres://postgres:local@127.0.0.1:${port}/postgres`;
    closers.push(() => pg.stop());
  }
  const pool = connect(databaseUrl); await migrate(pool);
  closers.push(() => pool.end());

  const sqsServer = fakeSqs(); const sqsPort = await up(sqsServer); closers.push(() => down(sqsServer));
  process.env.SQS_ENDPOINT = `http://127.0.0.1:${sqsPort}`;
  const queue = sqs(); const resultsQueueUrl = await createQueue(queue, 'tutor-results');

  let provider = null, baseUrl;
  if (!providerKey) { provider = fakeOpenAI(); baseUrl = `http://127.0.0.1:${await up(provider)}`; closers.push(() => down(provider)); }

  const cards = JSON.parse(fs.readFileSync(new URL('../../samples/sanitized-source-cards.json', import.meta.url), 'utf8'));
  const saveNote = async ({ studentId, title, body }) => (await pool.query('INSERT INTO notes (student_id, title, body) VALUES ($1,$2,$3) RETURNING id', [studentId, title, body])).rows[0].id;
  const course = createCourseServer({ cards, saveNote, ...(courseTools ? { tools: courseTools } : {}) });
  const papers = createPapersServer(papersSearch ? { search: papersSearch } : {});
  const serverUrls = { course: `http://127.0.0.1:${await up(course)}/mcp`, papers: `http://127.0.0.1:${await up(papers)}/mcp` };
  closers.push(() => down(course), () => down(papers));

  // Local keys are throwaway. The committed registry keeps its flags; hashes are re-pinned from the code
  // actually running and signed with a local key, the same steps the owner's signing tool performs.
  const sts = generateKeyPair(), registryKeys = generateKeyPair();
  const committed = JSON.parse(fs.readFileSync(new URL('../mcp-gateway/registry.json', import.meta.url), 'utf8'));
  let { registry } = buildRegistry(committed, await discover({ course: serverUrls.course, papers: serverUrls.papers }, mcpUpstream(undefined)));
  if (registryEdit) registry = registryEdit(registry) ?? registry;
  const config = limits();
  const mcpGateway = createMcpGateway({ publicKey: sts.publicKey, registry: signRegistry(registry, registryKeys.privateKey), registryPublicKey: registryKeys.publicKey, serverUrls, upstream: mcpUpstream(undefined), audit: postgresAudit(pool), config, cacheMs: 0 });
  const llmGateway = createLlmGateway({ publicKey: sts.publicKey, providerKey: providerKey ?? 'fake', ...(baseUrl ? { baseUrl } : {}), config });
  const mcpPort = await up(mcpGateway), llmPort = await up(llmGateway);
  closers.push(() => down(mcpGateway), () => down(llmGateway));

  const launcher = localLauncher();
  const gateway = createServerGateway({ pool, queue, launcher, privateKey: sts.privateKey, publicKey: sts.publicKey, studentKeySha256: createHash('sha256').update(studentKey).digest('hex'), resultsQueueUrl, llmUrl: `http://127.0.0.1:${llmPort}`, config, version });
  const internalPort = await up(gateway.internalServer);
  // What an agent container is told about the world (see launcher.mjs: it gets nothing else).
  Object.assign(process.env, { SERVER_INTERNAL_URL: `http://127.0.0.1:${internalPort}`, LLM_GATEWAY_URL: `http://127.0.0.1:${llmPort}`, MCP_GATEWAY_URL: `http://127.0.0.1:${mcpPort}`, RESULTS_QUEUE_URL: resultsQueueUrl, APP_VERSION: version });
  const port = await up(gateway.publicServer, publicPort);
  gateway.start();
  closers.push(async () => { await gateway.stop(); launcher.stopAll(); await down(gateway.publicServer); await down(gateway.internalServer); });

  return {
    url: `http://127.0.0.1:${port}`, studentKey, pool, gateway, launcher, provider, sts, serverUrls, sqsServer, llmUrl: `http://127.0.0.1:${llmPort}`, mcpUrl: `http://127.0.0.1:${mcpPort}`, usingFakeProvider: !providerKey,
    async stop() { for (const close of closers.reverse()) await Promise.race([Promise.resolve().then(close).catch(() => {}), new Promise(r => setTimeout(r, 5000))]); },
  };
}
