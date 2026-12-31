import test from 'node:test';
import assert from 'node:assert/strict';

import handler, { resolveAccountRole } from './role.js';

function makeRes() {
  const res = { statusCode: null, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (data) => { res.body = data; return res; };
  return res;
}

function makeDb(existing = null, { students = [] } = {}) {
  const docs = new Map(students.map(email => [`students/${email}`, { email }]));
  if (existing !== null) docs.set('user_profiles/firebase-uid', existing);
  let documentId;
  const db = {
    collection(name) {
      assert.ok(['user_profiles', 'students', 'instructor_allowlist', 'instructor_requests', 'instructor_course_staff'].includes(name), name);
      return {
        where: (field, op, value) => ({
          get: async () => ({
            docs: [...docs].filter(([key, data]) => key.startsWith(`${name}/`) && data[field] === value)
              .map(([key, data]) => ({ id: key.slice(name.length + 1), data: () => data })),
          }),
        }),
        doc(id) {
          if (name === 'user_profiles') documentId = id;
          const key = `${name}/${id}`;
          return {
            async get() {
              return { exists: docs.has(key), data: () => docs.get(key) };
            },
            async set(value, options = {}) {
              docs.set(key, options.merge ? { ...docs.get(key), ...value } : value);
            },
            async create(value) {
              if (docs.has(key)) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 });
              docs.set(key, value);
            },
          };
        },
      };
    },
  };
  return {
    db,
    docs,
    get profile() { return docs.get('user_profiles/firebase-uid') ?? null; },
    get documentId() { return documentId; },
  };
}

const authorized = async () => ({
  authorized: true,
  uid: 'firebase-uid',
  email: 'user@example.edu',
});
// On the INSTRUCTOR_EMAILS allowlist, with a verified email.
process.env.INSTRUCTOR_EMAILS = 'prof@example.edu, Other.Prof@example.edu';
const approved = async () => ({
  authorized: true,
  uid: 'firebase-uid',
  email: 'prof@example.edu',
  email_verified: true,
});

test('GET returns null for a user without a saved role', async () => {
  const store = makeDb();
  const res = makeRes();
  await handler({ method: 'GET' }, res, { verifyUserAuth: authorized, getDb: () => store.db });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.role, null);
  assert.equal(store.documentId, 'firebase-uid');
});

test('PUT stores a validated role under the authenticated user ID', async () => {
  const store = makeDb();
  const res = makeRes();
  await handler(
    { method: 'PUT', body: { role: 'instructor' } },
    res,
    { verifyUserAuth: approved, getDb: () => store.db },
  );
  assert.equal(res.statusCode, 200);
  assert.equal(store.documentId, 'firebase-uid');
  assert.equal(store.profile.role, 'instructor');
  assert.equal(store.profile.email, 'prof@example.edu');
  assert.ok(store.profile.created_at);
  assert.ok(store.profile.updated_at);
});

test('PUT rejects unsupported roles without writing', async () => {
  const store = makeDb();
  const res = makeRes();
  await handler(
    { method: 'PUT', body: { role: 'admin' } },
    res,
    { verifyUserAuth: authorized, getDb: () => store.db },
  );
  assert.equal(res.statusCode, 400);
  assert.equal(store.profile, null);
});

test('PUT rejects malformed JSON', async () => {
  const store = makeDb();
  const res = makeRes();
  await handler(
    { method: 'PUT', body: '{' },
    res,
    { verifyUserAuth: authorized, getDb: () => store.db },
  );
  assert.equal(res.statusCode, 400);
  assert.equal(store.profile, null);
});

test('handler rejects unauthenticated requests', async () => {
  const res = makeRes();
  await handler(
    { method: 'GET' },
    res,
    { verifyUserAuth: async () => ({ authorized: false, error: 'Missing token' }) },
  );
  assert.equal(res.statusCode, 401);
});

test('handler rejects unsupported methods', async () => {
  const res = makeRes();
  await handler({ method: 'DELETE' }, res, { verifyUserAuth: authorized });
  assert.equal(res.statusCode, 405);
});

test('GET treats a user with a students record and no profile as a student, and saves it', async () => {
  const store = makeDb(null, { students: ['user@example.edu'] });
  const res = makeRes();
  await handler({ method: 'GET' }, res, { verifyUserAuth: authorized, getDb: () => store.db });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.role, 'student');
  assert.equal(store.profile.role, 'student');
  assert.equal(store.profile.email, 'user@example.edu');
  assert.ok(store.profile.created_at);
});

test('a students record under the lowercased email counts too', async () => {
  const store = makeDb(null, { students: ['user@example.edu'] });
  const role = await resolveAccountRole(store.db, 'firebase-uid', 'User@Example.edu');
  assert.equal(role, 'student');
});

