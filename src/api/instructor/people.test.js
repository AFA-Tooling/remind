import test from 'node:test';
import assert from 'node:assert/strict';

import peopleHandler from './people.js';
import coursesHandler, { refreshCourseRoster } from './courses.js';
import accountRole from '../account/role.js';
import { memoryDb, makeRes } from '../testing/memoryDb.js';

process.env.INSTRUCTOR_EMAILS = 'prof@b.edu,other@b.edu';

const COURSE_DOC = 'uid-prof__c1';
/** Prof's published course CS 70 (Gradescope: Ana and Bo; Ana has an account) and another course of theirs. */
const seed = (course = {}) => memoryDb({
  'user_profiles/uid-prof': { email: 'prof@b.edu', role: 'instructor', name: 'Pat Prof' },
  'user_profiles/uid-other': { email: 'other@b.edu', role: 'instructor' },
  'user_profiles/uid-tia': { email: 'tia@b.edu', role: 'instructor', name: 'Tia Ta' },
  [`instructor_courses/${COURSE_DOC}`]: {
    owner_uid: 'uid-prof', course_id: 'c1', course_name: 'CS 70', course_code: 'CS70-FA26', term: 'Fall 2026',
    status: 'finalized', gradescope_course_id: '42', assignment_count: 0, ...course,
  },
  'instructor_courses/uid-prof__c2': {
    owner_uid: 'uid-prof', course_id: 'c2', course_name: 'CS 71', course_code: 'CS71-FA26', status: 'finalized',
  },
  'class_roster/ana@b.edu': { name: 'Ana', email: 'ana@b.edu', course_codes: ['CS70-FA26'], course_code: 'CS70-FA26' },
  'class_roster/bo@b.edu': { name: 'Bo', email: 'Bo@b.edu', course_codes: ['CS70-FA26'], course_code: 'CS70-FA26' },
  'students/ana@b.edu': { email: 'ana@b.edu', phone_number: '5551234567', course_codes: ['CS70-FA26'] },
});
const as = (who, extra) => async () => ({ authorized: true, uid: `uid-${who}`, email: `${who}@b.edu`, email_verified: true, ...extra });
let emails = []; // what the last requests would have sent
const sendAccessEmails = async messages => { emails.push(...messages); return messages.length ? { emailed: messages.length } : {}; };
async function call(handler, db, who, req, extra) {
  const res = makeRes();
  await handler(req, res, {
    verifyUserAuth: as(who, extra), getDb: () => db, sendAccessEmails,
    importRoster: async id => ({ course_id: id, students: [{ name: 'Ana', email: 'ana@b.edu' }] }),
  });
  return res;
}
const people = (db, who, method, input = {}) =>
  call(peopleHandler, db, who, { method, ...(method === 'GET' ? { query: { course_id: 'c1' } } : { body: { course_id: 'c1', ...input } }) });
const courses = (db, who, method, body, extra) => call(coursesHandler, db, who, { method, body }, extra);
const addTa = db => people(db, 'prof', 'POST', { kind: 'staff', role: 'ta', people: [{ email: 'Tia@b.edu' }] });

test('the creator sees the staff and the students, with nothing private about them', async () => {
  const res = await people(seed(), 'prof', 'GET');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.staff, [
    { email: 'prof@b.edu', name: 'Pat Prof', role: 'owner', role_name: 'Instructor', has_account: true, is_you: true },
  ]);
  assert.deepEqual(res.body.students, [
    { email: 'ana@b.edu', name: 'Ana', added_by_hand: false, has_account: true },
    { email: 'Bo@b.edu', name: 'Bo', added_by_hand: false, has_account: false },
  ]);
});

test('a TA gets into that course only, without being on the instructor list', async () => {
  const db = seed();
  assert.equal((await courses(db, 'tia', 'GET')).statusCode, 403);
  const added = await addTa(db);
  assert.deepEqual(added.body.staff.map(p => [p.name, p.role_name, p.has_account]), [['Pat Prof', 'Instructor', true], ['Tia Ta', 'TA', true]]);

  const list = await courses(db, 'tia', 'GET');
  assert.deepEqual(list.body.courses.map(c => [c.course_name, c.my_role]), [['CS 70', 'ta']]);
  assert.equal(list.body.can_create_courses, false);
  assert.equal((await people(db, 'tia', 'GET')).body.students.length, 2);

  // An unverified account with the same address gets nothing.
  assert.equal((await courses(db, 'tia', 'GET', undefined, { email_verified: false })).statusCode, 403);
});

