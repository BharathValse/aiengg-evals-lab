// Short-lived signed tokens, after Uber's agent identity design: one token service mints a JWT per hop,
// each with a single audience, a few minutes to live, the scopes for that hop and the chain of actors
// (student -> server gateway -> agent container). Gateways verify signature, audience and expiry.
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';

const b64 = value => Buffer.from(value).toString('base64url');
const fail = (message, code = 'invalid_token') => Object.assign(new Error(message), { status: 401, code });

export function generateKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
  };
}
// Keys travel in environment variables, where newlines are awkward: accept PEM or base64 of the PEM.
export const loadKey = text => (text.includes('BEGIN') ? text : Buffer.from(text, 'base64').toString('utf8'));
export const packKey = pem => Buffer.from(pem).toString('base64');

export function mint(privateKeyPem, claims, ttlSeconds) {
  for (const name of ['iss', 'sub', 'aud']) if (!claims[name]) throw new Error(`Token needs ${name}`);
  const now = Math.floor(Date.now() / 1000);
  const body = { ...claims, iat: now, exp: now + ttlSeconds, jti: randomUUID() };
  const head = `${b64(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' }))}.${b64(JSON.stringify(body))}`;
  return `${head}.${sign(null, Buffer.from(head), createPrivateKey(loadKey(privateKeyPem))).toString('base64url')}`;
}

export function check(publicKeyPem, token, audience) {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3) throw fail('Malformed token');
  let header, claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
  } catch { throw fail('Malformed token'); }
  // The algorithm is fixed here; a token cannot choose a weaker one.
  if (header.alg !== 'EdDSA') throw fail('Unsupported token algorithm');
  const good = verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey(loadKey(publicKeyPem)), Buffer.from(parts[2], 'base64url'));
  if (!good) throw fail('Bad token signature');
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(claims.exp) || claims.exp <= now) throw fail('Token expired', 'token_expired');
  if (claims.aud !== audience) throw fail(`Token is not for ${audience}`, 'wrong_audience');
  return claims;
}

export const bearer = req => req.headers.authorization?.match(/^Bearer ([A-Za-z0-9._-]+)$/)?.[1];

// Scope check used by both gateways. A scope may end in ".*" to cover one server's tools.
export function requireScope(claims, needed) {
  const scopes = Array.isArray(claims.scope) ? claims.scope : [];
  const ok = scopes.some(s => s === needed || (s.endsWith('.*') && needed.startsWith(s.slice(0, -1))));
  if (!ok) throw Object.assign(new Error(`Token lacks scope ${needed}`), { status: 403, code: 'missing_scope' });
}
