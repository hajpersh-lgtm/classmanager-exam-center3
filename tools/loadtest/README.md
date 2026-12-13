# Exam-cycle load testing (R12)

Reusable k6 harness that simulates real student exam activity against the API:
sign-in, dashboard, assigned exams, opening an exam, repeated answer autosave,
simultaneous saves from many students, submission, and result retrieval.

## Safety rules

- Run it **only** against an isolated, disposable database — never production and
  never the live TNTcloud database.
- `seed.mjs` refuses non-local hosts unless `ALLOW_REMOTE=1` is set, and that
  flag must only ever be used for a disposable environment.
- Data is synthetic: fixture national codes are generated (valid checksum) and
  every account uses the same test password. No real student data is involved.
- A seeded environment is disposable: drop the database when the run is done.

## Setup

1. Create a disposable database and apply migrations to it (the app's own
   migration runner, no destructive migration against an existing database):

   ```sh
   docker compose exec -T postgres psql -U cmec -d postgres -c "CREATE DATABASE r12_load"
   docker compose run --rm --no-deps \
     -e DATABASE_URL="postgres://cmec:<local-dev-password>@postgres:5432/r12_load" migrate
   ```

2. Start an API instance pointed at that database (port 4100 keeps it separate
   from the dev stack on 4000), then wait for `/api/v1/health/ready`.

3. Seed fixtures:

   ```sh
   BASE=http://localhost:4100/api/v1 OUT_DIR=/tmp/r12 node tools/loadtest/seed.mjs
   ```

   The teacher account is created as *pending*. Approve/activate it in the
   disposable database, then re-run the seeder — it signs in and completes the
   profile on the second pass.

## Running

```sh
docker run --rm --network app_default \
  -v "$PWD/tools/loadtest:/lt:ro" -v /tmp/r12:/scripts \
  -e BASE=http://api-r12:4100/api/v1 -e LEVEL=50 -e VUS=50 -e RAMP=20 -e HOLD=60 \
  grafana/k6:0.54.0 run --summary-trend-stats "avg,min,med,max,p(90),p(95),p(99)" /lt/k6-exam-cycle.js
```

Each level has its own published exam and assignment (`LEVEL=50|100|200`), so a
level never collides with attempts from another level. Use `OFFSET` when a small
baseline run should reuse an exam without touching students used by a bigger run.

`seed.mjs` prints the created ids; `fixtures.json` maps `exam_<level>` /
`assignment_<level>` for the harness.

## Integrity checks after a run

```sql
-- no student may have two attempts for the same assignment
SELECT count(*) FROM (SELECT assignment_id, student_id FROM exam_attempts
  GROUP BY 1,2 HAVING count(*)>1) d;

-- every attempt keeps exactly one row per question
SELECT count(*), min(c), max(c) FROM
  (SELECT attempt_id, count(*) c FROM exam_answers GROUP BY 1) x;

-- no duplicate answer rows
SELECT count(*) FROM (SELECT attempt_id, question_id FROM exam_answers
  GROUP BY 1,2 HAVING count(*)>1) d;

-- last-write value survived concurrent autosave (harness writes (2+position)%4)
SELECT count(*) FROM exam_answers a
  JOIN exam_attempts t ON t.id=a.attempt_id
  JOIN exam_questions q ON q.exam_id=t.exam_id AND q.question_id=a.question_id
  WHERE (a.answer)::text::int <> (2 + q.position) % 4;
```

A repeated submit must answer `{ "duplicate": true }` with the same attempt id,
and another student's attempt must answer `403`.