test('a TA can work on the course, but not archive or delete it, change its staff, create one or touch another', async () => {
  const db = seed();
  await addTa(db);
  const add = await courses(db, 'tia', 'PUT', { action: 'add_assignment', course_id: 'c1', assignment_name: 'Homework 1', due: '2026-10-01' });
  assert.equal(add.statusCode, 200);
  assert.equal(add.body.assignment.owner_uid, 'uid-prof', 'saved in the course, not under the TA');
  assert.equal((await courses(db, 'prof', 'GET')).body.courses[0].assignments.length, 1);
  assert.ok([...db._docs.keys()].some(key => key.startsWith('deadlines/')), 'students get it');

  assert.equal((await courses(db, 'tia', 'PUT', { action: 'archive', course_id: 'c1' })).statusCode, 403);
  assert.equal((await courses(db, 'tia', 'PUT', { action: 'unarchive', course_id: 'c1' })).statusCode, 403);
  assert.equal((await courses(db, 'tia', 'DELETE', { course_id: 'c1' })).statusCode, 403);
  assert.equal((await courses(db, 'tia', 'POST', { course_name: 'Mine' })).statusCode, 403);
  assert.equal((await courses(db, 'tia', 'PUT', { action: 'archive', course_id: 'c2' })).statusCode, 404);
  assert.equal((await people(db, 'tia', 'POST', { kind: 'staff', role: 'ta', people: [{ email: 'x@b.edu' }] })).statusCode, 403);
  assert.equal((await people(db, 'tia', 'DELETE', { kind: 'staff', email: 'tia@b.edu' })).statusCode, 403);
  assert.ok(db._docs.has(`instructor_courses/${COURSE_DOC}`));
});

test('another instructor can’t see or change the course', async () => {
  const db = seed();
  assert.equal((await people(db, 'other', 'GET')).statusCode, 404);
  assert.equal((await people(db, 'other', 'POST', { kind: 'student', people: [{ email: 'x@b.edu' }] })).statusCode, 404);
  assert.equal((await courses(db, 'other', 'DELETE', { course_id: 'c1' })).statusCode, 404);
});

test('an instructor on the list can also be on another’s staff', async () => {
  const db = seed();
  await people(db, 'prof', 'POST', { kind: 'staff', role: 'co_instructor', people: [{ email: 'other@b.edu' }] });
  db._docs.set('instructor_courses/uid-other__c9', { owner_uid: 'uid-other', course_id: 'c9', course_name: 'Own', status: 'finalized' });
  const { body } = await courses(db, 'other', 'GET');
  assert.deepEqual(body.courses.map(c => [c.course_name, c.my_role]), [['CS 70', 'co_instructor'], ['Own', 'owner']]);
  assert.equal(body.can_create_courses, true);
});

test('only someone on the instructor list can be, and stay, a co-instructor', async () => {
  const db = seed();
  const add = (...emails) => people(db, 'prof', 'POST', { kind: 'staff', role: 'co_instructor', people: emails.map(email => ({ email })) });
  const refused = await add('tia@b.edu');
  assert.equal(refused.statusCode, 400);
  assert.match(refused.body.error, /tia@b\.edu isn’t approved as an instructor on AutoRemind/);
  const some = await add('tia@b.edu', 'other@b.edu');
  assert.deepEqual([some.body.added, some.body.already, some.body.not_on_list], [1, 0, ['tia@b.edu']]);
  // A TA can't be made one either.
  await addTa(db);
  assert.equal((await add('tia@b.edu')).statusCode, 400);
  assert.deepEqual((await courses(db, 'tia', 'GET')).body.courses.map(c => c.my_role), ['ta']);

  db._docs.set('instructor_allowlist/tia@b.edu', { email: 'tia@b.edu' });
  assert.equal((await add('tia@b.edu')).statusCode, 200);
  assert.deepEqual((await courses(db, 'tia', 'GET')).body.courses.map(c => c.my_role), ['co_instructor']);
  db._docs.delete('instructor_allowlist/tia@b.edu');
  assert.equal((await courses(db, 'tia', 'GET')).statusCode, 403, 'off the list, like any instructor');
  assert.equal((await people(db, 'tia', 'GET')).statusCode, 403);
});

