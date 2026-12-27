# AI Multi-Provider Architecture

## Goal

Xdars must not depend on one model or one AI vendor. Feature code must depend on the
shared `AiProvider` contract and a central gateway, while provider credentials,
model IDs, routing policies and usage remain independently managed.

A provider is a service/API boundary (for example Groq or OpenRouter). A model is a
model ID exposed by that provider. One provider may expose many models; adding a
new model from an already-supported provider must not require a new adapter.

## Current foundation

The Content Studio registry supports these production adapters:

| Provider | Transport | Cost policy |
| --- | --- | --- |
| Gemini | Native Gemini REST | Unknown; explicit server opt-in |
| Groq | OpenAI-compatible Chat Completions | Unknown; explicit server opt-in |
| OpenAI | OpenAI-compatible Chat Completions | Paid; explicit server opt-in |
| OpenRouter | OpenAI-compatible Chat Completions | Account/model dependent; explicit server opt-in |
| DeepSeek | OpenAI-compatible Chat Completions | Paid; explicit server opt-in |

Anthropic remains classified as a paid external provider but is not registered until
its native Messages API adapter and tests exist. The mock and studio-test adapters
remain test-only.

The compatible adapter uses a fixed, trusted endpoint per provider. A database row,
admin form or model ID cannot supply an arbitrary URL. Secrets are encrypted at rest,
masked in the UI, and only passed to the server-side adapter. The credential store
allows one active credential per provider, so multiple providers can be ready at the
same time without a global key switch.

The current default provider is:
1. The explicit server-side `AI_PROVIDER`, when configured; otherwise
2. The most recently activated provider credential; otherwise
3. The historical Gemini default.

Each provider has its own model setting in `ai_content_providers`. A provider's
environment model is never borrowed for a different provider.

## What this foundation does not do yet

It does not yet select a different provider/model for each task, automatically fall
back to another provider after a failure, balance load between providers, or fetch
and display live model catalogs. Those require an explicit routing policy rather
than guessing based on which key was activated last.

## Recommended next stages

### 1. Task router

Create a server-owned route registry keyed by stable task IDs, for example:

- `cmq.question.generate`
- `cmq.question.review`
- `cmq.answer.verify`
- `content.source.summarize`
- `admin.assistant`

Each task route should store a primary provider/model, ordered fallback candidates,
allowed capabilities (JSON mode, vision, tools), timeout, token ceiling, retry budget,
and optional cost ceiling. The route is selected on the server; clients cannot choose
an arbitrary provider or bypass its policy.

### 2. Safe fallback

Fallback should be limited to classified provider failures such as timeouts,
temporary unavailability, rate limiting or exhausted provider quota. Credential
errors should mark the key as needing review. A malformed or semantically invalid
answer should be schema-validated and retried under a bounded policy; it must never be
accepted merely because another model returned something.

Every attempt should be recorded with task ID, provider, model, latency, token usage,
error category and fallback reason. The task must retain an idempotency key so that
retries do not create duplicate questions or duplicate approvals.

### 3. Multi-model workflows

A task may define a controlled sequence, for example:

1. Generate a draft question.
2. Independently review mathematical correctness and distractor quality.
3. Normalize the output to the CMQ schema.
4. Run deterministic server-side validation.
5. Send the result to the human review queue.

Each stage has a typed input/output contract. Student-facing publication, approval,
bank transfer, scoring and other consequential actions remain outside the model and
under existing server/human controls.

### 4. Model catalog and policy

For providers with a model-list endpoint, fetch the catalog server-side and cache
validated metadata such as model ID, context length, supported modalities, structured
output support and current pricing. Keep a manual model ID escape hatch for providers
without a catalog. Revalidate model availability before activating a route.

Never infer that a model is free from a provider name or a past quota. Pricing and
limits depend on the model, plan and account and must be refreshed from the provider's
current catalog or operator-entered settings.

### 5. Reliability and operations

Add provider health states and a circuit breaker with cooldown, concurrency limits,
per-task quotas, daily/monthly spend ceilings, and a manual kill switch. Keep one
provider outage isolated from unrelated site features. Do not use multiple accounts
to evade provider rate limits or free-tier restrictions.

## Privacy and source permissions

Before sending source material to an external provider, retain the Content Studio's
existing source-license and external-processing checks. Never include student national
codes, student account data, private photos or unrelated workspace records in model
prompts. Minimize the source excerpt sent to the model and record the provider/model
used for provenance.

## Acceptance criteria for routing work

- Every task has an explicit, versioned route; there is no silent global provider switch.
- Primary/fallback choices are validated against the server provider catalog and policy.
- Provider timeout, rate limit, quota exhaustion and invalid credentials are tested.
- JSON/schema validation runs before any result is saved to the question bank.
- Usage and cost estimates are attributable to task, provider, model and attempt.
- No external call can bypass source rights, privacy rules, human approval or CMQ invariants.
