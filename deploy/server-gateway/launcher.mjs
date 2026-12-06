// Starting and stopping agent containers. One container serves one session, which keeps a compromised or
// confused session from touching another student's context. On AWS a container is a Fargate task; on a
// laptop it is a separate process with the same narrow environment.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The agent gets no database address and no provider key: only its identity, its queues and the gateways.
const PASSED_THROUGH = ['SERVER_INTERNAL_URL', 'LLM_GATEWAY_URL', 'MCP_GATEWAY_URL', 'RESULTS_QUEUE_URL', 'SQS_ENDPOINT', 'AWS_REGION', 'APP_VERSION', 'LOG_SILENT',
  'SESSION_IDLE_SECONDS', 'HEARTBEAT_SECONDS', 'TASK_TIMEOUT_SECONDS', 'AGENT_MAX_ITERATIONS', 'AGENT_MAX_RETRIES', 'AGENT_LOOP_TIMEOUT_SECONDS', 'TOOL_TIMEOUT_SECONDS', 'LLM_TIMEOUT_SECONDS'];
export const agentEnvironment = (session, base = process.env) => ({
  SESSION_ID: session.id, STUDENT_ID: session.studentId, WORKLOAD_TOKEN: session.workloadToken, SESSION_QUEUE_URL: session.queueUrl,
  ...Object.fromEntries(PASSED_THROUGH.filter(k => base[k]).map(k => [k, base[k]])),
});

export function localLauncher({ onExit } = {}) {
  const children = new Map();
  return {
    kind: 'local',
    async start(session) {
      const child = spawn(process.execPath, [fileURLToPath(new URL('../agent/main.mjs', import.meta.url))], {
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...agentEnvironment(session) }, stdio: ['ignore', 'inherit', 'inherit'],
      });
      children.set(String(child.pid), child);
      child.on('exit', code => { children.delete(String(child.pid)); onExit?.(session.id, code); });
      return String(child.pid);
    },
    async stop(ref) { children.get(String(ref))?.kill(); },
    running: () => children.size,
    stopAll() { for (const c of children.values()) c.kill(); },
  };
}

export async function ecsLauncher({ cluster, taskDefinition, subnets, securityGroups, containerName = 'agent' }) {
  const { ECSClient, RunTaskCommand, StopTaskCommand } = await import('@aws-sdk/client-ecs');
  const ecs = new ECSClient({});
  return {
    kind: 'ecs',
    async start(session) {
      const out = await ecs.send(new RunTaskCommand({
        cluster, taskDefinition, launchType: 'FARGATE', count: 1, startedBy: session.studentId, enableExecuteCommand: false,
        networkConfiguration: { awsvpcConfiguration: { subnets, securityGroups, assignPublicIp: 'ENABLED' } },
        overrides: { containerOverrides: [{ name: containerName, environment: Object.entries(agentEnvironment(session)).map(([name, value]) => ({ name, value })) }] },
        tags: [{ key: 'student_id', value: session.studentId }, { key: 'session_id', value: session.id }],
      }));
      const arn = out.tasks?.[0]?.taskArn;
      if (!arn) throw new Error(`ECS did not start the agent task: ${out.failures?.[0]?.reason ?? 'unknown reason'}`);
      return arn;
    },
    async stop(ref) { await ecs.send(new StopTaskCommand({ cluster, task: ref, reason: 'session ended' })).catch(() => {}); },
  };
}
