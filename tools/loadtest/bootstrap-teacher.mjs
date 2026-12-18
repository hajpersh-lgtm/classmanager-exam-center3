// One-time, explicit bootstrap of the load-test teacher account.
//
// This is the only script in the harness that creates an account or changes a
// profile: `POST /auth/teacher/register` and `PATCH /auth/me/profile`. It is
// deliberately NOT part of the seeder, because account bootstrap is a write and
// the seeder must not perform any mutating request before its read and ownership
// checks have passed. Run it once against a disposable environment, then run
// tools/loadtest/seed.mjs.
//
// It never bypasses the server's approval decision: when registration leaves the
// account `pending`, it prints how to approve it and stops.
//
// Idempotent: an account that already signs in and whose profile is complete is
// left untouched (no request that changes data), so a re-run after an approval is
// safe.
//
// Env:
//   BASE              API root (default http://127.0.0.1:4100/api/v1). Local is
//                     a loopback address literal only (`127.0.0.0/8` or `::1`):
//                     `localhost`, `0.0.0.0` and a compose service name are
//                     refused, so nothing is resolved for a local run. A remote
//                     target is authorized only by an audited entry in guard.js
//                     STAGING_TARGETS and must prove its identity — the same
//                     guard and proof the seeder uses, with every request pinned
//                     to the proven address.
//   TEACHER_EMAIL     default r12.teacher@example.test
//   TEACHER_PASSWORD  default LoadTest123!
import { resolveTarget, describeTarget } from './guard.js';
import { proveStagingIdentity } from './staging-proof.mjs';
import { createClient } from './client.js';
import { WORKSPACE_NAME, fixtureNationalCode } from './fixtures.js';

const env = process.env;

// Authorization first: a refused target throws before any request is built.
const target = resolveTarget(env);
// Same guard, same proof as the seeder: a remote target has to answer from its
// committed address before this script sends its first request, and every request
// is then pinned to that address.
const pin = await proveStagingIdentity(target);
const BASE = target.base;

const TEACHER_EMAIL = env.TEACHER_EMAIL || 'r12.teacher@example.test';
const TEACHER_PASSWORD = env.TEACHER_PASSWORD || 'LoadTest123!';
const TEACHER_NAME = 'R12 Load Teacher';
const PROFILE = {
  firstName: 'R12',
  lastName: 'LoadTeacher',
  nationalCode: fixtureNationalCode(300000001),
  phone: '09120000001',
  schoolName: 'R12 Load School'
};

console.log(`bootstrap target ${describeTarget(target)} teacher=${TEACHER_EMAIL}`);

const { request, call } = createClient(BASE, { pin });

/** Reads a status instead of throwing: sign-in and registration both answer "no". */
async function signIn() {
  return request('POST', '/auth/teacher/login', { email: TEACHER_EMAIL, password: TEACHER_PASSWORD });
}

let session = await signIn();

if (session.status === 429) {
  throw new Error(
    'POST /auth/teacher/login was rate limited (429). The bootstrap never retries past the limiter: ' +
      'wait for the auth window to reset and re-run. Nothing was written.'
  );
}

if (!session.ok) {
  const registered = await request('POST', '/auth/teacher/register', {
    name: TEACHER_NAME,
    email: TEACHER_EMAIL,
    password: TEACHER_PASSWORD,
    workspaceName: WORKSPACE_NAME
  });
  if (registered.status === 429) {
    throw new Error(
      'POST /auth/teacher/register was rate limited (429). The bootstrap never retries past the limiter: ' +
        'wait for the auth window to reset and re-run.'
    );
  }
  if (!registered.ok) {
    throw new Error(
      `Teacher ${TEACHER_EMAIL} can neither sign in (${session.status}) nor register ` +
        `(POST /auth/teacher/register -> ${registered.status} ${registered.text.slice(0, 200)}). ` +
        'An existing account with a different password has to be reset through the platform admin; ' +
        'the bootstrap never guesses or overwrites a password.'
    );
  }
  const approved = (() => {
    try {
      return JSON.parse(registered.text).approved === true;
    } catch (error) {
      return false;
    }
  })();
  if (!approved) {
    throw new Error(
      'Teacher registered but the server kept it pending, so no session was issued and no profile was written. ' +
        'On the disposable environment either set the platform setting `registration.policy` to `open` ' +
        'before bootstrapping, or approve this account through the admin surface ' +
        '(POST /admin/teachers/:id/approve), then re-run this script. The bootstrap never bypasses that decision.'
    );
  }
  session = await signIn();
  if (!session.ok) {
    throw new Error(`the freshly approved teacher still can not sign in (${session.status}); nothing further was written`);
  }
  console.log('registered the load-test teacher');
}

// A session exists from here on. The profile is only written when the server
// says it is incomplete, so a second run changes nothing.
const me = await call('GET', '/auth/me');
if (me && me.profileComplete === true) {
  console.log('teacher already bootstrapped: signs in and its profile is complete; nothing was written');
} else {
  await call('PATCH', '/auth/me/profile', PROFILE);
  const after = await call('GET', '/auth/me');
  if (!after || after.profileComplete !== true) {
    throw new Error(
      'PATCH /auth/me/profile returned success but the profile is still incomplete. ' +
        'The seeder needs a complete profile: fix the profile fields in this script or the server, then re-run.'
    );
  }
  console.log('wrote the teacher profile; the seeder can run now');
}
