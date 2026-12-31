import test from 'node:test';
import assert from 'node:assert/strict';

import { runInstructorsAction } from './instructors.js';
import { isAdminToken } from './auth.js';
import accountRole from '../account/role.js';
import { memoryDb, makeRes } from '../testing/memoryDb.js';

process.env.INSTRUCTOR_EMAILS = 'old@example.edu';
process.env.ADMIN_EMAILS = 'Admin@example.edu';

let emailed = [];
const sendEmails = async messages => { emailed = messages.map(({ to }) => to); return { emailed: messages.length }; };
async function admin(db, method, action, body) {
  const res = makeRes();
  await runInstructorsAction({ method, query: action ? { action } : {}, body, adminUser: { email: 'admin@example.edu' } }, res, db, sendEmails);
  return res;
}
const signedIn = (email, extra = {}) => async () =>
  ({ authorized: true, uid: `uid-${email}`, email, email_verified: true, name: 'Pat Lee', ...extra });
async function role(db, method, email, body, extra) {
  const res = makeRes();
  await accountRole({ method, body }, res, { verifyUserAuth: signedIn(email, extra), getDb: () => db });
  return res;
}

test('someone added to the list can be an instructor at once, and not after being removed', async () => {
  const db = memoryDb();
  assert.equal((await role(db, 'PUT', 'new@example.edu', { role: 'instructor' })).statusCode, 403);

  const added = await admin(db, 'POST', 'add', { people: [{ email: ' New@Example.edu ', name: 'New  Prof' }, { email: 'nope' }] });
  assert.equal(added.statusCode, 200);
  assert.deepEqual([added.body.added, added.body.invalid], [1, 1]);
  assert.equal((await role(db, 'PUT', 'new@example.edu', { role: 'instructor' })).statusCode, 200);
  assert.equal((await role(db, 'GET', 'new@example.edu')).body.role, 'instructor');
  assert.equal(
    (await role(db, 'PUT', 'new@example.edu', { role: 'instructor' }, { email_verified: false })).statusCode, 403,
    'an unverified account can’t claim a listed address',
  );

  await admin(db, 'DELETE', null, { email: 'new@example.edu' });
  assert.equal((await role(db, 'GET', 'new@example.edu')).body.can_be_instructor, false);
});

test('a thousand people can be added at once; those already listed keep their details', async () => {
  const db = memoryDb({ 'instructor_allowlist/p1@example.edu': { email: 'p1@example.edu', name: 'First', added_at: '2026-01-01', added_by: 'x@example.edu' } });
  const people = Array.from({ length: 1000 }, (_, n) => ({ email: `p${n}@example.edu`, name: '' }));
  const res = await admin(db, 'POST', 'add', { people });
  assert.deepEqual([res.body.added, res.body.already], [999, 1]);
  assert.equal(res.body.instructors.length, 1001, 'and the one in the server’s settings');
  assert.deepEqual(
    db._docs.get('instructor_allowlist/p1@example.edu'),
    { email: 'p1@example.edu', name: 'First', added_at: '2026-01-01', added_by: 'x@example.edu' },
  );
});

test('people in the server’s settings are listed and marked', async () => {
  const res = await admin(memoryDb(), 'GET');
  assert.deepEqual(res.body.instructors.map(p => [p.email, p.in_server_settings]), [['old@example.edu', true]]);
});

test('a request waits for an admin, who can approve or decline it', async () => {
  const db = memoryDb();
  const refused = await role(db, 'PUT', 'ask@example.edu', { role: 'instructor' });
  assert.deepEqual([refused.body.code, refused.body.requested], ['INSTRUCTOR_NOT_APPROVED', false]);
  assert.equal((await role(db, 'POST', 'ask@example.edu', { note: 'CS 70' })).body.requested, true);
  assert.equal((await role(db, 'PUT', 'ask@example.edu', { role: 'instructor' })).body.requested, true, 'asking is not being approved');

  const { requests } = (await admin(db, 'GET')).body;
  assert.deepEqual(requests.map(r => [r.email, r.name, r.note]), [['ask@example.edu', 'Pat Lee', 'CS 70']]);
  const approved = await admin(db, 'POST', 'add', { people: requests });
  assert.deepEqual(approved.body.requests, []);
  assert.equal((await role(db, 'PUT', 'ask@example.edu', { role: 'instructor' })).statusCode, 200);

  await role(db, 'POST', 'other@example.edu', {});
  assert.deepEqual((await admin(db, 'POST', 'decline', { email: 'other@example.edu' })).body.requests, []);
  assert.equal((await role(db, 'PUT', 'other@example.edu', { role: 'instructor' })).statusCode, 403);
});

test('an account with an unverified email can’t ask for access', async () => {
  const db = memoryDb();
  assert.equal((await role(db, 'POST', 'ask@example.edu', {}, { email_verified: false })).statusCode, 403);
  assert.equal(db._docs.size, 0);
});

test('an admin needs a verified email', () => {
  assert.equal(isAdminToken({ email: 'admin@example.edu', email_verified: true }), true);
  assert.equal(isAdminToken({ email: 'admin@example.edu', email_verified: false }), false);
  assert.equal(isAdminToken({ email: 'admin@example.edu' }), false);
  assert.equal(isAdminToken({ email: 'someone@example.edu', email_verified: true }), false);
});

test('every TA is listed once, with the courses they are on', async () => {
  const db = memoryDb({
    'user_profiles/uid-tia': { email: 'tia@example.edu', name: 'Tia Ta', role: 'instructor' },
    'instructor_courses/p__c1': { course_name: 'CS 70', term: 'Fall 2026' },
    'instructor_courses/p__c2': { course_name: 'CS 61A', term: '' },
    'instructor_course_staff/p__c1__tia@example.edu': { email: 'tia@example.edu', role: 'ta', course_doc: 'p__c1', added_by: 'p@example.edu' },
    'instructor_course_staff/p__c2__tia@example.edu': { email: 'tia@example.edu', role: 'ta', course_doc: 'p__c2', added_by: 'q@example.edu' },
    'instructor_course_staff/p__c1__co@example.edu': { email: 'co@example.edu', role: 'co_instructor', course_doc: 'p__c1' },
    'instructor_course_staff/p__gone__uma@example.edu': { email: 'uma@example.edu', role: 'ta', course_doc: 'p__gone' },
  });
  assert.deepEqual((await admin(db, 'GET')).body.tas, [{
    email: 'tia@example.edu', name: 'Tia Ta', has_account: true,
    courses: [{ name: 'CS 61A', term: '', added_by: 'q@example.edu' }, { name: 'CS 70', term: 'Fall 2026', added_by: 'p@example.edu' }],
  }]);
});

test('only people new to the list are emailed', async () => {
  const db = memoryDb({ 'instructor_allowlist/p1@example.edu': { email: 'p1@example.edu' } });
  const people = ['p1', 'old', 'new'].map(who => ({ email: `${who}@example.edu` }));
  const res = await admin(db, 'POST', 'add', { people });
  assert.equal(res.body.emailed, 1);
  assert.deepEqual(emailed, ['new@example.edu'], 'not those listed, here or in the server’s settings');
});
