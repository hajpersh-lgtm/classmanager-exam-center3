# AI Multi-Provider Architecture

## Goal

Xdars uses one general-purpose AI center for current and future product areas. Feature
modules depend on the shared AI gateway and stable task IDs, never on a specific
provider. The gateway owns provider selection, credentials, bounded fallback,
accounting and safe error normalization.

A provider is a service/API boundary (for example Groq or OpenRouter); a model is an
ID exposed by that provider. One provider may expose many models. Adding a model from
an already-supported provider does not require a new adapter.

## Current implementation

### Provider adapters

Production adapters currently registered in the shared AI provider registry:

| Provider | Transport | Cost policy |
| --- | --- | --- |
| Gemini | Native Gemini REST | Unknown; explicit server opt-in |
| Groq | OpenAI-compatible Chat Completions | Unknown; explicit server opt-in |
| OpenAI | OpenAI-compatible Chat Completions | Paid; explicit server opt-in |
| OpenRouter | OpenAI-compatible Chat Completions | Account/model dependent; explicit server opt-in |
| DeepSeek | OpenAI-compatible Chat Completions | Paid; explicit server opt-in |

Anthropic is classified in the Content Studio provider catalog but is not yet a
registered production adapter. Mock and studio-test adapters remain test-only.

The super admin can register additional OpenAI-compatible providers in the AI panel,
including a display name, endpoint and explicit model-ID catalog. Custom providers
are stored in `ai_provider_catalog` and loaded into the shared registry; they do not
require a cPanel environment variable or a code release. Providers using a different
wire protocol still require a dedicated adapter.

Endpoints for built-in adapters remain fixed in server code. Custom endpoints are
restricted to public HTTPS hostnames on port 443: credentials, query strings, IP
literals, localhost/private/link-local/reserved DNS results and unsafe redirects are
not accepted. DNS is revalidated and pinned to a public address for each request,
while TLS hostname verification remains enabled. Provider costs are never inferred to
be free. Non-free and unknown-cost providers are denied by default and require an
explicit cost consent recorded by the super admin in the AI provider panel. Consent
is stored in `ai_provider_cost_consents`, includes the approving administrator,
timestamp and written reason, and can be revoked in the panel. It is checked when
credentials are tested/activated and whenever a task route is resolved. This AI
Gateway consent does not depend on per-provider cPanel environment variables; the
legacy global `AI_CONTENT_ALLOW_PAID_PROVIDER` flag is ignored.

### Shared task catalog

The server-owned catalog currently defines:

- `exam.grading`: critical; JSON; data minimization; human approval.
- `learning.analysis`: high sensitivity; JSON; data minimization; human approval.
- `teaching.recommendation`: high sensitivity; JSON; data minimization; human approval.
- `teacher.assistant`: medium sensitivity; data minimization.
- `report.summarization`: medium sensitivity; data minimization.
- `cmq.question_generation` and `cmq.question_review`: JSON; data minimization;
  human approval.

Task definitions are code-owned. A teacher-facing request cannot invent a task,
choose a provider, override a model, or assert that data has been anonymized.
Trusted server-side feature modules call `AiGatewayService.generateTask()` only
after their authorization, consent and data-minimization checks. The gateway requires
an explicit server-side `dataMinimized: true` marker for catalog tasks.

### Global credentials

The central AI gateway stores keys in the shared credential table with the dedicated
scope `ai_gateway`, separate from `content_studio`. Therefore, a Content Studio key
is not automatically available to exam grading or any other task.

Keys are AES-256-GCM encrypted using the existing versioned server key ring
(`AI_CONTENT_CREDENTIAL_ENC_KEY`, with previous-key rotation support), shown only as
masked hints, and never returned to the browser. New keys are inactive until a
connectivity test succeeds and an administrator activates them. One active key per
provider is supported; different providers can remain active simultaneously.
Sensitive create/test/activate/delete actions require scoped re-authentication,
a written reason and an audit event.

### Hybrid task routing

The administrator can choose a route per task:

- **Manual:** the administrator orders a primary provider/model followed by fallback
  candidates. The router respects that order.
- **Automatic:** manager-provided candidates are preferences; other active provider
  credentials and the legacy server-configured provider may also be considered.
  Where there is sufficient recent task telemetry, providers are ranked by success
  rate and latency, with the manager's ordering used as the deterministic tie-breaker.

