# Tutor on AWS: design

The lesson tutor from this lab, deployed the way the "Production-grade AI systems" chapter draws it:
a server gateway, a queue, one container per session, one LLM gateway, one MCP gateway, Postgres as the
record. Every candidate passes deterministic checks and OpenAI Decisions judging before production deployment.

Status on 6 December 2026: deployed on AWS (ap-south-1) at https://d35qpnbb90vvje.cloudfront.net and
released through the pipeline with the real model. See "What is not done" for what is still open.

## The picture

```mermaid
flowchart LR
  S[Student CLI<br/>shared key + email] -->|HTTPS| CF[CloudFront] --> ALB[Load balancer]
  ALB --> SG[Server gateway<br/>auth, input validation,<br/>container limits, token service]
  SG -->|2 persist| PG[(Postgres)]
  SG -->|guard| LLMG
  SG -->|3 send| Q1[[SQS: one queue per session]]
  Q1 --> A1[Agent container<br/>session 1]
  Q1 --> A2[Agent container<br/>session 2]
  A1 & A2 -->|7 result| Q2[[SQS: results]]
  Q2 -->|8 poll| SG
  A1 & A2 -->|reason| LLMG[LLM gateway<br/>guardrails + permissions]
  LLMG --> M[OpenAI<br/>pinned model]
  A1 & A2 -->|act| MCPG[MCP gateway<br/>token, scope, hash, cross-server rule]
  MCPG --> C[course MCP server<br/>first party]
  MCPG --> P[papers MCP server<br/>external data]
  MCPG -->|audit| PG
```

| Chapter step | Here |
|---|---|
| 1 Query | `POST /api/tasks` (or `/api/bot`, the earlier lab contract) with the shared key and `X-Student-Email` |
| 2 Persist | `tasks` row in Postgres before anything is queued |
| 3 Send | SQS message on the session's own queue |
| 4-6 Act, observe, reason | `agent/loop.mjs`: model call through the LLM gateway, tool call through the MCP gateway |
| 7 Result | SQS message on the shared results queue |
| 8 Poll | any server gateway replica reads the results queue and updates the task row |
| 9 Response | the student reads the task (long poll). Streaming is not built; see "What is not done" |

Both gateways and the server gateway keep no state in memory, so any of them can be restarted or run in
several copies. Session context lives in the agent container's memory and dies with it.

## Students

- Same shared student key as before. `node tools/lab.mjs connect` now asks for an email first; the email is
  the student ID (`stu_<hash>` in logs, tags and tokens; the address itself is stored only in Postgres).
- The email is claimed, not verified: anyone holding the shared key can type any address. An optional class
  list (`StudentEmails` stack parameter) refuses addresses that are not on it.
- `node deploy/evals/run.mjs` runs the same two-stage pipeline the deployment runs, against the live
  system, with the student's own identity. It needs Node 22 and nothing else.

## Containers: the only rate limit

A session is one Fargate task (`agent/main.mjs`), started by the server gateway on `POST /api/sessions` or on
a student's first question.

| Rule | Default | Where |
|---|---|---|
| Active agent containers per student | 2 | `MAX_ACTIVE_CONTAINERS_PER_STUDENT` |
| Container starts per student | 6 per 10 minutes | `CONTAINER_LAUNCHES_PER_STUDENT`, `CONTAINER_LAUNCH_WINDOW_SECONDS` |
| Container starts for the whole class | 30 per minute | `CONTAINER_LAUNCHES_GLOBAL_PER_MINUTE` |
| Pause after repeated blocked requests | 3 blocked in 15 minutes | `BLOCKED_TASKS_BEFORE_COOLDOWN`, `SUSPICIOUS_COOLDOWN_SECONDS` |

The count and the insert happen in one Postgres transaction under a per-student advisory lock, so five
simultaneous requests still produce two containers. A container that dies silently stops counting after
120 seconds without a heartbeat; an idle one exits after 10 minutes; none lives longer than an hour.
Questions, judge calls and everything else are not rate limited: spend is capped by the OpenAI balance.

Tests in `tests/containers.test.mjs`: third container refused, limit is per student, concurrent requests,
slot freed on end, crashed container reaped, start rate limit, nothing else limited. The deployed pipeline
repeats the third-container check against the live system on every deployment.

## Tokens (after Uber's agent identity design)

