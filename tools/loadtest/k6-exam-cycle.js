// R12 exam-cycle load harness for the Xdars API.
//
// One VU is one student taking one exam:
//   login -> dashboard -> assigned exams -> start -> questions ->
//   3 autosave passes per question -> submit -> result.
//
// SAFETY: run this only against a disposable, isolated database. Never point it
// at production or the live TNTcloud database.
//
// Env:
//   BASE      API root, e.g. http://api-r12:4100/api/v1
//   LEVEL     50 | 100 | 200 - selects the exam/assignment pair for that level
//   VUS       number of students (defaults to LEVEL)
//   OFFSET    index into the student list, to avoid reusing attempts
//   RAMP/HOLD ramp-up and sustained-load seconds (default 30/60)
//   FIXTURES  path to fixtures.json written by tools/loadtest/seed.mjs
//   STUDENTS  path to students.json written by tools/loadtest/seed.mjs
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';
import { SharedArray } from 'k6/data';

const BASE = __ENV.BASE || 'http://api-r12:4100/api/v1';
const LEVEL = Number(__ENV.LEVEL || 50);
const VUS = Number(__ENV.VUS || LEVEL);
const OFFSET = Number(__ENV.OFFSET || 0);
const FIXTURES = __ENV.FIXTURES || '/scripts/fixtures.json';
const STUDENTS = __ENV.STUDENTS || '/scripts/students.json';

const fixtures = JSON.parse(open(FIXTURES));
const students = new SharedArray('students', () => JSON.parse(open(STUDENTS)));

const examId = fixtures[`exam_${LEVEL}`];
const assignmentId = fixtures[`assignment_${LEVEL}`];
if (!assignmentId) throw new Error(`fixtures have no assignment for LEVEL=${LEVEL}`);

const authLatency = new Trend('step_auth_ms');
const examLoadLatency = new Trend('step_exam_load_ms');
const saveLatency = new Trend('step_answer_save_ms');
const submitLatency = new Trend('step_submit_ms');
const saveFailures = new Rate('answer_save_failed');
const duplicateSubmits = new Counter('duplicate_submit_conflicts');

const RAMP = Number(__ENV.RAMP || 30);
const HOLD = Number(__ENV.HOLD || 60);

export const options = {
  scenarios: {
    students: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: `${RAMP}s`, target: VUS },
        { duration: `${HOLD}s`, target: VUS },
        { duration: '10s', target: 0 }
      ],
      gracefulRampDown: '20s'
    }
  },
  thresholds: {
    http_req_failed: ['rate<0.05']
  }
};

function clientIp(vu) {
  // A distinct synthetic address per VU: real students do not share one NAT.
  return `10.${Math.floor(vu / 250) % 250}.${vu % 250}.7`;
}

export default function () {
  if (__ITER > 0) {
    sleep(1);
    return;
  }
  const student = students[(OFFSET + __VU - 1) % students.length];
  const headers = { 'content-type': 'application/json', 'x-forwarded-for': clientIp(__VU) };

  // 1. authentication / session creation
  let res = http.post(`${BASE}/auth/student/login`, JSON.stringify({
    nationalCode: student.nationalCode,
    password: student.password
  }), { headers, tags: { step: 'login' } });
  authLatency.add(res.timings.duration);
  check(res, { 'login 201': (r) => r.status === 201 });
  if (res.status !== 201) return;

  // Bearer token: the API's own auth path for non-browser clients. The SPA uses
  // cookies plus x-csrf-token; CSRF checking applies to cookie auth only.
  const auth = { ...headers, authorization: `Bearer ${res.json('accessToken')}` };

  // 2. student dashboard
  res = http.get(`${BASE}/auth/me`, { headers: auth, tags: { step: 'dashboard' } });
  check(res, { 'me 200': (r) => r.status === 200 });

  // 3. assigned exams
  res = http.get(`${BASE}/student/assignments`, { headers: auth, tags: { step: 'assignments' } });
  check(res, { 'assignments 200': (r) => r.status === 200 });

  // 4. open the exam
  const t0 = Date.now();
  res = http.post(`${BASE}/student/assignments/${assignmentId}/start`, '{}', { headers: auth, tags: { step: 'start' } });
  check(res, { 'start 201': (r) => r.status === 201 });
  if (res.status !== 201) return;
  const attempt = res.json('attempt');
  const questions = (attempt && attempt.exam && attempt.exam.questions) || [];
  examLoadLatency.add(Date.now() - t0);
  const attemptId = attempt.id;

  res = http.get(`${BASE}/student/attempts/${attemptId}`, { headers: auth, tags: { step: 'attempt' } });
  check(res, { 'attempt 200': (r) => r.status === 200 });

  // 5/6. autosave, three passes per question (a realistic editing burst)
  for (let pass = 0; pass < 3; pass += 1) {
    for (const q of questions) {
      const value = (pass + q.order) % 4;
      const r = http.put(`${BASE}/student/attempts/${attemptId}/answers/${q.id}`,
        JSON.stringify({ answer: value }),
        { headers: auth, tags: { step: 'save_answer' } });
      saveLatency.add(r.timings.duration);
      const ok = check(r, { 'save 200': (x) => x.status === 200 });
      saveFailures.add(!ok);
      sleep(0.05);
    }
  }

  // 7. submit
  res = http.post(`${BASE}/student/attempts/${attemptId}/submit`, '{}', { headers: auth, tags: { step: 'submit' } });
  submitLatency.add(res.timings.duration);
  if (res.status === 409) duplicateSubmits.add(1);
  check(res, { 'submit 200/201': (r) => r.status === 200 || r.status === 201 });

  // 8. confirmation / result
  res = http.get(`${BASE}/student/attempts/${attemptId}/result`, { headers: auth, tags: { step: 'result' } });
  check(res, { 'result 200': (r) => r.status === 200 });
}
