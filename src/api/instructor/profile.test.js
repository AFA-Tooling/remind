import test from 'node:test';
import assert from 'node:assert/strict';

import handler from './profile.js';

// Approved instructors for these tests (see account/instructorAccess.js).
process.env.INSTRUCTOR_EMAILS = 'instructor1@berkeley.edu';

function makeRes() {
  const res = { statusCode: null, body: null };
  res.status = code => { res.statusCode = code; return res; };
  res.json = body => { res.body = body; return res; };
  return res;
}

function makeDb(role = 'instructor') {
  const profiles = new Map([['uid-1', { role }]]);
  return {
    collection(name) {
      assert.equal(name, 'user_profiles');
      return {
        doc(id) {
          return {
            async get() {
              const profile = profiles.get(id);
              return { exists: !!profile, data: () => profile };
            },
            async set(value, options = {}) {
              profiles.set(id, options.merge ? { ...profiles.get(id), ...value } : value);
            },
          };
        },
      };
    },
    _profiles: profiles,
  };
}

const authorized = async () => ({ authorized: true, uid: 'uid-1', email: 'instructor1@berkeley.edu', email_verified: true });

test('instructor profile returns and saves preferred name', async () => {
  const db = makeDb();
  const saveRes = makeRes();
  await handler(
    { method: 'PUT', body: { preferred_first_name: '  Alex  ' } },
    saveRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(saveRes.statusCode, 200);
  assert.equal(saveRes.body.preferred_first_name, 'Alex');

  const getRes = makeRes();
  await handler(
    { method: 'GET' },
    getRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.body.preferred_first_name, 'Alex');
});

test('instructor profile rejects non-instructors and oversized names', async () => {
  const studentRes = makeRes();
  await handler(
    { method: 'PUT', body: { preferred_first_name: 'Alex' } },
    studentRes,
    { verifyUserAuth: authorized, getDb: () => makeDb('student') },
  );
  assert.equal(studentRes.statusCode, 403);

  const longNameRes = makeRes();
  await handler(
    { method: 'PUT', body: { preferred_first_name: 'a'.repeat(51) } },
    longNameRes,
    { verifyUserAuth: authorized, getDb: makeDb },
  );
  assert.equal(longNameRes.statusCode, 400);
});

test('an instructor role that is not on INSTRUCTOR_EMAILS is refused on every request', async () => {
  const db = makeDb('instructor');
  const notListed = async () => ({ authorized: true, uid: 'uid-1', email: 'someone@berkeley.edu', email_verified: true });
  const unverified = async () => ({ authorized: true, uid: 'uid-1', email: 'instructor1@berkeley.edu', email_verified: false });
  for (const verifyUserAuth of [notListed, unverified]) {
    const getRes = makeRes();
    await handler({ method: 'GET' }, getRes, { verifyUserAuth, getDb: () => db });
    assert.equal(getRes.statusCode, 403);
    const putRes = makeRes();
    await handler({ method: 'PUT', body: { preferred_first_name: 'X' } }, putRes, { verifyUserAuth, getDb: () => db });
    assert.equal(putRes.statusCode, 403);
  }
  assert.equal(db._profiles.get('uid-1').preferred_first_name, undefined);
});
