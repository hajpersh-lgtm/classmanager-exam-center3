'use strict';
/*
 * Workspace ownership and student reconciliation for the seeder.
 *
 * Two audit findings live here:
 *
 *   1. a workspace whose slug merely equalled `r12-load-workspace` was treated as
 *      the seeder's own, so a reset could reach somebody else's data;
 *   2. students were matched by `fullName` alone, so a same-named student with a
 *      different national code was silently accepted and the harness then signed
 *      in with credentials that were not that account's.
 *
 * Both are pure functions, so the tests need no server and no network.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

globalThis.fetch = () => {
  throw new Error('network access is not allowed in load-harness tests');
};

const moduleUrl = (name) => pathToFileURL(path.join(__dirname, '..', 'tools', 'loadtest', name)).href;
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let ownership = null;
let students = null;
let fixtures = null;
let manifestModule = null;
before(async () => {
  ownership = await import(moduleUrl('workspace-ownership.js'));
  students = await import(moduleUrl('students.js'));
  fixtures = await import(moduleUrl('fixtures.js'));
  manifestModule = await import(moduleUrl('manifest.js'));
});

/** The manifest this seeder would have written for these rows. */
const manifestFor = (workspaceId, rows) => ({
  workspaceId: workspaceId,
  students: rows.map((row) => ({
    fullName: row.fullName,
    nationalCodeHash: manifestModule.nationalCodeHash(row.nationalCode)
  }))
});

const WORKSPACE = {
  id: 'ws-1',
  slug: 'r12-load-workspace',
  name: 'R12 Load Workspace',
  ownerUserId: 'user-1',
  role: 'owner'
};

const emptyInventory = () => ({ classes: [], exams: [], questions: [], students: [] });

// ------------------------------------------------------------ ownership gate

test('a workspace is owned only when the server says this teacher owns it', () => {
  const result = ownership.assessWorkspaceOwnership({
    workspace: WORKSPACE,
    markerWorkspaceId: 'ws-1',
    inventory: emptyInventory()
  });
  assert.equal(result.owned, true);
  assert.equal(result.reason, null);
});

test('a matching slug is not ownership: a workspace owned by somebody else is refused', () => {
  const result = ownership.assessWorkspaceOwnership({
    workspace: { ...WORKSPACE, role: 'teacher', ownerUserId: 'someone-else' },
    markerWorkspaceId: null,
    inventory: emptyInventory()
  });
  assert.equal(result.owned, false);
  assert.equal(result.reason, 'not_owner');
  assert.match(ownership.ownershipMessage(result, WORKSPACE), /not owned by the signed-in load-test teacher/);
});

test('a workspace with no owner at all is refused', () => {
  const result = ownership.assessWorkspaceOwnership({
    workspace: { ...WORKSPACE, ownerUserId: null },
    markerWorkspaceId: null,
    inventory: emptyInventory()
  });
  assert.equal(result.owned, false);
  assert.equal(result.reason, 'not_owner');
});

test('the slug and the name both have to match', () => {
  const slug = ownership.assessWorkspaceOwnership({
    workspace: { ...WORKSPACE, slug: 'other-workspace' },
    markerWorkspaceId: null,
    inventory: emptyInventory()
  });
  assert.equal(slug.owned, false);
  assert.equal(slug.reason, 'slug_mismatch');

  const name = ownership.assessWorkspaceOwnership({
    workspace: { ...WORKSPACE, name: 'Someone Else School' },
    markerWorkspaceId: null,
    inventory: emptyInventory()
  });
  assert.equal(name.owned, false);
  assert.equal(name.reason, 'name_mismatch');
});

test('a missing workspace is reported instead of created implicitly', () => {
  const result = ownership.assessWorkspaceOwnership({ workspace: null, markerWorkspaceId: null, inventory: emptyInventory() });
  assert.equal(result.owned, false);
  assert.equal(result.reason, 'workspace_missing');
});

test('a workspace id recorded by another run refuses a different workspace', () => {
  const result = ownership.assessWorkspaceOwnership({
    workspace: WORKSPACE,
    markerWorkspaceId: 'ws-other',
    inventory: emptyInventory()
  });
  assert.equal(result.owned, false);
  assert.equal(result.reason, 'marker_mismatch');
  assert.match(ownership.ownershipMessage(result, WORKSPACE), /different workspace/);
});