test('a saved role wins over a students record', async () => {
  const store = makeDb({ role: 'instructor', email: 'prof@example.edu' }, { students: ['prof@example.edu'] });
  const res = makeRes();
  await handler({ method: 'GET' }, res, { verifyUserAuth: approved, getDb: () => store.db });
  assert.equal(res.body.role, 'instructor');
  assert.equal(res.body.can_be_instructor, true);
  assert.equal(store.profile.role, 'instructor');
});

test('a profile without a role gets the student role and keeps its other fields', async () => {
  const store = makeDb({ email: 'user@example.edu', created_at: '2026-01-01T00:00:00.000Z' }, { students: ['user@example.edu'] });
  const role = await resolveAccountRole(store.db, 'firebase-uid', 'user@example.edu');
  assert.equal(role, 'student');
  assert.equal(store.profile.role, 'student');
  assert.equal(store.profile.created_at, '2026-01-01T00:00:00.000Z');
});

test('a new user with no students record still has no role, and nothing is written', async () => {
  const store = makeDb();
  const role = await resolveAccountRole(store.db, 'firebase-uid', 'user@example.edu');
  assert.equal(role, null);
  assert.equal(store.profile, null);
});

test('a role picked at the same moment is not overwritten', async () => {
  // An approved instructor, so the role they pick counts.
  const store = makeDb(null, { students: ['user@example.edu'] });
  // The user picks "instructor" between the profile read and the write.
  const realCollection = store.db.collection.bind(store.db);
  store.db.collection = name => {
    const col = realCollection(name);
    if (name !== 'user_profiles') return col;
    return {
      doc(id) {
        const ref = col.doc(id);
        return {
          ...ref,
          async create(value) {
            store.docs.set('user_profiles/firebase-uid', { role: 'instructor' });
            return ref.create(value);
          },
        };
      },
    };
  };
  const role = await resolveAccountRole(store.db, 'firebase-uid', 'user@example.edu', { instructorApproved: true });
  assert.equal(role, 'instructor');
  assert.equal(store.profile.role, 'instructor');
});

test('PUT refuses the instructor role for a user not on INSTRUCTOR_EMAILS, without writing', async () => {
  const store = makeDb();
  const res = makeRes();
  await handler(
    { method: 'PUT', body: { role: 'instructor' } },
    res,
    { verifyUserAuth: async () => ({ authorized: true, uid: 'firebase-uid', email: 'user@example.edu', email_verified: true }), getDb: () => store.db },
  );
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'INSTRUCTOR_NOT_APPROVED');
  assert.equal(store.profile, null);
});

test('PUT refuses the instructor role for a listed email that is not verified', async () => {
  const store = makeDb();
  const res = makeRes();
  await handler(
    { method: 'PUT', body: { role: 'instructor' } },
    res,
    { verifyUserAuth: async () => ({ authorized: true, uid: 'firebase-uid', email: 'prof@example.edu', email_verified: false }), getDb: () => store.db },
  );
  assert.equal(res.statusCode, 403);
  assert.equal(store.profile, null);
});

test('the allowlist ignores case and spaces', async () => {
  const store = makeDb();
  const res = makeRes();
  await handler(
    { method: 'PUT', body: { role: 'instructor' } },
    res,
    { verifyUserAuth: async () => ({ authorized: true, uid: 'firebase-uid', email: 'other.prof@example.edu', email_verified: true }), getDb: () => store.db },
  );
  assert.equal(res.statusCode, 200);
});

test('PUT still lets anyone pick the student role', async () => {
  const store = makeDb();
  const res = makeRes();
  await handler({ method: 'PUT', body: { role: 'student' } }, res, { verifyUserAuth: authorized, getDb: () => store.db });
  assert.equal(res.statusCode, 200);
  assert.equal(store.profile.role, 'student');
});

test('GET ignores a saved instructor role that is not approved, and keeps it saved', async () => {
  // With a students record they are a student; without one they pick again.
  const withStudent = makeDb({ role: 'instructor' }, { students: ['user@example.edu'] });
  const res = makeRes();
  await handler({ method: 'GET' }, res, { verifyUserAuth: authorized, getDb: () => withStudent.db });
  assert.equal(res.body.role, 'student');
  assert.equal(res.body.can_be_instructor, false);
  assert.equal(withStudent.profile.role, 'instructor');

  const withoutStudent = makeDb({ role: 'instructor' });
  const res2 = makeRes();
  await handler({ method: 'GET' }, res2, { verifyUserAuth: authorized, getDb: () => withoutStudent.db });
  assert.equal(res2.body.role, null);
  assert.equal(withoutStudent.profile.role, 'instructor');
});

test('GET tells the page whether the instructor role can be offered', async () => {
  const res = makeRes();
  await handler({ method: 'GET' }, res, { verifyUserAuth: approved, getDb: () => makeDb().db });
  assert.equal(res.body.can_be_instructor, true);
  const res2 = makeRes();
  await handler({ method: 'GET' }, res2, { verifyUserAuth: authorized, getDb: () => makeDb().db });
  assert.equal(res2.body.can_be_instructor, false);
});
