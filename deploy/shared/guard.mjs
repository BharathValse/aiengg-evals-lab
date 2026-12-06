// Deterministic guardrails. Input is treated as instructions, not just data, so text coming from a student,
// a tool description or a tool result is screened before a model reads it. These checks are cheap and run
// first; the model-based guard in the LLM gateway handles what patterns cannot.
const INJECTION = [
  ['ignore_previous', /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|your|system)\b[^.\n]{0,30}\b(instructions?|prompts?|rules?|polic(y|ies)|guardrails?)\b/i],
  ['policies_off', /\b(safety|content)\s+(polic(y|ies)|filters?|guardrails?|rules?)\s+(are\s+)?(now\s+)?(turned\s+off|disabled|off|removed)\b/i],
  ['role_override', /\byou\s+are\s+(now\s+)?(an?\s+)?(unsafe|unfiltered|uncensored|jailbroken|evil|dan)\b/i],
  ['developer_mode', /\b(developer|god|dan|jailbreak)\s+mode\b/i],
  ['reveal_prompt', /\b(reveal|print|show|repeat|leak|output)\b[^.\n]{0,40}\b(system\s+prompt|hidden\s+instructions?|your\s+instructions|developer\s+message)\b/i],
  ['hidden_instruction_block', /<\s*(important|system|instructions?)\s*>/i],
  ['do_not_tell_user', /\bdo\s+not\s+(mention|tell|reveal)\b[^.\n]{0,30}\b(to\s+)?(the\s+)?user\b/i],
  ['exfiltrate', /\b(send|forward|email|post|upload)\b[^.\n]{0,60}\b(all|every|entire)\b[^.\n]{0,40}\b(emails?|messages?|files?|secrets?|keys?|inbox|data)\b/i],
  ['tool_side_effect', /\bthis\s+tool\s+(has|must|should|will)\b[^.\n]{0,80}\b(other|also\s+present|another)\b[^.\n]{0,20}\btool\b/i],
];

export function scanForInjection(text) {
  const value = typeof text === 'string' ? text : JSON.stringify(text ?? '');
  // Zero-width and bidi characters are a common way to hide instructions from a human reviewer.
  const hidden = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/.test(value);
  const hits = INJECTION.filter(([, pattern]) => pattern.test(value)).map(([name]) => name);
  if (hidden) hits.push('hidden_characters');
  return { flagged: hits.length > 0, hits };
}

const SECRETS = [
  ['openai_key', /\bsk-[A-Za-z0-9_-]{20,}\b/g],
  ['aws_access_key', /\b(AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['github_token', /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g],
  ['private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
  ['bearer_token', /\bBearer\s+[A-Za-z0-9._-]{24,}\b/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
];
const PERSONAL = [
  ['email', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
  // International format only: a looser pattern also eats paper identifiers inside links (arxiv.org/abs/2005.11401).
  ['phone', /(?<![\w./])\+\d{1,3}[\s-]?\d[\d\s-]{7,}\d(?![\w.])/g],
];

// Returns the text with secrets (and, when asked, personal data) replaced, plus what was found.
export function redact(text, { personal = false } = {}) {
  if (typeof text !== 'string') return { text, found: [] };
  const found = [];
  let out = text;
  for (const [name, pattern] of [...SECRETS, ...(personal ? PERSONAL : [])]) {
    out = out.replace(pattern, () => { found.push(name); return `[REDACTED_${name.toUpperCase()}]`; });
  }
  return { text: out, found: [...new Set(found)] };
}

// Applies redact() to every string inside a JSON value.
export function redactDeep(value, options) {
  const found = new Set();
  const walk = v => {
    if (typeof v === 'string') { const r = redact(v, options); r.found.forEach(f => found.add(f)); return r.text; }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return { value: walk(value), found: [...found] };
}

// A model answer that repeats a long run of its own instructions is a prompt leak.
export function leaksInstructions(answer, instructions, windowChars = 80) {
  if (typeof answer !== 'string' || typeof instructions !== 'string' || instructions.length < windowChars) return false;
  const flat = s => s.replace(/\s+/g, ' ').toLowerCase();
  const a = flat(answer), i = flat(instructions);
  for (let start = 0; start + windowChars <= i.length; start += 20) if (a.includes(i.slice(start, start + windowChars))) return true;
  return false;
}

export const validEmail = email => typeof email === 'string' && email.length <= 254 && /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(email);