test('a co-instructor can do all the creator can in the course', async () => {
  const db = seed();
  db._docs.set('instructor_allowlist/tia@b.edu', { email: 'tia@b.edu' });
  await people(db, 'prof', 'POST', { kind: 'staff', role: 'co_instructor', people: [{ email: 'tia@b.edu' }] });
  assert.equal((await people(db, 'tia', 'GET')).body.can_manage_staff, true);
  const staff = async () => (await people(db, 'prof', 'GET')).body.staff.map(p => [p.email, p.role]);
  // Neither the creator's place nor their own role can be changed this way.
  await people(db, 'tia', 'POST', { kind: 'staff', role: 'ta', people: ['uma', 'prof', 'tia'].map(who => ({ email: `${who}@b.edu` })) });
  assert.deepEqual(await staff(), [['prof@b.edu', 'owner'], ['tia@b.edu', 'co_instructor'], ['uma@b.edu', 'ta']]);
  assert.equal((await people(db, 'tia', 'DELETE', { kind: 'staff', email: 'prof@b.edu' })).statusCode, 404);
  assert.equal((await people(db, 'tia', 'DELETE', { kind: 'staff', email: 'tia@b.edu' })).statusCode, 400);
  assert.equal((await people(db, 'tia', 'DELETE', { kind: 'staff', email: 'uma@b.edu' })).statusCode, 200);

  assert.equal((await courses(db, 'tia', 'PUT', { action: 'archive', course_id: 'c1' })).statusCode, 200);
  assert.equal((await courses(db, 'tia', 'PUT', { action: 'unarchive', course_id: 'c1' })).statusCode, 200);
  assert.equal((await courses(db, 'tia', 'GET')).body.can_create_courses, true);
  assert.equal((await courses(db, 'tia', 'DELETE', { course_id: 'c2' })).statusCode, 404, 'not a course they are on');
  assert.equal((await courses(db, 'tia', 'DELETE', { course_id: 'c1' })).statusCode, 200);
  assert.equal(db._docs.has(`instructor_courses/${COURSE_DOC}`), false);
  assert.ok(db._docs.has('instructor_courses/uid-prof__c2'));
});

test('a removed TA is out at once', async () => {
  const db = seed();
  await addTa(db);
  assert.equal((await people(db, 'prof', 'DELETE', { kind: 'staff', email: 'tia@b.edu' })).statusCode, 200);
  assert.equal((await courses(db, 'tia', 'GET')).statusCode, 403);
  assert.equal((await people(db, 'tia', 'GET')).statusCode, 403);
});

test('a student in one class who is a TA in another can switch between the roles', async () => {
  const db = seed();
  db._docs.set('students/tia@b.edu', { email: 'tia@b.edu', course_codes: ['CS61A'] });
  await addTa(db);
  const role = (method, body) => call(accountRole, db, 'tia', { method, body });
  for (const wanted of ['student', 'instructor', 'student', 'instructor']) {
    assert.equal((await role('PUT', { role: wanted })).statusCode, 200);
    assert.equal((await role('GET')).body.role, wanted);
    assert.equal((await courses(db, 'tia', 'GET')).statusCode, wanted === 'instructor' ? 200 : 403);
  }
  assert.deepEqual(db._docs.get('students/tia@b.edu').course_codes, ['CS61A'], 'their own class is untouched');
  // Off the staff again: a student, not stuck.
  await people(db, 'prof', 'DELETE', { kind: 'staff', email: 'tia@b.edu' });
  assert.equal((await role('GET')).body.role, 'student');
});

test('students added by hand join the roster without getting an account', async () => {
  const db = seed();
  db._docs.set('students/cy@b.edu', { email: 'cy@b.edu', course_codes: ['CS61A'] });
  const res = await people(db, 'prof', 'POST', {
    kind: 'student', people: [{ name: 'Cy', email: 'CY@b.edu' }, { name: 'Dee', email: 'dee@b.edu' }, { name: 'Ana', email: 'ana@b.edu' }],
  });
  assert.deepEqual([res.body.added, res.body.already], [2, 1], 'Ana is on the roster already');
  assert.deepEqual(
    res.body.students.map(s => [s.name, s.added_by_hand, s.has_account]),
    [['Ana', false, true], ['Bo', false, false], ['Cy', true, true], ['Dee', true, false]],
  );
  assert.deepEqual(db._docs.get('class_roster/dee@b.edu').course_codes, ['CS70-FA26']);
  assert.equal(db._docs.has('students/dee@b.edu'), false);
});

