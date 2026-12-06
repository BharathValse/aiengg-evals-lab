// The one MCP gateway. Agents never talk to an MCP server directly and never supply a server address.
// Per tool call it runs, in order (verify token, then tool access, then redaction, as in Uber's design):
//   1. verify the caller's token (signature, audience "mcp-gateway", expiry)
//   2. registry: the server is a trusted one and the tool has been enabled by its owner
//   3. scope: the token carries mcp:<server>.<tool>
//   4. arguments: shape and size; identity fields are filled from the token, never from the model
//   5. integrity: the tool the server offers right now hashes to the definition pinned in the signed registry
//   6. cross-server rule: a write tool is refused once the task has read from another, external server
//   7. call the server with a timeout
//   8. screen the result: redact secrets, withhold text that carries injected instructions
//   9. write the decision to the audit log
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { limits, required } from '../shared/config.mjs';
import { redactDeep, scanForInjection } from '../shared/guard.mjs';
import { fail, listen, log, readJson, serve } from '../shared/http.mjs';
import { bearer, check, requireScope } from '../shared/tokens.mjs';
import { toolHash, verifyRegistry } from './registry.mjs';

const AUDIENCE = 'mcp-gateway';
const deny = (status, message, code) => fail(status, message, code, { retryable: false });

// Real MCP between the gateway and each server (streamable HTTP, one short connection per request).
export function mcpUpstream(serverKey = process.env.MCP_SERVER_KEY) {
  const withClient = async (url, timeoutMs, work) => {
    const client = new Client({ name: 'mcp-gateway', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { redirect: 'error', headers: serverKey ? { 'x-mcp-server-key': serverKey } : {} } });
    try {
      await client.connect(transport, { timeout: timeoutMs });
      return await work(client);
    } finally { await client.close().catch(() => {}); }
  };
  return {
    listTools: (url, timeoutMs) => withClient(url, timeoutMs, async c => (await c.listTools(undefined, { timeout: timeoutMs })).tools),
    callTool: (url, name, args, timeoutMs) => withClient(url, timeoutMs, c => c.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs })),
  };
}

