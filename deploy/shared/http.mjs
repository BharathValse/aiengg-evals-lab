// Small HTTP helpers shared by every service: bounded JSON bodies, uniform errors, no stack traces to callers.
import http from 'node:http';

export const fail = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

export async function readJson(req, maxBytes) {
  const chunks = []; let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw fail(413, 'Request too large', 'too_large');
    chunks.push(chunk);
  }
  if (!bytes) return {};
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw fail(400, 'Invalid JSON', 'invalid_json'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'Expected a JSON object', 'invalid_json');
  return body;
}

export function send(res, status, value, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(JSON.stringify(value));
}

// handler(req, res, url) may return a value (sent as 200), or send the response itself.
export function serve(name, handler) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://internal');
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { status: 'ready', service: name });
      const value = await handler(req, res, url);
      if (!res.headersSent) send(res, 200, value ?? {});
    } catch (e) {
      const status = e.status ?? 500;
      if (status >= 500) console.error(JSON.stringify({ service: name, level: 'error', message: e.message }));
      const headers = e.retryAfter ? { 'Retry-After': String(e.retryAfter) } : {};
      if (!res.headersSent) send(res, status, { error: e.status ? e.message : 'Service error', code: e.code ?? (e.status ? 'error' : 'internal'), ...(e.retryable === undefined ? {} : { retryable: e.retryable }) }, headers);
    }
  });
  // Keep idle connections longer than the load balancer does (75 s), or it reuses one we just closed.
  server.requestTimeout = 150000; server.headersTimeout = 15000; server.keepAliveTimeout = 80000;
  return server;
}

export const listen = (server, port, host = '0.0.0.0') => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, host, () => resolve(server));
});

// JSON call between services, with a timeout and the caller's token.
export async function call(url, { token, body, method = body === undefined ? 'GET' : 'POST', timeoutMs = 30000, headers = {} } = {}) {
  let response;
  try {
    response = await fetch(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (e) {
    throw fail(504, e.name === 'TimeoutError' ? 'Upstream timed out' : 'Upstream unreachable', e.name === 'TimeoutError' ? 'timeout' : 'unreachable', { retryable: true });
  }
  let data = {};
  try { data = await response.json(); } catch { /* empty or non-JSON body */ }
  if (!response.ok) throw fail(response.status, data.error ?? `HTTP ${response.status}`, data.code ?? 'upstream_error', { retryable: data.retryable ?? response.status >= 500 });
  return data;
}

export const log = (service, event, fields = {}) => process.env.LOG_SILENT || console.log(JSON.stringify({ at: new Date().toISOString(), service, event, ...fields }));