test('a first run refuses a workspace that already holds content the seeder did not create', () => {
  const inventory = {
    classes: [{ id: 'c1', name: 'Grade 9 Biology' }],
    exams: [{ id: 'e1', title: 'Final term exam' }],
    questions: [{ id: 'q1', text: 'What is a cell?' }],
    students: [{ id: 's1', fullName: 'Real Student' }]
  };
  const result = ownership.assessWorkspaceOwnership({ workspace: WORKSPACE, markerWorkspaceId: null, inventory: inventory });
  assert.equal(result.owned, false);
  assert.equal(result.reason, 'foreign_content');
  assert.equal(result.foreign.length, 4);
  assert.match(ownership.ownershipMessage(result, WORKSPACE), /Nothing was written/);
});

test('the seeder’s own rows are not foreign content', () => {
  const inventory = {
    classes: [{ id: 'c1', name: fixtures.CLASS_NAME }],
    exams: [{ id: 'e1', title: fixtures.examTitle(50, 'run-1') }],
    questions: [{ id: 'q1', text: fixtures.questionDraft(0).text }],
    students: [{ id: 's1', fullName: fixtures.studentRows(1, 'pw')[0].fullName }]
  };
  const result = ownership.assessWorkspaceOwnership({ workspace: WORKSPACE, markerWorkspaceId: null, inventory: inventory });
  assert.equal(result.owned, true);
  assert.equal(result.foreign.length, 0);
});

test('a recorded marker tolerates foreign rows it will never touch', () => {
  const inventory = { classes: [{ id: 'c1', name: 'Grade 9 Biology' }], exams: [], questions: [], students: [] };
  const result = ownership.assessWorkspaceOwnership({
    workspace: WORKSPACE,
    markerWorkspaceId: WORKSPACE.id,
    inventory: inventory
  });
  assert.equal(result.owned, true);
  assert.equal(result.foreign.length, 1, 'the foreign row is still reported, just not fatal');
});

// ------------------------------------------------------ student reconciliation

const cohort = () => fixtures.studentRows(3, 'Student123!');

test('the national-code mask matches the API’s own format', () => {
  assert.equal(students.maskNationalCode('0012345678'), '***5678');
  assert.equal(students.maskNationalCode(''), '');
  assert.equal(students.maskNationalCode(null), '');
});

test('students are matched by name and national code', () => {
  const desired = cohort();
  const roster = desired.map((row, index) => ({
    id: `s${index}`,
    fullName: row.fullName,
    nationalCodeMasked: students.maskNationalCode(row.nationalCode),
    hasNationalCode: true
  }));
  const plan = students.reconcileStudents({
    desired: desired,
    roster: roster,
    manifest: manifestFor('ws-1', desired),
    workspaceId: 'ws-1'
  });
  assert.equal(plan.owned.length, 3);
  assert.equal(plan.missing.length, 0);
  assert.equal(plan.conflicts.length, 0);
});

test('a same-named student with a different national code stops the seeder', () => {
  const desired = cohort();
  const roster = [
    {
      id: 's1',
      fullName: desired[0].fullName,
      nationalCodeMasked: '***9999',
      hasNationalCode: true
    }
  ];
  const plan = students.reconcileStudents({
    desired: desired,
    roster: roster,
    manifest: manifestFor('ws-1', desired),
    workspaceId: 'ws-1'
  });
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].code, 'national_code_mismatch');
  assert.match(plan.conflicts[0].message, /same name, different person/);
  assert.equal(plan.owned.length, 0);
  assert.equal(plan.missing.length, 2, 'the other two students are still missing and would be imported');
});

test('two students with the seeder’s name are ambiguous, not "already ours"', () => {
  const desired = cohort();
  const roster = [
    { id: 's1', fullName: desired[0].fullName, nationalCodeMasked: students.maskNationalCode(desired[0].nationalCode), hasNationalCode: true },
    { id: 's2', fullName: desired[0].fullName, nationalCodeMasked: students.maskNationalCode(desired[0].nationalCode), hasNationalCode: true }
  ];
  const plan = students.reconcileStudents({
    desired: desired,
    roster: roster,
    manifest: manifestFor('ws-1', desired),
    workspaceId: 'ws-1'
  });
  assert.equal(plan.conflicts[0].code, 'duplicate_name');
  assert.equal(plan.owned.length, 0);
});

test('an existing student without a national code is not the seeded student', () => {
  const desired = cohort();
  const roster = [{ id: 's1', fullName: desired[0].fullName, nationalCodeMasked: '', hasNationalCode: false }];
  const plan = students.reconcileStudents({
    desired: desired,
    roster: roster,
    manifest: manifestFor('ws-1', desired),
    workspaceId: 'ws-1'
  });
  assert.equal(plan.conflicts[0].code, 'existing_without_national_code');
});

