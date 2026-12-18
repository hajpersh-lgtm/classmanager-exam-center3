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
before(async () => {
  ownership = await import(moduleUrl('workspace-ownership.js'));
  students = await import(moduleUrl('students.js'));
  fixtures = await import(moduleUrl('fixtures.js'));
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
  const plan = students.reconcileStudents({ desired: desired, roster: roster });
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
  const plan = students.reconcileStudents({ desired: desired, roster: roster });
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
  const plan = students.reconcileStudents({ desired: desired, roster: roster });
  assert.equal(plan.conflicts[0].code, 'duplicate_name');
  assert.equal(plan.owned.length, 0);
});

test('an existing student without a national code is not the seeded student', () => {
  const desired = cohort();
  const roster = [{ id: 's1', fullName: desired[0].fullName, nationalCodeMasked: '', hasNationalCode: false }];
  const plan = students.reconcileStudents({ desired: desired, roster: roster });
  assert.equal(plan.conflicts[0].code, 'existing_without_national_code');
});

test('a completely empty workspace is all "missing"', () => {
  const plan = students.reconcileStudents({ desired: cohort(), roster: [] });
  assert.equal(plan.missing.length, 3);
  assert.equal(plan.owned.length, 0);
});

test('the sign-in sample is deterministic and spread over the cohort', () => {
  const rows = cohort();
  assert.deepEqual(students.selectLoginSample(rows, 'all'), rows);
  assert.deepEqual(students.selectLoginSample(rows, 0), []);
  const sample = students.selectLoginSample(rows, 2);
  assert.deepEqual(sample.map((row) => row.fullName), [rows[0].fullName, rows[rows.length - 1].fullName]);
  assert.deepEqual(students.selectLoginSample(rows, 2), sample, 'a rerun verifies the same students');
  assert.equal(students.selectLoginSample(rows, 99).length, 3, 'a sample larger than the cohort is the cohort');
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
  assert.match(seed, /reconcileStudents\(/);
  assert.match(seed, /verifyStudentLogins\(/);
  const verifyAt = seed.indexOf('await verifyStudentLogins(');
  const writeStudents = seed.indexOf("'students.json'");
  assert.ok(verifyAt > -1 && writeStudents > -1);
  assert.ok(verifyAt < writeStudents, 'students.json is written only after sign-ins were verified');
  assert.match(seed, /status === 429/);
  assert.match(seed, /never bypasses the limiter/);
});

test('the seeder’s reset only targets its own prefixes', () => {
  const seed = read('tools/loadtest/seed.mjs');
  assert.match(seed, /exam\.title\.startsWith\(EXAM_TITLE_PREFIX\)/);
  assert.match(seed, /question\.text\.startsWith\(QUESTION_TEXT_PREFIX\)/);
  assert.match(seed, /mineIds\.has\(assignment\.examId\)/);
  // Nothing in the reset path deletes a class or a student.
  const resetBlock = seed.slice(seed.indexOf('if (RESET) {'), seed.indexOf('// -------------------------------------------------------------------- class'));
  assert.equal(resetBlock.includes("DELETE', `/classes"), false);
  assert.equal(resetBlock.includes("DELETE', `/students"), false);
});
