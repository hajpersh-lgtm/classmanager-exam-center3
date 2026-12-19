# Content Studio credential keys — setup, backup and rotation

The Content Studio stores super-admin API keys for AI providers in
`ai_content_provider_credentials.encrypted_secret` as AES-256-GCM ciphertext in
the form `<key-version>:<iv>:<tag>:<ciphertext>` (base64 parts). This document is
the operational runbook for those keys: how to set them, back them up, rotate
them without losing stored credentials, and roll a rotation back.

Nothing here contains a key value. Keys are server-side secrets and must be
supplied through the deployment's secret store (on the Base44 sandbox:
`/run/base44/app.env`), never committed, pasted into an audit note, or printed.

## 1. Key ring

| Variable | Purpose | Default |
| --- | --- | --- |
| `AI_CONTENT_CREDENTIAL_ENC_KEY` | **Active** key. Every new or replaced secret is encrypted with it. At least 32 characters; generate with `openssl rand -base64 48`. | empty |
| `AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION` | Version label written into the ciphertext prefix. Must match `v<digits>`. Bump it whenever the key material changes. | `v1` |
| `AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS` | Comma-separated `<version>:<secret>` entries kept for **decryption only**, e.g. `v1:<old key>`. A version may not repeat the active version. | empty |
| `NATIONAL_CODE_ENC_KEY` | Legacy fallback used **only** to decrypt `v1` records created before a dedicated key existed, and to encrypt while no dedicated key is configured. | empty |

Resolution rules (all fail closed):

1. **Encryption** always uses the active version and the dedicated key. Without a
   dedicated key, `v1` still falls back to a domain-separated derivation of
   `NATIONAL_CODE_ENC_KEY` so an existing deployment keeps working; the API logs
   one warning telling the operator to configure a dedicated key. With any other
   active version and no dedicated key, saving a credential is refused.
2. **Decryption** tries the key that owns the payload's version: the active key
   when the version matches, every retained previous key for that version, and —
   for `v1` only — the legacy national-code derivation. A payload that no
   configured key can authenticate is an error; it is never replaced by a
   guessed key or returned as plaintext.
3. A missing key, an unknown version, a malformed payload and a bad GCM tag all
   raise an error whose message contains no secret, key or ciphertext.

## 2. First-time setup

```sh
# Generate a dedicated key and store it in the secret manager.
openssl rand -base64 48
```

Set `AI_CONTENT_CREDENTIAL_ENC_KEY` to that value, leave
`AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION=v1`, and restart the API. Credentials
created before this change remain readable through the legacy `v1` derivation;
new credentials use the dedicated key.

## 3. Backup before any rotation

A rotation rewrites ciphertext, not plaintext. The old key is what makes a
database restore readable, so:

1. Take a database backup (`BACKUP_ENCRYPTION_KEY` archives, or `pg_dump`) and
   verify it restores.
2. Copy **every** key that is currently active or listed as previous into the
   secret store's version history. A key removed from the environment but kept
   in the backup is the only way to read records that were never rotated.
3. Record the version → key-creation date mapping (no key values) in the change
   log, so a later rotation knows which version is which.

## 4. Rotation

Rotation moves every readable record onto the active key version. It is
idempotent and resumable: re-running it skips rows that already carry the active
version and key, and a run interrupted halfway is completed by running it again.

1. **Generate the new key** (`openssl rand -base64 48`) and put it in the secret
   store.
2. **Configure the ring** — new key as active, old key retained:

   ```sh
   AI_CONTENT_CREDENTIAL_ENC_KEY=<new key>
   AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION=v2
   AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS=v1:<old key>
   ```

   Keep any older previous entries too, separated by commas
   (`v1:<key1>,v2:<key2>`). A previous entry may never reuse the active version.
3. **Restart the API.** New saves already use `v2`; old records still decrypt
   through the retained `v1` key, so the studio keeps working during the window.
4. **Dry run** to see what would change (no writes):

   ```sh
   docker compose ... exec -T api npm run rotate-content-studio-credentials -- --dry-run
   ```

   The report lists `activeKeyVersion`, counters (`scanned`, `rotated`,
   `alreadyCurrent`, `failed`), a `fromVersions` histogram and the ids of rows
   that could not be read. It never contains a secret.
5. **Rotate** for real. On a non-`*_test`/`*_ci` database the command needs an
   explicit confirmation:

   ```sh
   docker compose ... exec -T api npm run rotate-content-studio-credentials -- --yes
   ```

   `--limit N` processes at most `N` rows (useful on a large table or for a
   staged run). `N` must be exactly one positive whole number: a missing value,
   `--limit --yes`, a repeated flag, `--limit=N`, zero, a negative, a fraction,
   text or an oversized number is rejected before the database is opened (exit
   code 2) and no row is touched — a typo can never turn into an unlimited run.
   Without `--limit` the whole table is processed. `--batch-size` is
   configurable through the module options.
6. **Verify.** Run the dry run again: `failed` must be `0` and `rotated` must be
   `0` (`alreadyCurrent` equals the row count). Open the studio's Provider tab
   and run "تست اتصال" on the active API.
7. **Retire the old key** only after every environment that shares the database
   has been rotated and verified, and after the backup retention window. Remove
   it from `AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS` and restart. Removing a key
   that is still needed makes those records unreadable — the API reports it
   instead of silently failing.

### Failure behaviour

| Situation | Behaviour |
| --- | --- |
| A row no configured key can read | Counted in `failed`, listed by id, **left byte-for-byte unchanged**; the command exits non-zero. Restore the missing key version and re-run. |
| The row changed between read and write (key replaced, row deleted) | Reported as `conflict`, the concurrent writer wins, the next run picks the row up. |
| The process stops mid-run | Rows already written stay rotated; the next run continues. |
| No dedicated active key (legacy fallback) | The command refuses: the fallback is not a rotation target. |

## 5. Rolling a rotation back

The old key is still in the ring, so rolling back the **configuration** is safe:

1. Restore `AI_CONTENT_CREDENTIAL_ENC_KEY` and
   `AI_CONTENT_CREDENTIAL_ENC_KEY_VERSION` to the previous values, and move the
   new key into `AI_CONTENT_CREDENTIAL_ENC_PREVIOUS_KEYS` (as its new version).
2. Restart the API.

Records already re-encrypted with the new key stay readable through that
previous entry. Never drop the new key before the configuration is rolled back;
never delete a key version while any row still references it.

## 6. Tests

`backend/src/test/content-studio-credential-crypto.test.ts` covers the key ring
and the rotation tool: legacy `v1` decryption, new-version encryption, complete
and partial rotation, re-running a rotation, an interrupted run resumed by
`--limit`, a missing old or new key, an unknown version, a corrupt ciphertext, a
row left unchanged on failure, a concurrent-change conflict and the absence of a
secret in any report or error. `content-studio.test.ts` rotates a real
PostgreSQL row and proves the credential still works through the API afterwards.