export function postgresAudit(pool) {
  return {
    record: row => pool.query('INSERT INTO mcp_calls (task_id, session_id, student_id, server, tool, decision, reason, findings, duration_ms) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [row.taskId, row.sessionId ?? null, row.studentId, row.server, row.tool, row.decision, row.reason ?? null, row.findings ? JSON.stringify(row.findings) : null, row.durationMs ?? null]),
    serversRead: async taskId => (await pool.query("SELECT DISTINCT server FROM mcp_calls WHERE task_id = $1 AND decision = 'allowed'", [taskId])).rows.map(r => r.server),
  };
}

export function createMcpGateway({ publicKey, registry, registryPublicKey, serverUrls, upstream = mcpUpstream(), audit, config = limits(), cacheMs = 30000 }) {
  verifyRegistry(registry, registryPublicKey);                       // refuses to start on a tampered registry
  // Reviewed descriptions are screened too: a poisoned description must not have been signed by mistake.
  for (const [s, server] of Object.entries(registry.servers)) for (const [t, tool] of Object.entries(server.tools)) {
    const scan = scanForInjection(tool.definition.description);
    if (tool.enabled && scan.flagged) throw new Error(`Enabled tool ${s}.${t} has instructions in its description: ${scan.hits.join(', ')}`);
  }
  const live = new Map();                                            // server -> { at, tools }
  const liveTools = async name => {
    const cached = live.get(name);
    if (cached && Date.now() - cached.at < cacheMs) return cached.tools;
    const tools = await upstream.listTools(serverUrls[name], config.toolTimeoutSeconds * 1000);
    live.set(name, { at: Date.now(), tools });
    return tools;
  };
  const lookup = (serverName, toolName) => {
    const server = registry.servers[serverName];
    if (!server || !serverUrls[serverName]) throw deny(403, `"${serverName}" is not a trusted MCP server`, 'untrusted_server');
    const tool = server.tools[toolName];
    // Disabled is the default: discovery does not imply exposure.
    if (!tool || tool.enabled !== true) throw deny(403, `Tool ${serverName}.${toolName} is not enabled`, 'tool_disabled');
    return { server, tool };
  };
  // The model sees the reviewed definition from the registry, minus the fields the gateway fills in.
  const forModel = (serverName, toolName, tool) => {
    const schema = structuredClone(tool.definition.inputSchema ?? { type: 'object', properties: {} });
    for (const field of Object.keys(tool.inject ?? {})) {
      delete schema.properties?.[field];
      if (Array.isArray(schema.required)) schema.required = schema.required.filter(r => r !== field);
    }
    return { name: `${serverName}__${toolName}`, server: serverName, tool: toolName, effect: tool.effect, description: tool.definition.description, parameters: schema };
  };

  function listTools(claims) {
    const tools = [];
    for (const [s, server] of Object.entries(registry.servers)) for (const [t, tool] of Object.entries(server.tools)) {
      if (tool.enabled !== true || !serverUrls[s]) continue;
      try { requireScope(claims, `mcp:${s}.${t}`); } catch { continue; }
      tools.push(forModel(s, t, tool));
    }
    return { tools };
  }

  async function callTool(claims, body) {
    const started = Date.now();
    const { server: serverName, tool: toolName } = body;
    const base = { taskId: claims.task_id, sessionId: claims.session_id, studentId: claims.sub, server: String(serverName).slice(0, 80), tool: String(toolName).slice(0, 80) };
    if (!claims.task_id) throw deny(403, 'Token is not bound to a task', 'no_task');
    try {
      const { server, tool } = lookup(serverName, toolName);                                   // 2
      requireScope(claims, `mcp:${serverName}.${toolName}`);                                   // 3
      const args = body.arguments ?? {};                                                       // 4
      if (!args || typeof args !== 'object' || Array.isArray(args) || JSON.stringify(args).length > 20000) throw deny(400, 'Invalid tool arguments', 'invalid_arguments');
      const allowed = new Set(Object.keys(tool.definition.inputSchema?.properties ?? {}));
      for (const key of Object.keys(args)) if (!allowed.has(key)) throw deny(400, `Unknown argument "${key}"`, 'invalid_arguments');
      for (const [field, claim] of Object.entries(tool.inject ?? {})) args[field] = claims[claim];
      const offered = (await liveTools(serverName)).find(t => t.name === toolName);            // 5
      if (!offered) throw deny(409, `Server no longer offers ${serverName}.${toolName}`, 'tool_missing');
      if (toolHash(offered) !== tool.sha256) {
        live.delete(serverName);
        throw deny(409, `Tool ${serverName}.${toolName} changed since it was reviewed; call refused`, 'tool_changed');
      }
      if (tool.effect === 'write' && registry.policy?.block_writes_after_external) {           // 6
        const read = await audit.serversRead(claims.task_id);
        const external = read.filter(s => s !== serverName && registry.servers[s]?.data_trust === 'external');
        if (external.length) throw deny(403, `Write tool refused: this task already read external data from ${external.join(', ')}`, 'cross_server_blocked');
      }
      let result;                                                                              // 7
      try { result = await upstream.callTool(serverUrls[serverName], toolName, args, config.toolTimeoutSeconds * 1000); }
      catch (e) { throw fail(504, `Tool ${serverName}.${toolName} failed or timed out`, 'tool_failed', { retryable: true, cause: e.message }); }
      if (result.isError) throw fail(502, `Tool ${serverName}.${toolName} returned an error`, 'tool_error', { retryable: false });
      const text = (result.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n'); // 8
      let content; try { content = JSON.parse(text); } catch { content = text; }
      const external = server.data_trust === 'external';
      const clean = redactDeep(content, { personal: external });
      const scan = scanForInjection(clean.value);
      const findings = { redactions: clean.found, injection: scan.hits };
      await audit.record({ ...base, decision: 'allowed', findings, durationMs: Date.now() - started }); // 9
      log(AUDIENCE, 'call', { ...base, decision: 'allowed', findings });
      if (scan.flagged) return { server: serverName, tool: toolName, untrusted: true, withheld: true, content: { notice: 'Result withheld: it contained text that reads as instructions.' }, findings };
      return { server: serverName, tool: toolName, untrusted: external, withheld: false, content: clean.value, findings };
    } catch (e) {
      const decision = e.status && e.status < 500 ? 'denied' : 'error';
      await audit.record({ ...base, decision, reason: e.code ?? 'error', durationMs: Date.now() - started }).catch(() => {});
      log(AUDIENCE, 'call', { ...base, decision, reason: e.code ?? e.message });
      throw e;
    }
  }

  return serve(AUDIENCE, async (req, _res, url) => {
    if (req.method !== 'POST') throw fail(405, 'Method not allowed', 'method');
    const claims = check(publicKey, bearer(req), AUDIENCE);                                    // 1
    const body = await readJson(req, config.maxBodyBytes);
    if (url.pathname === '/v1/tools/list') return listTools(claims);
    if (url.pathname === '/v1/tools/call') return callTool(claims, body);
    throw fail(404, 'Not found', 'not_found');
  });
}

export const loadRegistryFile = (path = new URL('./registry.json', import.meta.url)) => JSON.parse(fs.readFileSync(path, 'utf8'));
// MCP_SERVER_URL_COURSE=http://... -> { course: 'http://...' }. Addresses come from deployment config only.
export const serverUrlsFromEnv = (env = process.env) => Object.fromEntries(Object.entries(env).filter(([k, v]) => k.startsWith('MCP_SERVER_URL_') && v).map(([k, v]) => [k.slice('MCP_SERVER_URL_'.length).toLowerCase(), v]));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { connect } = await import('../shared/db.mjs');
  const server = createMcpGateway({ publicKey: required('STS_PUBLIC_KEY'), registry: loadRegistryFile(), registryPublicKey: required('REGISTRY_PUBLIC_KEY'), serverUrls: serverUrlsFromEnv(), audit: postgresAudit(connect()) });
  await listen(server, Number(process.env.PORT ?? 8083));
  log(AUDIENCE, 'ready', { servers: Object.keys(serverUrlsFromEnv()) });
}