Uber's posts describe a token service that mints a short-lived JWT per hop, each with one audience and the
chain of actors, and an MCP gateway that verifies the token, then checks tool access, then redacts.
([Designing MCP Gateway](https://www.uber.com/blog/designing-mcp-gateway/),
[Solving the agent identity crisis](https://www.uber.com/blog/solving-the-agent-identity-crisis/).)
The same shape here, smaller:

1. When the server gateway starts a container it gives it a **workload token** (audience `sts`). It proves
   only "I am the container for session X".
2. Per task, the container exchanges it at the server gateway's internal port for two tokens: one for
   `llm-gateway`, one for `mcp-gateway`. The gateway first checks its registry: the session is alive and
   the task belongs to it.
3. Each token: Ed25519-signed JWT, 5 minutes, one audience, `sub` = student, `agent_id`, `task_id`,
   `act_chain` = `[student, server-gateway, agent]`, and scopes such as `mcp:course.search_sources`.
4. Gateways check signature, audience and expiry, then the scope for the exact operation.

Where this departs from Uber: their posts do not describe tool hashing or signing, or scanning tool text
for injected instructions. Those come from the chapter, not from Uber.

## MCP gateway

Agents never reach an MCP server directly and cannot name a server address. The gateway speaks real MCP
(streamable HTTP) to the servers. Per call, in order:

1. verify token
2. registry: trusted server, tool enabled by its owner (new tools start disabled)
3. scope: `mcp:<server>.<tool>`
4. arguments: known keys only, size cap; identity fields are filled from the token, never by the model
5. integrity: the tool the server offers now must hash to the definition pinned in the signed registry
6. cross-server rule: a write tool is refused once the task has read from another, external server
7. call with a timeout
8. result: redact secrets (and personal data from external servers); withhold text that reads as instructions
9. audit row in `mcp_calls`

`mcp-gateway/registry.json` is the control plane. It holds each tool's reviewed definition and SHA-256 and
is signed with an Ed25519 key that never leaves the owner's machine (`deploy/private-data/`, git-ignored).
The gateway gets the public key from deployment config and refuses to start on a registry that is
unsigned, altered, or signed by another key. The model is shown the reviewed definition from the registry,
never the server's live one.

Changing a tool: edit the server, run `npm run registry:sign`, read the diff it prints, commit. The test
suite fails if the committed registry does not pin the code in the repo.

| Chapter attack | Defence | Test |
|---|---|---|
| Valid tools, excessive permissions (GitHub issue leak) | per-tool scopes in the token | `fine-grained access` |
| Context poisoning through a tool description | description screened; cannot be signed | `context poisoning` |
| Rug pull / imposter server | pinned hash checked at run time; signed registry; trusted servers only | `rug pull`, `the registry itself is signed`, `only trusted servers` |
| Poisoned tool result | result screened and withheld | `poisoned tool result` |
| Cross-server tool call (`bad_tool` drives `send_email`) | write tools blocked after external reads | `cross-server calls are blocked` |

## LLM gateway

The only holder of the provider key. Per call: verify token, check scope (`llm:generate`, `llm:guard`,
`llm:judge`), screen input, call the **pinned** model through a bounded worker pool with a timeout and at
most two retries, screen output (secret redaction, system-prompt leak). The caller cannot choose the model
or raise the output cap. A model alias containing "latest" is refused at start.

Input guard, run before a task is queued: deterministic patterns first (role override, "policies turned
off", hidden instruction blocks, exfiltration), then two Decisions predicates (`unsafe_request`,
`prompt_injection`). At or above 0.8 the task is blocked; between 0.4 and 0.8 it is **escalated to a
human** (`escalations` table) and the student is told so. If the guard cannot answer, the request is not
let through. The 0.8 and 0.4 thresholds are uncalibrated starting values.

## Agent loop budgets

`AGENT_MAX_ITERATIONS` 6, `AGENT_MAX_RETRIES` 2 (retryable failures only), `AGENT_LOOP_TIMEOUT_SECONDS` 90,
`TOOL_TIMEOUT_SECONDS` 20, `LLM_TIMEOUT_SECONDS` 60, `TASK_TIMEOUT_SECONDS` 120. A refused or failed tool call
is returned to the model as an observation. An answer with no link to retrieved material gets one
revision; an invented link is reported in the result and never counted as a citation.

## Evals before every deployment

`.github/workflows/deploy-tutor.yml` gates production changes in this order:

1. **Tests** on the runner (whole system, scripted model).
2. **Deterministic evals** of the candidate checkout on the runner, using real OpenAI generation and guards.
3. **Decisions API judge evals** of the saved candidate answers, including the Faiss/RAG rubric regression and an unrelated negative control.
4. **Build and deploy to AWS**, only after both eval jobs pass. Confirm the new commit answers at the production endpoint.

`deploy/evals/candidate.mjs` requires a real provider key and refuses simulated model results. Each eval job
starts an isolated local stack with embedded Postgres, a local queue adapter and child processes for sessions.
The application gateways, agent loop, sources and judge are the candidate code. These checks validate
application behavior; they do not claim to exercise AWS networking or managed-service configuration.
Artifacts carry the candidate commit; judge-only runs reject answers from another version.

Failed evals leave production untouched. There is no evaluation-triggered rollback job. The deploy job
alone has AWS OIDC permissions. Runs remain serialized so deployments cannot overlap.

Gates remain in `deploy/evals/gates.json`; the change in ordering does not relax any pass rate. The context
rubric accepts supporting implementation evidence, such as Faiss indexes for RAG. It still requires SME
calibration; the two regression checks are not full calibration.

## Who can deploy

| Push to | Who | Goes to | Evals |
|---|---|---|---|
| `main` | the instructor only (branch rule) | the class stack, `aiengg-tutor` | all questions |
| a pull request from a fork | anyone; it is mirrored into `feature/<login>-pr<number>` (`feature-from-fork.yml`) | the shared dev stack, `aiengg-tutor-dev` | a tenth of the questions, main's gates |
| `feature/**` | anyone with push access to the repository | the shared dev stack, `aiengg-tutor-dev` | a tenth of the questions, main's gates |

A student needs no AWS account and no keys. The AWS role does not trust a branch or a person: it trusts one
file, `.github/workflows/deploy-pipeline.yml`, as it stands on `main` (the `job_workflow_ref` claim of GitHub's
OIDC token). A branch can change the code that is built and evaluated. It cannot change the pipeline's steps,
the infrastructure template, the registry's public key or the gates: those are taken from `main`, and an
edited workflow on a branch is not given AWS access. The dev stack is removed every night.

What this costs: code from any GitHub account runs in the eval jobs and in the dev stack's containers. That code
can read the OpenAI key the eval jobs use and can spend it. Set the secret `OPENAI_API_KEY_DEV` and the variable
`OPENAI_SECRET_ARN_DEV` to a key with a small spending limit; feature runs use them when they exist.

What this does not protect: the provider key is a repository secret that the eval jobs need, so anyone with
push access can read it from a workflow of their own. Use a key with a small balance for the class.

## AWS resources (`deploy/infra/stack.yaml`)

Own VPC (`10.42.0.0/16`), nothing shared with other systems in the account. Fargate in public subnets with
security groups instead of a NAT gateway; RDS Postgres 17 (`db.t4g.micro`) in private subnets; one SQS
results queue plus one queue per live session; Cloud Map names for service-to-service calls; ALB reachable
only from CloudFront, which supplies HTTPS without a domain. Security groups: agents accept no inbound
traffic and cannot reach the database; MCP servers accept only the MCP gateway; the agent's IAM role can
read session queues and write results, nothing else.

Running cost while the stack is up, from the AWS price list for ap-south-1 read on 6 December 2026:
about USD 105 a month. Five Fargate services at 0.25 vCPU and 0.5 GB (USD 0.013 an hour each, 47 a month
together), the load balancer (17, before traffic), the database instance (15, before storage) and seven
public IPv4 addresses (26). Each live agent container adds about USD 0.018 an hour. Storage, logs, secrets,
CloudFront traffic and OpenAI usage are extra and not included.

One-time setup (`deploy/infra/github-oidc.yaml`): ECR repository, a GitHub OIDC deploy role limited to this
repository's `main`, a CloudFormation role, and three secrets (provider key, student key, token signing keys).

## What is not done

- **Response streaming** (chapter step 9). The student long-polls instead.
- **Semantic cache** in the server gateway.
- **A queue in front of the LLM gateway.** It is a synchronous HTTP service with a bounded worker pool.
- **Session queue isolation.** Any agent container's IAM role can read any session queue. Per-session
  roles would close that.
- **Email verification.** See "Students".
- **Lesson transcripts.** The course MCP server searches the 18 checked source cards only; the private
  lesson transcripts are not in the image.
- **Calibration** of the guard thresholds and the eval gates.
- The agent sends its workload token to the server gateway over plain HTTP inside the VPC.

## Run it on one machine

```bash
cd deploy
npm install
npm test          # 42 tests: containers, guardrails, MCP gateway, loop budgets, eval pipeline
npm run local     # whole system at http://127.0.0.1:8080, scripted model unless OPENAI_API_KEY is set
```
