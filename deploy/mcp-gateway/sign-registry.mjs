// Owner's tool: read what each MCP server offers right now, show what changed since the last review,
// pin the new hashes and sign the registry. Run it only after reading the diff it prints.
//   node mcp-gateway/sign-registry.mjs                      discover, keep earlier enable/disable choices, sign
//   node mcp-gateway/sign-registry.mjs --enable course.search_sources,papers.search_papers
// A tool the registry has not seen before is added DISABLED: discovery does not imply exposure.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { scanForInjection } from '../shared/guard.mjs';
import { generateKeyPair } from '../shared/tokens.mjs';
import { signRegistry, toolHash } from './registry.mjs';
import { mcpUpstream } from './server.mjs';

export async function discover(serverUrls, upstream = mcpUpstream()) {
  const found = {};
  for (const [name, url] of Object.entries(serverUrls)) found[name] = (await upstream.listTools(url, 15000)).map(t => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? {} }));
  return found;
}

export function buildRegistry(existing, discovered, enable = []) {
  const changes = [];
  const servers = {};
  for (const [serverName, tools] of Object.entries(discovered)) {
    const before = existing?.servers?.[serverName] ?? {};
    const entry = { owner: before.owner ?? 'unassigned', data_trust: before.data_trust ?? 'external', tools: {} };
    for (const definition of tools) {
      const old = before.tools?.[definition.name], sha256 = toolHash(definition), id = `${serverName}.${definition.name}`;
      const scan = scanForInjection(definition.description);
      if (scan.flagged) throw new Error(`${id}: description contains instructions (${scan.hits.join(', ')}). Refusing to sign.`);
      if (!old) changes.push({ tool: id, change: 'new', description: definition.description });
      else if (old.sha256 !== sha256) changes.push({ tool: id, change: 'definition changed', before: old.definition?.description, after: definition.description });
      // An unknown tool is the most restricted kind until its owner says otherwise.
      entry.tools[definition.name] = { enabled: enable.includes(id) || old?.enabled === true, effect: old?.effect ?? 'write', ...(old?.inject ? { inject: old.inject } : {}), sha256, definition };
    }
    for (const gone of Object.keys(before.tools ?? {}).filter(t => !entry.tools[t])) changes.push({ tool: `${serverName}.${gone}`, change: 'removed by server' });
    servers[serverName] = entry;
  }
  return { registry: { version: 1, reviewed_at: new Date().toISOString().slice(0, 10), policy: existing?.policy ?? { block_writes_after_external: true }, servers }, changes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { requireInstructor } = await import('../../tools/role.mjs');
  requireInstructor('Signing the MCP tool registry');
  const arg = name => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
  const file = new URL('./registry.json', import.meta.url), keyFile = new URL('../private-data/registry-signing-key.pem', import.meta.url), pubFile = new URL('./registry.pub.pem', import.meta.url);
  // By default the servers are started here from the repo's own code, so what gets pinned is what gets deployed.
  const { createCourseServer } = await import('../mcp-servers/course.mjs');
  const { createPapersServer } = await import('../mcp-servers/papers.mjs');
  const started = [createCourseServer({ cards: [], saveNote: async () => 0 }), createPapersServer()];
  const urlsOf = {};
  for (const [i, name] of ['course', 'papers'].entries()) { await new Promise(r => started[i].listen(0, '127.0.0.1', r)); urlsOf[name] = arg(`--${name}`) ?? `http://127.0.0.1:${started[i].address().port}/mcp`; }
  const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  const { registry, changes } = buildRegistry(existing, await discover(urlsOf, mcpUpstream(undefined)), (arg('--enable') ?? '').split(',').filter(Boolean));
  started.forEach(s => { s.close(); s.closeAllConnections(); });
  let privateKey = process.env.REGISTRY_SIGNING_KEY;
  if (!privateKey && fs.existsSync(keyFile)) privateKey = fs.readFileSync(keyFile, 'utf8');
  if (!privateKey) {
    const pair = generateKeyPair(); privateKey = pair.privateKey;
    fs.mkdirSync(new URL('../private-data/', import.meta.url), { recursive: true });
    fs.writeFileSync(keyFile, pair.privateKey, { mode: 0o600 }); fs.writeFileSync(pubFile, pair.publicKey);
    console.log('Created a registry signing key in deploy/private-data (git-ignored). Public half: mcp-gateway/registry.pub.pem');
  }
  console.log(changes.length ? 'Changes since the last signed registry:\n' + JSON.stringify(changes, null, 2) : 'No tool definitions changed.');
  fs.writeFileSync(file, JSON.stringify(signRegistry(registry, privateKey), null, 2) + '\n');
  for (const [s, server] of Object.entries(registry.servers)) for (const [t, tool] of Object.entries(server.tools)) console.log(`${tool.enabled ? 'enabled ' : 'DISABLED'}  ${tool.effect.padEnd(5)}  ${s}.${t}  ${tool.sha256.slice(0, 12)}`);
  console.log('Signed deploy/mcp-gateway/registry.json');
  setTimeout(() => process.exit(0), 200);
}
