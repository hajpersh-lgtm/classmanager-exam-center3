'use strict';
/*
 * Teacher defaults: the national-code and phone rules shared with the API, and
 * the rule that preselects the teacher's grade and last-used class.
 *
 * The module is plain script, so it is loaded into a Node global directly.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

require('../src/core/teacher-defaults.js');
const defaults = globalThis.CM.teacherDefaults;

function classes() {
  return [
    { id: 'c-fifth', name: 'پنجم الف', grade: 'پنجم' },
    { id: 'c-sixth-a', name: 'ششم الف', grade: 'ششم' },
    { id: 'c-sixth-b', name: 'ششم ب', grade: 'ششم' }
  ];
}

test('national code validation matches the server rule', () => {
  assert.equal(defaults.isValidNationalCode('0012345679'), true);
  assert.equal(defaults.isValidNationalCode('۰۰۱۲۳۴۵۶۷۹'), true, 'Persian digits are normalized');
  assert.equal(defaults.isValidNationalCode('0012-345-679'), true, 'separators are ignored');
  assert.equal(defaults.isValidNationalCode('1111111111'), false, 'a repeated digit is invalid');
  assert.equal(defaults.isValidNationalCode('0012345678'), false, 'a wrong check digit is invalid');
  assert.equal(defaults.isValidNationalCode('12345'), false);
  assert.equal(defaults.isValidNationalCode(''), false);
});

test('phone validation accepts Iranian mobile numbers in common spellings', () => {
  assert.equal(defaults.normalizePhone('۰۹۱۲ ۳۴۵ ۶۷۸۹'), '09123456789');
  assert.equal(defaults.normalizePhone('+98 912 345 6789'), '09123456789');
  assert.equal(defaults.normalizePhone('00989123456789'), '09123456789');
  assert.equal(defaults.isValidPhone('09123456789'), true);
  assert.equal(defaults.isValidPhone('9123456789'), false);
  assert.equal(defaults.isValidPhone('0212345678'), false);
});

test('no class is chosen when the teacher has none', () => {
  defaults.remember('');
  assert.equal(defaults.resolveClass([], { profile: { grade: 'ششم' } }), '');
});

test('a single class is selected automatically', () => {
  defaults.remember('');
  assert.equal(defaults.resolveClass([classes()[1]], {}), 'c-sixth-a');
});

test('the profile grade picks the matching class when several exist', () => {
  defaults.remember('');
  assert.equal(defaults.resolveClass(classes(), { profile: { grade: 'ششم' } }), 'c-sixth-a');
  assert.equal(defaults.resolveClass(classes(), { profile: { grade: 'سوم' } }), '');
});

test('the saved default class wins over the grade, and a manual pick wins over both', () => {
  defaults.remember('');
  const me = { profile: { grade: 'ششم', defaultClassId: 'c-sixth-b' } };
  assert.equal(defaults.resolveClass(classes(), me), 'c-sixth-b');
  defaults.remember('c-fifth');
  assert.equal(defaults.resolveClass(classes(), me), 'c-fifth', 'the last manual selection is kept');
});

test('a stale or inaccessible class id is never used', () => {
  defaults.remember('');
  const me = { profile: { defaultClassId: 'deleted-class' } };
  assert.equal(defaults.resolveClass(classes(), me), '');
  defaults.remember('deleted-class');
  assert.equal(defaults.resolveClass(classes(), me), '');
});

test('a new question starts on the profile grade, then on the last saved pair', () => {
  defaults.rememberTaxonomy('', '');
  assert.deepEqual(defaults.taxonomyDefaults({ profile: { grade: 'دهم' } }), { grade: 'دهم', subject: '' });
  defaults.rememberTaxonomy('یازدهم', 'ریاضی');
  assert.deepEqual(
    defaults.taxonomyDefaults({ profile: { grade: 'دهم' } }),
    { grade: 'یازدهم', subject: 'ریاضی' },
    'the last saved pair wins over the profile grade'
  );
  assert.deepEqual(defaults.taxonomyDefaults(null), { grade: 'یازدهم', subject: 'ریاضی' }, 'memory works without a session');
  defaults.rememberTaxonomy('', '');
  assert.deepEqual(defaults.taxonomyDefaults({}), { grade: '', subject: '' }, 'nothing is invented when the profile is empty');
});

test('the default grade comes from the class or workspace, never a constant', () => {
  defaults.remember('');
  defaults.rememberTaxonomy('', '');
  const list = [
    { id: 'c-sixth', name: 'ششم الف', grade: 'ششم' },
    { id: 'c-seventh', name: 'هفتم الف', grade: 'هفتم' }
  ];
  assert.equal(defaults.defaultGrade({ classes: list, activeClassId: 'c-seventh' }), 'هفتم', 'the class in work wins');
  assert.equal(defaults.defaultGrade({ classes: [list[0]] }), 'ششم', 'the only class states the workspace grade');
  assert.equal(defaults.defaultGrade({ classes: list, workspace: { settings: { defaultGrade: 'ششم' } } }), 'ششم');
  assert.equal(defaults.defaultGrade({ classes: list, session: { profile: { grade: 'پنجم' } } }), 'پنجم', 'the profile grade is the last resort');
  assert.equal(defaults.defaultGrade({}), '', 'nothing is invented');
});

test('resolving a default never rewrites the stored workspace grade', () => {
  defaults.remember('');
  defaults.rememberTaxonomy('', '');
  const workspace = { settings: { defaultGrade: 'ششم' } };
  assert.equal(defaults.defaultGrade({ classes: [], workspace: workspace }), 'ششم', 'the stored workspace grade is used when no class is chosen');
  assert.equal(workspace.settings.defaultGrade, 'ششم', 'a form value is never written back');
});

test('the new-question defaults use the class grade before the profile grade', () => {
  defaults.remember('');
  defaults.rememberTaxonomy('', '');
  assert.deepEqual(
    defaults.taxonomyDefaults({ profile: { grade: 'دهم' } }, { classes: [{ id: 'c-sixth', grade: 'ششم' }] }),
    { grade: 'ششم', subject: '' },
    'the class the teacher works in wins over the profile grade'
  );
});

test('the active class grade outranks the grade a previous form saved', () => {
  defaults.remember('');
  // A pair saved by an earlier question. It is a stored value, so it may only
  // fill in when no class is in work.
  defaults.rememberTaxonomy('پنجم', 'ریاضی');
  const list = classes();
  assert.deepEqual(
    defaults.taxonomyDefaults({ profile: { grade: 'پنجم' } }, { classes: list, activeClassId: 'c-sixth-a' }),
    { grade: 'ششم', subject: 'ریاضی' },
    'a sixth-grade class in work beats the stored fifth-grade pair'
  );
  // The teacher switches to the fifth-grade class: the next form starts on
  // fifth even though the stored pair still says sixth.
  defaults.rememberTaxonomy('ششم', 'ریاضی');
  assert.deepEqual(
    defaults.taxonomyDefaults({ profile: { grade: 'ششم' } }, { classes: list, activeClassId: 'c-fifth' }),
    { grade: 'پنجم', subject: 'ریاضی' },
    'the changed active class replaces the stored grade'
  );
});

test('without an active class the stored grade is the fallback, then the profile', () => {
  defaults.remember('');
  defaults.rememberTaxonomy('ششم', 'ریاضی');
  assert.deepEqual(
    defaults.taxonomyDefaults({ profile: { grade: 'پنجم' } }, { classes: classes() }),
    { grade: 'ششم', subject: 'ریاضی' },
    'no class in work: the pair saved last is used'
  );
  defaults.rememberTaxonomy('', '');
  assert.equal(
    defaults.taxonomyDefaults({ profile: { grade: 'پنجم' } }, { classes: classes() }).grade,
    'پنجم',
    'and with nothing saved the profile grade remains the last resort'
  );
});

test('an active class that is not in the list states no grade', () => {
  defaults.remember('');
  defaults.rememberTaxonomy('', '');
  const list = classes();
  assert.equal(defaults.activeClassGrade({ classes: list, activeClassId: 'c-missing' }), '', 'an unknown id invents nothing');
  assert.equal(defaults.activeClassGrade({ classes: list, activeClassId: 'c-fifth' }), 'پنجم');
  assert.equal(defaults.defaultGrade({ classes: list, activeClassId: 'c-missing', workspace: { settings: { defaultGrade: 'ششم' } } }), 'ششم');
});

test('resolving the seeds never rewrites the context it read', () => {
  defaults.remember('');
  defaults.rememberTaxonomy('ششم', 'ریاضی');
  const list = classes();
  const workspace = { settings: { defaultGrade: 'ششم' } };
  const before = JSON.stringify({ list: list, workspace: workspace });
  defaults.taxonomyDefaults({ profile: { grade: 'پنجم' } }, { classes: list, activeClassId: 'c-fifth', workspace: workspace });
  assert.equal(JSON.stringify({ list: list, workspace: workspace }), before, 'a form value is never written back');
});