test('a Gradescope sync keeps hand-added students and still drops the others', async () => {
  const db = seed();
  await people(db, 'prof', 'POST', { kind: 'student', people: [{ name: 'Dee', email: 'dee@b.edu' }, { name: 'Eve', email: 'eve@b.edu' }] });
  const sync = async students => refreshCourseRoster(
    db, await db.collection('instructor_courses').doc(COURSE_DOC).get(), async () => ({ students, submissions: [] }),
  );
  await sync([{ name: 'Ana', email: 'ana@b.edu' }, { name: 'Eve E', email: 'Eve@b.edu' }]);
  assert.equal(db._docs.has('class_roster/bo@b.edu'), false, 'dropped on Gradescope');
  const { students } = (await people(db, 'prof', 'GET')).body;
  assert.deepEqual(students.map(s => [s.name, s.added_by_hand]), [['Ana', false], ['Dee', true], ['Eve E', false]]);
  // Eve drops the class on Gradescope, but was added by hand.
  await sync([{ name: 'Ana', email: 'ana@b.edu' }]);
  assert.deepEqual((await people(db, 'prof', 'GET')).body.students.map(s => s.added_by_hand), [false, true, true]);
});

test('removing a hand-added student takes the course off their account; Gradescope’s can’t be removed', async () => {
  const db = seed();
  db._docs.set('students/cy@b.edu', { email: 'cy@b.edu', course_codes: ['CS61A', 'CS70-FA26'], course_code: 'CS61A' });
  db._docs.set('class_roster/cy@b.edu', { name: 'Cyrus', email: 'cy@b.edu', course_codes: ['CS61A'], course_code: 'CS61A' });
  await people(db, 'prof', 'POST', { kind: 'student', people: [{ name: 'Wrong', email: 'cy@b.edu' }] });
  assert.equal(db._docs.get('class_roster/cy@b.edu').name, 'Cyrus', 'the name their other class knows is kept');
  await people(db, 'prof', 'DELETE', { kind: 'student', email: 'cy@b.edu' });
  assert.deepEqual(db._docs.get('class_roster/cy@b.edu').course_codes, ['CS61A']);
  assert.deepEqual(db._docs.get('students/cy@b.edu').course_codes, ['CS61A']);
  assert.equal((await people(db, 'prof', 'DELETE', { kind: 'student', email: 'ana@b.edu' })).statusCode, 404);
  assert.ok(db._docs.has('class_roster/ana@b.edu'));
});

test('students added before publishing join the roster once the course is published', async () => {
  for (const gradescope of ['42', null]) {
    const db = seed({ status: 'pending_review', gradescope_course_id: gradescope });
    const res = await people(db, 'prof', 'POST', { kind: 'student', people: [{ name: 'Dee', email: 'dee@b.edu' }] });
    assert.ok(res.body.students.some(s => s.email === 'dee@b.edu'), 'listed right away');
    assert.equal(db._docs.has('class_roster/dee@b.edu'), false);
    assert.equal((await courses(db, 'prof', 'PUT', { action: 'finalize', course_id: 'c1', approved_assignment_ids: [] })).statusCode, 200);
    assert.deepEqual(db._docs.get('class_roster/dee@b.edu').course_codes, ['CS70-FA26']);
  }
});

test('deleting a course deletes its staff and hand-added students', async () => {
  const db = seed();
  await addTa(db);
  await people(db, 'prof', 'POST', { kind: 'student', people: [{ name: 'Dee', email: 'dee@b.edu' }] });
  assert.equal((await courses(db, 'prof', 'DELETE', { course_id: 'c1' })).statusCode, 200);
  assert.deepEqual([...db._docs.keys()].filter(key => /instructor_course_(staff|students)|class_roster/.test(key)), []);
  assert.equal((await courses(db, 'tia', 'GET')).statusCode, 403);
});