test('a completely empty workspace is all "missing"', () => {
  const plan = students.reconcileStudents({ desired: cohort(), roster: [], manifest: null, workspaceId: 'ws-1' });
  assert.equal(plan.missing.length, 3);
  assert.equal(plan.owned.length, 0);
});

test('a mask match alone is not proof: without a manifest entry the row is unproven', () => {
  const desired = cohort();
  const roster = [
    {
      id: 's1',
      fullName: desired[0].fullName,
      nationalCodeMasked: students.maskNationalCode(desired[0].nationalCode),
      hasNationalCode: true
    }
  ];
  const plan = students.reconcileStudents({ desired: desired, roster: roster, manifest: null, workspaceId: 'ws-1' });
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].code, 'identity_unproven');
  assert.match(plan.conflicts[0].message, /last four digits/);
  assert.equal(plan.owned.length, 0);
});

/** Two distinct, valid fixture national codes whose masks collide. */
function collisionPair() {
  const seen = new Map();
  for (let index = 0; index < 5000; index += 1) {
    const code = fixtures.fixtureNationalCode(310000000 + index);
    const mask = students.maskNationalCode(code);
    if (seen.has(mask)) return [seen.get(mask), code];
    seen.set(mask, code);
  }
  throw new Error('no last-four collision found in the fixture range');
}

test('two national codes that share their last four digits are told apart by the manifest', () => {
  const pair = collisionPair();
  assert.notEqual(pair[0], pair[1], 'the codes really are different');
  assert.equal(
    students.maskNationalCode(pair[0]),
    students.maskNationalCode(pair[1]),
    'and their masks really do collide'
  );
  assert.notEqual(manifestModule.nationalCodeHash(pair[0]), manifestModule.nationalCodeHash(pair[1]));

  const row = { fullName: 'R12 Student 001', nationalCode: pair[0], password: 'Student123!' };
  const roster = [
    {
      id: 's1',
      fullName: row.fullName,
      nationalCodeMasked: students.maskNationalCode(pair[1]),
      hasNationalCode: true
    }
  ];

  // The manifest proves a *different* person whose mask happens to collide.
  const foreign = students.reconcileStudents({
    desired: [row],
    roster: roster,
    manifest: manifestFor('ws-1', [{ fullName: row.fullName, nationalCode: pair[1] }]),
    workspaceId: 'ws-1'
  });
  assert.equal(foreign.owned.length, 0, 'a colliding mask is not this account');
  assert.equal(foreign.conflicts[0].code, 'identity_unproven');

  // The manifest proves this exact code, so the row is ours.
  const own = students.reconcileStudents({
    desired: [row],
    roster: roster,
    manifest: manifestFor('ws-1', [row]),
    workspaceId: 'ws-1'
  });
  assert.equal(own.conflicts.length, 0);
  assert.equal(own.owned.length, 1);
});

test('a manifest from another environment proves nothing and is refused', () => {
  const desired = cohort();
  const check = manifestModule.assessStudentManifest(manifestFor('ws-other', desired), 'ws-1');
  assert.equal(check.usable, false);
  assert.equal(check.reason, 'manifest_other_workspace');
  assert.match(check.message, /belongs to workspace ws-other/);

  const roster = desired.map((row, index) => ({
    id: `s${index}`,
    fullName: row.fullName,
    nationalCodeMasked: students.maskNationalCode(row.nationalCode),
    hasNationalCode: true
  }));
  const plan = students.reconcileStudents({
    desired: desired,
    roster: roster,
    manifest: manifestFor('ws-other', desired),
    workspaceId: 'ws-1'
  });
  assert.equal(plan.owned.length, 0);
  assert.equal(plan.conflicts.length, 3);
  assert.ok(plan.conflicts.every((conflict) => conflict.code === 'identity_unproven'));
});

test('a manifest that can not be read is not read as "no accounts"', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadtest-manifest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(manifestModule.readStudentManifest(dir), null, 'no file is a first run in this OUT_DIR');
  fs.writeFileSync(path.join(dir, manifestModule.STUDENT_MANIFEST_FILE), '{not json');
  assert.throws(() => manifestModule.readStudentManifest(dir), /can not be trusted/);
});

test('only name, national code and password are written for the harness', () => {
  const rows = students.outputRows([{ fullName: 'A', nationalCode: '0012345678', password: 'p', id: 'x', extra: true }]);
  assert.deepEqual(rows, [{ fullName: 'A', nationalCode: '0012345678', password: 'p' }]);
});

// ------------------------------------------------------------- seeder wiring

