// Every tunable in one place. Each service reads only what it needs; secrets come from the environment
// (Secrets Manager on AWS), never from the repo.
const int = (name, fallback) => {
  const n = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return n;
};
const str = (name, fallback) => process.env[name] ?? fallback;
export const required = name => {
  if (!process.env[name]) throw new Error(`Set ${name}`);
  return process.env[name];
};

export const limits = () => ({
  // The only rate limits in the system are on container creation.
  maxActiveContainersPerStudent: int('MAX_ACTIVE_CONTAINERS_PER_STUDENT', 2),
  maxStudents: int('MAX_STUDENTS', 100),
  containerLaunchesPerStudent: int('CONTAINER_LAUNCHES_PER_STUDENT', 6),
  containerLaunchWindowSeconds: int('CONTAINER_LAUNCH_WINDOW_SECONDS', 600),
  containerLaunchesGlobalPerMinute: int('CONTAINER_LAUNCHES_GLOBAL_PER_MINUTE', 30),
  // A student whose inputs keep getting blocked loses the right to start containers for a while.
  blockedTasksBeforeCooldown: int('BLOCKED_TASKS_BEFORE_COOLDOWN', 3),
  cooldownSeconds: int('SUSPICIOUS_COOLDOWN_SECONDS', 900),
  // Session lifecycle.
  sessionIdleSeconds: int('SESSION_IDLE_SECONDS', 600),
  sessionMaxSeconds: int('SESSION_MAX_SECONDS', 3600),
  sessionStartSeconds: int('SESSION_START_SECONDS', 300),
  heartbeatSeconds: int('HEARTBEAT_SECONDS', 20),
  heartbeatMissSeconds: int('HEARTBEAT_MISS_SECONDS', 120),
  // Task-based timeouts and loop budgets (chapter: max-iterations, max-retries, loop-timeout, tool-timeout).
  taskTimeoutSeconds: int('TASK_TIMEOUT_SECONDS', 120),
  maxIterations: int('AGENT_MAX_ITERATIONS', 6),
  maxRetries: int('AGENT_MAX_RETRIES', 2),
  loopTimeoutSeconds: int('AGENT_LOOP_TIMEOUT_SECONDS', 90),
  toolTimeoutSeconds: int('TOOL_TIMEOUT_SECONDS', 20),
  llmTimeoutSeconds: int('LLM_TIMEOUT_SECONDS', 60),
  maxQueryBytes: int('MAX_QUERY_BYTES', 6000),
  maxBodyBytes: int('MAX_BODY_BYTES', 40000),
  maxOutputTokens: int('MAX_OUTPUT_TOKENS', 1500),
  tokenTtlSeconds: int('TOKEN_TTL_SECONDS', 300),
});

// Model versions are pinned in code and changed by a commit, so a model change goes through the eval gates.
export const models = () => {
  const m = { agent: str('AGENT_MODEL', 'gpt-6-luna'), judge: str('JUDGE_MODEL', 'gpt-6-luna'), guard: str('GUARD_MODEL', 'gpt-6-luna') };
  for (const id of Object.values(m)) if (/latest/i.test(id)) throw new Error('Pin a model version; "latest" aliases move without a deploy');
  return m;
};

export const urls = () => ({
  serverInternal: str('SERVER_INTERNAL_URL', 'http://127.0.0.1:8081'),
  llmGateway: str('LLM_GATEWAY_URL', 'http://127.0.0.1:8082'),
  mcpGateway: str('MCP_GATEWAY_URL', 'http://127.0.0.1:8083'),
  openai: str('OPENAI_BASE_URL', 'https://api.openai.com'),
});