test('a sync before publishing lists Gradescope’s students without enrolling anyone', async () => {
  const db = seed({ status: 'pending_review' });
  for (const email of ['ana', 'bo']) db._docs.delete(`class_roster/${email}@b.edu`);
  await people(db, 'prof', 'POST', { kind: 'student', people: [{ name: 'Dee', email: 'dee@b.edu' }] });
  assert.equal((await people(db, 'prof', 'GET')).body.roster_synced_at, null);

  const synced = await courses(db, 'prof', 'PUT', { action: 'sync_roster', course_id: 'c1' });
  assert.deepEqual(synced.body.roster, { students: 1, waiting: true });
  const { body } = await people(db, 'prof', 'GET');
  assert.equal(body.published, false);
  assert.ok(body.roster_synced_at);
  assert.deepEqual(body.students.map(s => [s.email, s.added_by_hand, s.has_account]), [['ana@b.edu', false, true], ['dee@b.edu', true, false]]);
  const enrolled = () => [...db._docs.keys()].filter(key => key.startsWith('class_roster/')).sort();
  assert.deepEqual(enrolled(), []);
  assert.deepEqual(db._docs.get('students/ana@b.edu').course_codes, ['CS70-FA26'], 'their account is not touched');
  const again = await people(db, 'prof', 'POST', { kind: 'student', people: [{ email: 'ana@b.edu' }] });
  assert.deepEqual([again.body.added, again.body.already], [0, 1], 'Ana is listed already');

  // A list read from another Gradescope course does not count.
  const course = db._docs.get(`instructor_courses/${COURSE_DOC}`);
  db._docs.set(`instructor_courses/${COURSE_DOC}`, { ...course, gradescope_course_id: '43' });
  assert.deepEqual((await people(db, 'prof', 'GET')).body.students.map(s => s.email), ['dee@b.edu']);
  db._docs.set(`instructor_courses/${COURSE_DOC}`, course);

  await courses(db, 'prof', 'PUT', { action: 'finalize', course_id: 'c1', approved_assignment_ids: [] });
  assert.deepEqual(enrolled(), ['class_roster/ana@b.edu', 'class_roster/dee@b.edu']);
  assert.equal(db._docs.has(`instructor_course_waiting_rosters/${COURSE_DOC}`), false);
  assert.equal((await people(db, 'prof', 'GET')).body.published, true);
});

test('names are saved from the sign-in account for instructors, never for students', async () => {
  const db = seed();
  const role = (who, method, body) => call(accountRole, db, who, { method, body }, { name: `${who} Google` });
  const saved = who => db._docs.get(`user_profiles/uid-${who}`).name;
  await role('sam', 'PUT', { role: 'student' });
  await role('sam', 'GET');
  assert.equal(saved('sam'), undefined);
  await role('other', 'GET');
  assert.equal(saved('other'), 'other Google');
});

test('a list without a valid email is refused', async () => {
  const db = seed();
  for (const list of [undefined, [], [{ email: 'nope' }], [{ email: 'a/b@c.edu' }]]) {
    assert.equal((await people(db, 'prof', 'POST', { kind: 'student', people: list })).statusCode, 400);
  }
  assert.equal((await people(db, 'prof', 'POST', { kind: 'staff', role: 'dean', people: [{ email: 'x@b.edu' }] })).statusCode, 400);
});

test('new staff get one email; adding them again or adding students sends none', async () => {
  const db = seed();
  db._docs.set('instructor_allowlist/tia@b.edu', { email: 'tia@b.edu' });
  const sent = async (method, input) => { emails = []; const res = await people(db, 'prof', method, input); return [res.body.emailed, emails.map(e => e.to)]; };
  const tia = role => ({ kind: 'staff', role, people: [{ email: 'tia@b.edu' }] });
  assert.deepEqual(await sent('POST', tia('ta')), [1, ['tia@b.edu']]);
  assert.match(emails[0].text, /prof@b\.edu added you to CS 70 \(Fall 2026\) on AutoRemind as a TA/);
  assert.deepEqual(await sent('POST', tia('ta')), [undefined, []]);
  assert.deepEqual(await sent('POST', tia('co_instructor')), [1, ['tia@b.edu']], 'made an instructor');
  assert.match(emails[0].text, /as an Instructor/);
  assert.deepEqual(await sent('POST', tia('ta')), [undefined, []]);
  assert.deepEqual(await sent('DELETE', { kind: 'staff', email: 'tia@b.edu' }), [undefined, []]);
  assert.deepEqual(await sent('POST', { kind: 'student', people: [{ email: 'dee@b.edu' }] }), [undefined, []]);
  assert.deepEqual(await sent('POST', { kind: 'staff', role: 'co_instructor', people: [{ email: 'no@b.edu' }] }), [undefined, []], 'not approved');
});
