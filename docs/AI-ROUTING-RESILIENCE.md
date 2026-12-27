# AI Routing Resilience and Cost Guardrails

This document defines the Stage 4 contract for the shared Xdars AI gateway. It is an implementation specification, not a production configuration.

## Goals

- Prevent repeated calls to providers that are timing out or returning transient failures.
- Bound retries and fallback across one logical task request.
- Enforce per-task daily spend ceilings before dispatch, including concurrent requests.
- Keep provider eligibility task-scoped; an active credential is never a global allowlist.
- Preserve the existing single teacher-quota reservation for an entire fallback chain.
- Never retry invalid credentials, permission failures, validation failures, content-policy blocks, or provider rejections.

## Provider health and circuit breaker

Health is tracked by (task_key, provider, model) so a failure in one task/model does not disable unrelated work.

States:
- CLOSED: eligible for normal routing.
- OPEN: temporarily excluded after the configured threshold of retryable failures.
- HALF_OPEN: after cooldown, one probe may run; concurrent requests must not all probe.

Only retryable transport/rate/quota/invalid-response failures affect the breaker. Authentication, permission, validation, content-block, and explicit provider rejection failures do not count as transient health failures and do not trigger fallback.

Initial conservative defaults:
- 5 retryable failures within a rolling 5-minute window opens the circuit.
- 60-second cooldown before a single half-open probe.
- A successful probe closes and resets the circuit.
- A failed probe reopens with bounded backoff, capped at 15 minutes.
- Health updates are atomic and shared through PostgreSQL; no process-local-only state.

If every configured target is OPEN, routing may select only one eligible HALF_OPEN probe after cooldown. It must not fan out probes.

## Per-task spend ceilings

A task route may define a daily USD ceiling. Spend is accounted by UTC day and task key, independent of teacher request quotas.

A hard ceiling requires a pre-dispatch reservation:
1. Resolve the exact provider/model target and its server-managed price card.
2. Estimate a conservative upper bound using prompt size and the configured maximum output tokens.
3. Atomically reserve that amount against the task's remaining daily budget.
4. Reject before contacting any provider if the reservation would exceed the ceiling.
5. Settle the reservation against reported or locally estimated actual usage after the attempt; release unused reservation.
6. Keep reservations idempotent and recover stale reservations after a bounded lease.

Price cards are server-managed and versioned. They define input/output USD per million tokens and whether the rate is verified. Client-supplied prices are never trusted.

If a provider/model has no verified price card, a task with a hard spend ceiling must not route to it. An administrator may explicitly choose a request/token ceiling instead, but that is not represented as a USD guarantee.

Fallback attempts must each reserve against the same task budget. The reservation for an unsuccessful attempt is settled using usage if available; otherwise the conservative reservation remains charged until safely reconciled. The logical teacher quota remains one reservation for the whole fallback chain.

## Retry and fallback contract

- Retry only the existing retryable error classes: timeout, temporary unavailability, rate limit, provider quota exhaustion, and invalid response.
- Do not retry invalid credentials, permission errors, validation errors, content blocks, or explicit provider rejection.
- Respect the task's allowlist, manual order or automatic ranking, maxAttempts, task timeout and output-token limit.
- Apply jittered backoff only when the remaining overall request deadline permits it.
- Never retry the same provider/model twice in one chain.
- Log attempt metadata and accounting identifiers only; never prompts, responses, API keys, or student identifiers.

## Observability and audit

Record per attempt:
- task key, provider, model, attempt index, outcome category, latency;
- circuit state transition and reason;
- reserved, settled and released USD amounts, price-card version;
- fallback decision and final outcome.

Admin changes to thresholds, task budgets, and price cards require an audit reason. Public and teacher-facing responses must not reveal credentials, internal circuit details, or other tenants' usage.

## Rollout constraints

- Additive, reversible migrations only.
- Feature flags default OFF until staging validation.
- No production migration or deployment as part of this development PR.
- Test PostgreSQL 16 and 18, concurrent reservations, stale reservation recovery, half-open single-probe behavior, retry classification, and unchanged legacy gateway behavior.
