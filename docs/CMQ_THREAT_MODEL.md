# CMQ threat model

Scope: the CMQ question lifecycle — a package reviewed and approved by a teacher, imported,
copied, shared, restored and finally placed in an exam.

The property this document is about:

> A question that came from a CMQ source must not become an ordinary question by any edit,
> copy, restore, share or direct statement, and a CMQ question that is incomplete, or whose
> teacher approval can not be proven, must not reach a publishable exam.

Read this next to `docs/CMQ_STANDARD_SPEC.md` §7 and §14; that document describes the
mechanism, this one describes what the mechanism is worth.

---

## 1. What the system relies on

| Fact | Where it is established |
| --- | --- |
| that the question is complete | the shared mandatory-field rule (`CM.cmq.missingMandatoryFields`), applied by the server at every approval, import, exam and publish gate |
| the teacher's content approval | server-written, HMAC `cmq-approval-v1`, bound to the question row and content fingerprint |
| the teacher's answer confirmation | server-written, HMAC `cmq-confirmation-v1`, bound to the question row |
| **what the question is** | `cmq_question_registry`, HMAC `cmq-registry-v1` |
| *(legacy)* the content verdict and its source-document evidence | computed once at import from the document the server extracted (`cmq-source-verify.ts`), then carried as history: an edit opens no document and recomputes no verdict, and no gate relies on it |

The approval no longer depends on a source document, a PDF, server-side extraction or a match
verdict, and nothing is uploaded to `cmq-source-documents` for approval purposes. No fact above
is taken from a request body, and the approval is never inferred from the payload: it is either
a signature this server issued for this row or it is nothing.

## 2. Assets

1. The classification of every question (CMQ / ordinary / unclassified).
2. The completeness of every CMQ question (its mandatory fields).
3. The record of which teacher approved which content, and when.
4. The integrity of the exam a student sits.

## 3. Attacker categories and what stops them

### 3.1 A normal user of the application

Holds a teacher session in their own workspace.

- Every question route requires `requireManager` on the workspace in the route path, and every
  question read is scoped by `workspace_id`. A question of another workspace is indistinguishable
  from a missing one.
- `payload.cmq`, `sourceEvidence`, `approval`, `confirmation`, `approved`, `verified` and
  `provenance` are **discarded** from a request body; the server writes them from its own
  computation.
- An approval is recorded only for a complete question: the approval, re-approval and bank-review
  routes refuse the request while a mandatory field is missing, and each refusal names the field.
- Editing a question voids its approval by changing its content fingerprint, and the exam gate
  refuses it until it is reviewed again.
- `classify-legacy` can only move `legacy_unclassified` → `ordinary`, and refuses a `cmq` row.

**Stopped by:** application layer.

### 3.2 A user with another user's session token

Same as 3.1 — the session names the user and the workspace, and nothing in a request body can
override either.

**Stopped by:** application layer.

### 3.3 A user calling the API directly, bypassing the frontend

The frontend is not a control. Every rule above is enforced in the controller/service path, and
every gate re-reads its inputs from the database inside the transaction that performs the write.

**Stopped by:** application layer.

### 3.4 A user with a hand-edited workspace backup file

This is the case the registry was built for.

A version 1/2 `cmec-server-backup` file is unsigned JSON. A version 3 file carries a manifest
signed with a key that never leaves the server, so the edits below are **detected** and the
import is refused before it writes anything (`backend/src/modules/data/backup-manifest.ts`).
For an unsigned file the same edits are still made harmless rather than detected. In either
case an attacker can:

- remove `payload.cmq` from a question,
- remove or alter the stored approval,
- change a question id, the workspace, a source hash, an answer or an option,
- replay an approval or a confirmation from another question.

What happens now:

| Tampering | Effect |
| --- | --- |
| `payload.cmq` removed | the restored question is registered `legacy_unclassified` — never `ordinary` — and is refused at exam publish until a teacher classifies it |
| approval record edited / unsigned / moved from another row | dropped on restore (`verifyContentApprovalSignature` fails), the question restores as approvable-but-unapproved |
| confirmation edited / moved | dropped, the answer state falls back to `unknown` with the claim preserved |
| payload text/answer/option changed | the content fingerprint no longer matches the stored evidence, so the exam gate returns `changed` |
| question id changed | an approval or confirmation signed for the old row verifies nowhere |
| source document hash changed | nothing the gate reads: the legacy evidence is carried as history, and no gate re-proves a verdict against a document |

**Stopped by:** the signed manifest (version 3) *detects* every edit — a changed payload, id,
workspace, section, manifest entry or signature fails verification and the restore is refused
with `422` and writes nothing. For an unsigned version 1/2 file the application layer still acts
on the *effect* rather than on detection: the restored question is classified from what the file
can prove and can never be promoted to ordinary. The distinction matters and is stated plainly
in §4.

### 3.5 A user reaching into another workspace

Every lookup is workspace-scoped: documents, reviews, approvals, registry rows and every gate
read. A shared-exam receipt deliberately does **not** inherit the designer's approval — the
signature is bound to the designer's row, so the copy starts
approvable-but-unapproved, and it only becomes usable once this workspace's own teacher approves
the received content. No source document, hash match or other workspace's file is consulted on
the way.

**Stopped by:** application layer.

### 3.6 Someone with limited database access

Can read and write `questions.payload` directly — which is exactly why classification does not
live there. They cannot produce a valid registry signature without the deployment's CMQ root
secret, so a hand-written `ordinary` row is ignored (`effectiveClassification` falls back to the
payload, which can only yield `cmq` or `legacy_unclassified`).

The triggers also refuse the two obvious direct statements:

