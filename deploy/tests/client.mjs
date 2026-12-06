export function client(stack, email, key = stack.studentKey) {
  const request = async (method, path, body) => {
    const response = await fetch(stack.url + path, { method, headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(email ? { 'X-Student-Email': email } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    let data = null; try { data = await response.json(); } catch { /* no body */ }
    return { status: response.status, body: data, headers: response.headers };
  };
  return { get: p => request('GET', p), post: (p, b = {}) => request('POST', p, b), del: p => request('DELETE', p) };
}
export const until = async (check, ms = 15000) => { const end = Date.now() + ms; for (;;) { const v = await check(); if (v) return v; if (Date.now() > end) throw new Error('condition not met in time'); await new Promise(r => setTimeout(r, 150)); } };