test('the seeder reads the real import contract, not a guessed one', () => {
  const seed = read('tools/loadtest/seed.mjs');
  // The endpoint answers { created: <count>, skipped: <count>, errors: [...] }.
  assert.match(seed, /result\.errors/);
  assert.match(seed, /Number\(result && result\.created\)/);
  assert.equal(/result\.created\.length/.test(seed), false, 'created is a count, not an array');
  assert.equal(/result\.issues/.test(seed), false, 'the issues array is called errors');
});

test('the seeder gates ownership before any write and verifies sign-ins before writing output', () => {
  const seed = read('tools/loadtest/seed.mjs');
  const ownershipAt = seed.indexOf('assessWorkspaceOwnership(');
  // The first write *into the workspace*: teacher sign-in is a session, not data.
  const firstWorkspaceWrite = seed.indexOf("call('POST', `/workspaces/");
  const resetAt = seed.indexOf('if (RESET) {');
  assert.ok(ownershipAt > -1 && firstWorkspaceWrite > -1 && resetAt > -1);
  assert.ok(ownershipAt < firstWorkspaceWrite, 'ownership is decided before the first workspace write');
  assert.ok(ownershipAt < resetAt, 'ownership is decided before reset can delete anything');
  // No account write in front of the gate either: the seeder signs in only, and
  // registering the account or completing its profile is the separate bootstrap.
  assert.equal(seed.includes('/auth/teacher/register'), false, 'the seeder never registers the teacher account');
  assert.equal(seed.includes('/auth/me/profile'), false, 'the seeder never changes the teacher profile');
  const signInAt = seed.indexOf("call('POST', '/auth/teacher/login'");
  assert.ok(signInAt > -1 && signInAt < ownershipAt, 'the only request in front of the gate is the sign-in');
  assert.match(seed, /reconcileStudents\(/);
  assert.match(seed, /verifyStudentLogins\(/);
  const verifyAt = seed.indexOf('await verifyStudentLogins(');
  const writeStudents = seed.indexOf("'students.json'");
  assert.ok(verifyAt > -1 && writeStudents > -1);
  assert.ok(verifyAt < writeStudents, 'students.json is written only after sign-ins were verified');
  assert.match(seed, /status === 429/);
  assert.match(seed, /never retries past the limiter/);
});

test('no inventory read is allowed to fail open', () => {
  const seed = read('tools/loadtest/seed.mjs');
  assert.equal(seed.includes('.catch(() => [])'), false, 'a failed read must never become an empty list');
  assert.match(seed, /async function readList\(/);
  for (const route of ['classes', 'exams', 'questions', 'students', 'assignments']) {
    const needle = 'readList(`/workspaces/${ws.id}/' + route + '`';
    assert.ok(seed.includes(needle), `${route} is read through the fail-closed helper`);
  }
  assert.match(seed, /a list it could not read is not an empty list/);
});

test('the seeder proves identity with the manifest and verifies every emitted account', () => {
  const seed = read('tools/loadtest/seed.mjs');
  assert.match(seed, /readStudentManifest\(OUT_DIR\)/);
  assert.match(seed, /assessStudentManifest\(manifest, ws\.id\)/);
  assert.match(seed, /reconcileStudents\(\{ desired: rows, roster: roster, manifest: manifest, workspaceId: ws\.id \}\)/);
  assert.equal(/selectLoginSample|VERIFY_LOGINS/.test(seed), false, 'there is no sample size and no opt-out');
  assert.match(seed, /students were not proven by sign-in/);
});

test('the seeder’s reset deletes only ids the record manifest proves', () => {
  const seed = read('tools/loadtest/seed.mjs');
  assert.match(seed, /readSeedManifest\(OUT_DIR\)/);
  assert.match(seed, /assessSeedManifest\(/);
  assert.match(seed, /recordSeedRecords\(/);
  assert.match(seed, /seedManifest\.examIds/);
  assert.match(seed, /seedManifest\.questionIds/);
  assert.match(seed, /seedManifest\.assignmentIds/);
  // Nothing in the reset path deletes a class or a student.
  const resetBlock = seed.slice(seed.indexOf('if (RESET) {'), seed.indexOf('// -------------------------------------------------------------------- class'));
  assert.equal(resetBlock.includes("DELETE', `/classes"), false);
  assert.equal(resetBlock.includes("DELETE', `/students"), false);
  // A prefix is a label, never the delete decision.
  assert.equal(resetBlock.includes('startsWith(EXAM_TITLE_PREFIX)'), false, 'an exam title prefix is not proof');
  assert.equal(resetBlock.includes('startsWith(QUESTION_TEXT_PREFIX)'), false, 'a question text prefix is not proof');
});