```sql
UPDATE cmq_question_registry SET classification = 'ordinary' WHERE question_id = ...;  -- refused for a cmq row
DELETE FROM cmq_question_registry WHERE question_id = ...;                             -- refused unless tombstoned
```

**Stopped by:** application layer (signature) plus database layer (triggers).

### 3.7 A database owner or superuser

**Out of scope, and stated as such.** A role with `TRIGGER` or superuser rights can drop the
triggers, `SET session_replication_role = replica` to disable them, or read the signing key from
the process environment. Nothing in this system pretends otherwise. A trigger is a guard against
accident and against the application-level paths; it is not a boundary against the person who
owns the database.

**Not stopped.** This is a documented limit, not a claim.

### 3.8 A question whose legacy evidence names a deleted or missing document

Not a threat to the approval any more. The gate never re-proves a verdict against a document:
it reads the registry classification, the teacher's signed approval and the content fingerprint,
all of which live on the question's own row. A stored evidence block that names a document which
has since been deleted — through an edit (which never re-opens it), a restore into a workspace
without the file, or a plain deletion — is carried as history and read by nothing. The question
is neither blocked nor cleared by the missing document: what decides is whether the mandatory
fields are present and whether a teacher of this workspace approved exactly this content for
this row.

**Stopped by:** the design — a document is not an input to the gate, so deleting one changes
nothing the gate reads.

## 4. What this work does not do

These are honest gaps, not oversights to be papered over.

1. **Older backups are still unsigned, and a signature is not freshness.** Version 3 signs the
   whole file (see §3.4), but a version 1/2 file still imports and is only made *harmless*: its
   restored questions are classified from what the file can prove (a `cmq` block, or nothing),
   never promoted to ordinary, and refused at exam publish. Two limits remain even for version 3:
   the signature proves the file was produced by this server and not edited since, but not that
   it is recent — a valid file replayed after the workspace changed still verifies, which is why
   a restore is an idempotent insert by id and never an overwrite; and a file signed under a
   different deployment's root secret can not be verified, so it is refused rather than restored
   as if it were unsigned.
2. **`cmec-server-backup` does not export `exam_questions`, `cmq_source_documents` or
   `cmq_import_approvals`.** A restore therefore never carries another row's approval (and never
   carries a source document). A restored CMQ question keeps the legacy evidence as history but
   no live approval, so it can not be used in an exam until a teacher of this workspace approves
   it again. This is fail-closed, not a bypass.
3. **Shared-exam update acceptance does not evaluate the CMQ verdict.** `shared-exam-updates
   .controller.ts` copies a new version into the receiving workspace without a verdict check. The
   copy is a draft, its questions get their own registry rows, and the publish gate refuses
   anything unproven — so it is a missing layer of defence in depth, not an open path.
4. **Pre-registry rows are unknown, not ordinary.** Every existing question without a `cmq` key
   is registered `legacy_unclassified` by the migration. Such a question can sit in a draft but is
   refused at exam publish and at bank publication until a workspace manager records a
   classification decision (`POST /workspaces/:id/questions/classify-legacy`, audited as
   `cmq.question_classified_ordinary`). There is no cryptographic evidence about a pre-registry
   row's past, so a recorded human decision is the only honest resolution — it is deliberately
   not automatic.
5. **The offline browser workspace is not a server path.** It applies the same approval rule —
   the teacher decides on a complete question — but it is a package checker and editor whose
   batches and approvals live in the browser's own local store, and the screen that runs it is
   not part of the production bundle (`docs/CMQ_STANDARD_SPEC.md` §9.1). Nothing it approves
   reaches a server.
6. **Media in CMQ content is not verifiable.** The server extractor proves text only, so the
   legacy matcher records `CONTENT_MEDIA_NOT_VERIFIED` for a question carrying an image or a
   media URL. That reason is stored and shown, and it no longer blocks approval: the teacher sees
   it and decides. Nothing presents an image as proven against a document, and images on ordinary
   questions are unaffected.

## 5. Trust boundaries, in one line each

| Boundary | Trusted | Untrusted |
| --- | --- | --- |
| browser → API | the session identity | every field of the body |
| review draft → approval | the server's session, lock and validation | the draft's own claims, including any verdict it shows |
| *(legacy)* uploaded file → extraction | the bytes received | the package's own claims about itself |
| backup file → restore | nothing | the whole file |
| shared bank → workspace | the payload shape | any approval or confirmation it carries |
| application → database | its own signed rows | rows written by anything else |

## 6. Running the security tests

```bash
cd backend
npm run build
DATABASE_URL_TEST=postgres://user:pass@host:5432/scratch node --test dist/test/cmq-question-registry.test.js
DATABASE_URL_TEST=... node --test dist/test/cmq-teacher-approval.test.js
DATABASE_URL_TEST=... node --test dist/test/cmq-exam-policy.test.js
DATABASE_URL_TEST=... node --test dist/test/cmq-provenance.test.js
DATABASE_URL_TEST=... node --test dist/test/cmq-import-approval.test.js
```

`cmq-teacher-approval.test.js` is the suite for the approval policy itself: it approves and
rejects complete questions with no document anywhere, refuses an incomplete question while naming
the missing field, proves a forged or tampered approval signature authorizes nothing, and checks
that the shared bank and every exam publication route accept a row only behind a valid approval.

Each suite creates its own throwaway database and drops it afterwards, so the
`DATABASE_URL_TEST` database only has to exist and be writable; it is never used directly.
The suites fail rather than skip when the database can not be created, because a skipped run
would hide a regression.

The registry suite is the one to read first: it strips a CMQ question's marker, replaces it with
`null`/a string/a number/an array/`false`, tries to delete and downgrade the registry row, restores
an unsigned backup and classifies it back, and duplicates a CMQ question after stripping its
block — and asserts the question never becomes ordinary at any step.
