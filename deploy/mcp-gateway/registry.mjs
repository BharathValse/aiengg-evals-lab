// The MCP registry is the control plane: the list of trusted servers, which of their tools are enabled,
// and the SHA-256 of each tool's reviewed definition. The whole file is signed by its owner, so neither
// a changed server (rug pull) nor a changed registry gets past the gateway.
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { loadKey } from '../shared/tokens.mjs';

// Canonical JSON: keys sorted at every level, so the same content always hashes the same.
export const canonical = value => JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
export const sha256 = text => createHash('sha256').update(text).digest('hex');

// What is pinned: exactly what a model would read about the tool.
export const toolHash = tool => sha256(canonical({ name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema ?? {} }));

const unsigned = registry => { const { signature, ...rest } = registry; return canonical(rest); };

export function signRegistry(registry, privateKeyPem) {
  const value = sign(null, Buffer.from(unsigned(registry)), createPrivateKey(loadKey(privateKeyPem))).toString('base64');
  return { ...registry, signature: { alg: 'Ed25519', value } };
}

export function verifyRegistry(registry, publicKeyPem) {
  if (registry?.signature?.alg !== 'Ed25519' || typeof registry.signature.value !== 'string') throw new Error('MCP registry is not signed');
  const good = verify(null, Buffer.from(unsigned(registry)), createPublicKey(loadKey(publicKeyPem)), Buffer.from(registry.signature.value, 'base64'));
  if (!good) throw new Error('MCP registry signature does not match its content');
  for (const [serverName, server] of Object.entries(registry.servers ?? {})) {
    for (const [toolName, tool] of Object.entries(server.tools ?? {})) {
      if (toolHash(tool.definition) !== tool.sha256) throw new Error(`Registry entry ${serverName}.${toolName} does not match its own hash`);
    }
  }
  return registry;
}
