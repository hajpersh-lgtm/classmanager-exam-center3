# AI Gateway

Every AI feature in Xdars goes through one backend gateway. Feature code never
talks to a provider SDK, never sees a credential and never chooses a model;
swapping providers is a server configuration change.

- Gateway: `backend/src/modules/ai/ai-gateway.service.ts`
- Provider contract: `backend/src/modules/ai/providers/ai-provider.ts`
- Registry: `backend/src/modules/ai/providers/registry.ts`
- Gemini adapter: `backend/src/modules/ai/providers/gemini.provider.ts`

## Endpoints

All routes are under `/api/v1/ai` and require a teacher session. There is no
anonymous path and no student path.

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/ai/status` | Safe status (configured, provider, model) plus the caller's quota. |
| `POST` | `/ai/generate` | Run one prompt through the active provider. |
| `GET` | `/ai/usage` | The caller's quota and newest-first usage ledger. |
| `GET` | `/admin/ai/status` | Read-only provider diagnostics for the super admin panel (see below). |
| `PUT` | `/ai/admin/teachers/:userId/limit` | Platform-admin daily quota override. |

The teacher identity always comes from the session. A teacher id, quota or
provider name in the request body is ignored.

## Configuration

| Variable | Meaning |
| --- | --- |
| `AI_PROVIDER` | Active adapter. Empty disables AI (`AI_NOT_CONFIGURED`). `gemini` selects the Google adapter. |
| `AI_MODEL` | Provider model name, read at request time. Examples: `gemini-2.5-flash`, `gemini-2.5-pro`, `gemini-2.5-flash-lite`. |
| `AI_API_KEY` | Server-side credential. Never returned, logged, built into the frontend or committed. |
| `AI_TIMEOUT_MS` | One provider call timeout (1000–120000, default 20000). |
| `AI_PROVIDER_SETTINGS` | JSON object with adapter settings. |
| `AI_DAILY_REQUEST_LIMIT` | Default daily request limit per teacher (default 50). A row in `ai_teacher_limits` overrides it. |

Gemini settings understood in `AI_PROVIDER_SETTINGS`:

```json
{
  "temperature": 0.7,
  "topP": 0.95,
  "topK": 40,
  "maxOutputTokens": 2048,
  "stopSequences": ["END"],
  "thinkingBudget": 0,
  "responseSchema": { "type": "object", "properties": {} },
  "pricing": { "inputPerMillion": 0.3, "outputPerMillion": 2.5, "currency": "USD" }
}
```

Unknown keys are ignored, and safety settings cannot be overridden from this
blob. `pricing` is optional: when present, the adapter records an **estimated**
cost next to the token counts. When absent, tokens are recorded and no monetary
value is invented. Update the prices from the official pricing page; they are
not hardcoded in the application.

The `mock` adapter is registered only when `NODE_ENV=test`; it can never answer
a real request or act as a production fallback.

## Gemini adapter

- Official REST endpoint: `https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent`.
- Credential sent in the `x-goog-api-key` header, never in the URL.
- `system` becomes `systemInstruction`; the prompt becomes a `user` content part.
- `temperature`, `topP`, `topK`, `maxOutputTokens`, `stopSequences` and
  `thinkingBudget` are forwarded from validated settings. A per-request
  `maxTokens` wins over the settings value.
- `json: true` sets `responseMimeType: "application/json"` and, when provided,
  `responseSchema`; the answer is parsed and a malformed answer becomes
  `AI_INVALID_RESPONSE`.
- `usageMetadata` becomes the ledger's prompt, completion and total tokens.
- Requests are aborted on the gateway timeout or on caller abort.

Error mapping (no upstream text, credential or stack trace reaches the caller):

| Upstream | Gateway code |
| --- | --- |
| 401 / 403, or 400 with an API-key message | `AI_INVALID_CREDENTIALS` |
| 408 / 504 / abort | `AI_TIMEOUT` |
| 429 rate limit | `AI_RATE_LIMITED` |
| 429 quota / billing / spend limit | `AI_PROVIDER_QUOTA_EXHAUSTED` |
| 5xx or network failure | `AI_UNAVAILABLE` |
| Blocked, empty or malformed answer | `AI_INVALID_RESPONSE` |
| Missing provider, model or key | `AI_NOT_CONFIGURED` (gateway, no call made) |

## Quotas, refunds and ledger

1. The gateway verifies the teacher and reserves one daily request atomically
   (`ai_usage_counters`, conditional upsert). Concurrent requests cannot both
   take the last slot.
2. Only after the reservation does it call the provider.
3. A provider-side failure is written to the append-only ledger and refunded
   exactly once. The ledger row id is the refund token, so retries and racing
   handlers cannot credit twice. A refund keeps the reservation period, even
   across UTC midnight, and a counter never goes below zero.
4. Authentication, authorization, validation, `AI_NOT_CONFIGURED` and teacher
   quota rejections are not refundable — no slot was taken.
5. Prompts, generated text and provider responses are never stored. The ledger
   stores routing, outcome, token counts, latency and optional cost metadata.

## Read-only provider status

`GET /api/v1/admin/ai/status` (service: `backend/src/modules/ai/ai-status.service.ts`)
lets an operator diagnose the gateway without exposing anything sensitive. It
requires a session holding `SETTINGS_MANAGE` and makes **no provider call** — a
page refresh never spends quota or reaches Gemini.

It returns only:

- the configured provider, model and request timeout;
- `configured`, plus the two server-side gates (`ai.enabled` platform setting and
  the `ai.generate` feature flag) and whether they are effectively on;
- a state — `not_configured`, `disabled`, `unverified`, `healthy`, `failing` or
  `unknown` — with a Persian label and explanation;
- the newest successful and newest failed ledger timestamps and the internal
  error category of the newest failure.

"Healthy" needs a successful request in the last 24 hours with no newer failure;
a newer failure is "failing"; older evidence or none is "unverified", never
"healthy". If the ledger cannot be read the state is `unknown` instead of a
fabricated one. The response carries no key, header, prompt, provider payload or
teacher/student identity — only aggregates.

## Security

- The API key exists only in the backend environment; the browser never holds
  it and no endpoint returns it.
- Teacher-only access is enforced in the gateway and controller, not by hiding
  UI. Students receive `FORBIDDEN` before any provider call.
- AI request bodies are capped at 64 KB before buffering, and a per-teacher
  burst limiter applies to `/ai/generate`.
- Errors are normalized; provider messages, credentials and stack traces are
  never serialized.

## Official Google terms review

Checked on **2026-12-05** against Google's official documentation:

- **Available regions** — the Gemini API / AI Studio region list does not
  include Iran. Germany is listed.
  <https://ai.google.dev/gemini-api/docs/available-regions>
- **Age** — the Gemini API Additional Terms require the developer to be 18+ and
  prohibit use in an API client "directed towards or … likely to be accessed by
  individuals under the age of 18".
  <https://ai.google.dev/gemini-api/terms>
- **EEA / Switzerland / UK** — when an API client is made available to users
  there, only Paid Services may be used. Germany is in the EEA.
- **Data use** — free/unpaid quota content may be used to improve Google
  products and may be reviewed by humans; sensitive or personal data must not be
  sent. Paid Services are not used to improve products and are covered by the
  Data Processing Addendum, with limited abuse-prevention logging.
- **Tiers and limits** — free and paid tiers differ in models, rate limits and
  data use; exceeding any limit returns `429 RESOURCE_EXHAUSTED`.
  <https://ai.google.dev/gemini-api/docs/pricing>
  <https://ai.google.dev/gemini-api/docs/rate-limits>

**Conclusion.** Xdars is an exam platform used by school teachers and students,
and is therefore likely to be accessed by people under 18. Under the terms above
the Gemini API must not be used in it, regardless of where the server runs. The
server location (for example Germany) does not grant eligibility to users in
Iran or override the age restriction. No VPN, proxy or region-spoofing
workaround is implemented.

## Production status

The adapter is implemented, registered and tested, but **not enabled in
production**:

- `.env.production.example` keeps `AI_PROVIDER` empty.
- Without a provider the API returns `AI_NOT_CONFIGURED`; nothing is charged.
- Enabling it requires a compliance decision, not a code change.

Before enabling in any deployment:

1. Confirm the deployment and its end users are inside the official terms
   (region, age, EEA paid-tier rule) — for the current Xdars audience this is
   not satisfied.
2. Use a paid Google Cloud project with billing when required.
3. Put a real key in the deployment secret store (never in the repository).
4. Set `AI_PROVIDER=gemini`, `AI_MODEL`, `AI_API_KEY`, `AI_TIMEOUT_MS` and
   `AI_PROVIDER_SETTINGS`.
5. Run a real-key smoke test outside production and watch the usage ledger.

## Future features

The gateway already exposes what the planned features need: a stable `feature`
key for reporting, an optional system instruction, structured JSON output and a
per-request token limit. A game builder, descriptive-answer grading and
performance analysis can call `POST /ai/generate` without changing the gateway
or the provider adapter. Auto-grading must still present a suggested score for
teacher approval; the gateway never writes a final grade.

## Verification

```sh
# Backend unit + integration tests (integration needs PostgreSQL)
cd backend && npm test

# Frontend tests
node --test tests/*.test.js

# Production image build
docker build -t xdars:ci .
```

The Gemini tests use an injected fetch stub: no network call, no real key and no
cost. A real Gemini call is only made when a valid, permitted key is configured.