The task route stores timeout, output-token ceiling, maximum attempts and whether
fallback is enabled. Every target must use a registered provider and pass the
server-side cost gate. If no task-specific policy has been saved, legacy server
configuration is retained for backwards compatibility; the system does not silently
choose any newly saved key.

Fallback is bounded and only occurs for retryable transient errors:
timeouts, temporary unavailability, rate limiting, exhausted provider quota and
invalid model responses. Invalid credentials do not trigger fallback. One teacher
quota reservation covers the complete fallback sequence; individual attempts are
recorded in the usage ledger. Provider response text and prompts are not written to
the usage ledger.

### Admin endpoints

All endpoints below are protected by session authentication, the
`SETTINGS_MANAGE` permission, and scoped re-authentication for state changes:

- `GET /admin/ai/routing`
- `PUT /admin/ai/routing/:taskKey`
- `POST /admin/ai/providers`
- `GET /admin/ai/providers/credentials`
- `PUT /admin/ai/providers/:provider/cost-consent`
- `POST /admin/ai/providers/credentials`
- `POST /admin/ai/providers/credentials/:id/test`
- `POST /admin/ai/providers/credentials/:id/activate`
- `DELETE /admin/ai/providers/credentials/:id`
- `GET /admin/ai/cost-controls`
- `PUT /admin/ai/cost-controls/prices`
- `PUT /admin/ai/cost-controls/budgets/:taskKey`

The Super Admin AI page provides provider-key management, audited provider cost consent, per-task routing,
usage reporting and teacher quota controls.

## Operational observability

The super-admin panel exposes `GET /admin/ai/observability`, a read-only 24-hour
operational view grouped by task/provider/model. It reports request outcomes,
fallback requests, average and P95 latency, recorded USD cost, last activity,
PostgreSQL circuit-breaker state and today's task budget/spend reservations.

The endpoint is protected by the same session and `SETTINGS_MANAGE` permission
as the other AI admin endpoints. It never calls a provider and never returns
teacher/student identifiers, prompts, generated text, credentials or raw provider
errors. Activity metrics come from the usage ledger; budget and circuit state
come from their existing server-side tables. Empty telemetry is shown as empty,
not as a fabricated healthy state.

## Safety and integration boundaries

- Never send national codes, student account IDs, private student photos or unrelated
  workspace data to an external model. Minimize and pseudonymize task input before
  calling `generateTask()`.
- Keep Content Studio source-license and external-processing checks intact.
- The task catalog marks grading, learning analysis, teaching recommendations and
  CMQ generation/review as requiring human approval. The gateway returns this
  requirement as routing metadata; feature modules must preserve it by saving AI
  results as drafts and requiring teacher/admin approval. The gateway does not
  automatically publish, grade, approve, or mutate core records.
- Every task must validate its response against its own schema and curriculum
  constraints before saving. Generic JSON parsing alone is not semantic validation.
- A successful provider fallback still represents one logical teacher request and
  consumes one teacher quota slot. Failed attempts remain separately auditable.
- Do not use multiple accounts to evade provider rate limits or free-tier restrictions.

## Remaining work

The shared gateway, registry, encrypted credential vault, task routing, bounded fallback,
PostgreSQL circuit breakers, versioned server-managed price cards, per-task daily USD
budgets and their super-admin controls are implemented across the staged follow-up PRs.
The exam-grading batch/review flow, class learning-analysis pipeline, independent teaching
recommendation stages and teacher assistant are connected to the shared gateway. The
server-side Content Studio question generator uses `cmq.question_generation`, preserves
source-license checks, and leaves generated questions in the existing human-review queue.
The positive-budget guard reserves an estimated amount before each provider attempt and
settles against provider-reported cost or token usage; it is a pre-dispatch guardrail,
not a guarantee that a provider's final bill can never exceed the reservation estimate.

The separate teacher-facing CMQ prompt/package builder remains provider-independent and
manual: it builds a standardized prompt for the teacher to use externally and does not
call the AI gateway. The Content Studio integration must not be mistaken for an in-app
teacher CMQ generation flow. The `cmq.question_review` task is registered but does not
yet have a server-side AI review workflow; existing Content Studio question review remains
a human approval process. Report summarization, live model catalogs, provider-specific
capability discovery, a multi-model pipeline designer and semantic evaluation datasets
are also future stages, not claims of current functionality.
