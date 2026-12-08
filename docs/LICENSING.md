# Licensing architecture — Xdars 3.0.0

Xdars 3.0.0 ships **without an activation lock**. Nothing in this release checks a licence,
disables a feature, or phones home. This page documents the architecture a commercial licence
would use, so it can be built later without redesigning the product — and states plainly what
such a licence can and cannot guarantee.

> **Status: design only.** No licence code is active. Adding it must not lock out existing
> installations, and no private key may ever live in this repository.

## What is already protected

| Control | Status |
| --- | --- |
| Production frontend is a single minified bundle (`public/assets/app.js`); `src/` is not in the web root and nginx returns 404 for it | active |
| No source maps are generated, so no map can leak | active |
| Development/test files are not copied into the production image | active |
| `.env`, `.git`, backups and logs are outside the web root | active |
| Backend ships compiled JavaScript only (TypeScript sources are not in the image) | active |
| Server-side secrets never reach the browser bundle | active |
| Brand and copyright notices (Xdars) are preserved | active |

These raise the cost of copying; they are **not** copy protection. Browser code can always be
read by a determined user, and the compiled API can be decompiled. Never claim otherwise.

## Licence model (when it is built)

1. **Signed licence file.** The vendor signs a JSON payload with an Ed25519 private key that
   stays on the vendor's infrastructure:

   ```json
   {
     "licenceId": "…",
     "customer": "…",
     "installationId": "…",
     "domains": ["exam.example.ir"],
     "maxWorkspaces": 5,
     "issuedAt": "2026-01-01T00:00:00Z",
     "expiresAt": "2027-01-01T00:00:00Z",
     "graceDays": 14,
     "features": ["core", "games"]
   }
   ```

   The signature is over the canonical JSON of the payload (sorted keys, no whitespace).

2. **Public key in the product.** The API embeds only the Ed25519 **public** key. Verification
   happens in the backend, at startup and on a daily timer; the browser never decides.

3. **Binding.** The payload names the installation id (a random UUID generated once and stored
   in the database) and the allowed domain(s). The API compares them with the request `Host`
   (already validated by `APP_ORIGIN`/nginx) and the stored installation id.

4. **Expiry, renewal, suspension.** Past `expiresAt`, the licence enters the grace period
   (`graceDays`): the product keeps working read-only for existing data, and new exam
   publication is blocked. After grace, the API refuses to start and prints a clear operator
   message. A renewal is a new signed payload; suspension is a shorter `expiresAt` or an empty
   `features` list.

5. **Multiple installations.** One customer may hold several licences, each with its own
   installation id. A single licence never unlocks a second installation, because the
   installation id is part of the signed payload.

6. **Optional online check.** An activation endpoint can confirm a licence and return the
   current revocation list. The offline path must remain the default: a school network may have
   no outbound access, and a licence server outage must never stop a class.

## What the licence cannot do

- It cannot make copying impossible. It makes unauthorised **use at scale** detectable and
  inconvenient, which is the realistic commercial goal.
- It cannot be enforced from the browser. Any check in JavaScript is editable; only the API's
  verdict matters.
- It cannot be retrofitted to already-deployed installations without an operator action
  (installing the signed licence file). Plan a migration window and a grace period.

## Infrastructure the vendor must provide

- An Ed25519 key pair, with the private key in an HSM or a secrets manager, never in Git.
- A licence issuing tool (CLI is enough) that produces the signed JSON.
- Optional: a small activation/revocation service with its own authentication and audit log.
- A documented support process for renewals, re-issues and lost installation ids.

## Implementation constraints for the future module

- New module (`backend/src/modules/licensing/`), off by default: `LICENCE_REQUIRED=0` keeps the
  current behaviour exactly.
- The licence file is read from a path outside the repository (for example
  `/etc/xdars/licence.json`) or from an environment secret.
- Verification failures are audited and logged without the payload's signature bytes.
- No code path may delete or lock customer data when a licence lapses.
