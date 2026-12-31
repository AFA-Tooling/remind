import test from 'node:test';
import assert from 'node:assert/strict';

import realHandler from './courses.js';
import { termCode } from './studentRecords.js';

// Approved instructors for these tests (see account/instructorAccess.js).
process.env.INSTRUCTOR_EMAILS = 'instructor1@berkeley.edu,instructor2@berkeley.edu';

// Tests never reach Gradescope: the roster import is stubbed unless a test passes its own.
const noRoster = async courseId => ({ course_id: courseId, students: [] });
const handler = (req, res, deps = {}) => realHandler(req, res, { importRoster: noRoster, ...deps });

function makeRes() {
  const res = { statusCode: null, body: null };
  res.status = code => { res.statusCode = code; return res; };
  res.json = body => { res.body = body; return res; };
  return res;
}

// Firestore's == and array-contains.
function matches(data, field, op, value) {
  return op === 'array-contains'
    ? Array.isArray(data[field]) && data[field].includes(value)
    : data[field] === value;
}

function makeDb(role = 'instructor') {
  const docs = new Map();
  const profiles = new Map([['uid-1', { role }]]);
  const db = {
    collection(name) {
      return {
        doc(id) {
          const key = `${name}/${id}`;
          return {
            id,
            key,
            ref: { id, key },
            async get() {
              const value = name === 'user_profiles' ? profiles.get(id) : docs.get(key);
              return { exists: !!value, data: () => value };
            },
            async set(value, options = {}) {
              docs.set(key, options.merge ? { ...docs.get(key), ...value } : value);
            },
            async delete() {
              docs.delete(key);
            },
            async create(value) {
              if (docs.has(key)) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 });
              docs.set(key, value);
            },
          };
        },
        where(field, op, value) {
          let selected = [...docs.entries()]
            .filter(([key]) => key.startsWith(`${name}/`))
            .map(([key, data]) => ({
              id: key.slice(name.length + 1),
              data,
              ref: {
                id: key.slice(name.length + 1),
                key,
                async set(value, options = {}) {
                  docs.set(key, options.merge ? { ...docs.get(key), ...value } : value);
                },
              },
            }));
          selected = selected.filter(doc => matches(doc.data, field, op, value));
          return {
            where(nextField, nextOp, nextValue) {
              selected = selected.filter(doc => matches(doc.data, nextField, nextOp, nextValue));
              return this;
            },
            limit(count) {
              selected = selected.slice(0, count);
              return this;
            },
            async get() {
              return { empty: !selected.length, docs: selected.map(doc => ({ ...doc, data: () => doc.data })) };
            },
          };
        },
      };
    },
    batch() {
      const operations = [];
      return {
        set(ref, value, options = {}) {
          operations.push(() => docs.set(ref.key, options.merge ? { ...docs.get(ref.key), ...value } : value));
        },
        delete(ref) { operations.push(() => docs.delete(ref.key)); },
        async commit() { operations.forEach(operation => operation()); },
      };
    },
    _docs: docs,
    _profiles: profiles,
  };
  return db;
}

const authorized = async () => ({ authorized: true, uid: 'uid-1', email: 'instructor1@berkeley.edu', email_verified: true });

// Instructor-facing errors must not mention the AI provider, server settings, or logs.
function assertNoInternals(message) {
  assert.doesNotMatch(
    message,
    /groq|GROQ_|\.env|server log|api key|credential|password|configured on this server|token|rate limit/i,
  );
}

// Stand-in for creating a course with a website URL whose page lists no assignments.
const emptyWebsiteImport = async url => ({
  course_url: url,
  pages_crawled: 1,
  pages_skipped: 0,
  candidates_reviewed: 0,
  assignments: [],
});

test('creating a course syncs its website when one is provided', async () => {
  const db = makeDb();
  const calls = [];
  const res = makeRes();
  await handler(
    {
      method: 'POST',
      body: {
        course_name: 'CS 61A',
        term: 'Fall 2026',
        gradescope_url: '12345',
        course_website_url: 'https://cs.example.edu/fa26/',
      },
    },
    res,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: async id => {
        calls.push(`gradescope:${id}`);
        return {
          course_id: id,
          course_url: `https://www.gradescope.com/courses/${id}`,
          assignments: [{ id: '67890', title: 'Homework 1', due: '2026-10-01' }],
        };
      },
      importCourseWebsite: async (url, term) => {
        calls.push(`website:${url}:${term}`);
        return {
          course_url: url,
          pages_crawled: 1,
          pages_skipped: 0,
          candidates_reviewed: 1,
          assignments: [{
            id: '0123456789abcdef0123456789abcdef',
            title: 'Lab 1',
            due: '2026-09-02',
            html_url: url,
            source: 'website',
            resources: [],
          }],
        };
      },
    },
  );

  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls.sort(), ['gradescope:12345', 'website:https://cs.example.edu/fa26/:Fall 2026']);
  assert.deepEqual(
    res.body.course.pending_assignments.map(assignment => [assignment.assignment_name, assignment.source]).sort(),
    [['Homework 1', 'gradescope'], ['Lab 1', 'website']],
  );
  assert.ok(res.body.course.course_website_synced_at);
});

test('Gradescope and website items for the same deadline are reviewed as one item', async () => {
  const db = makeDb();
  const websiteItem = (id, title, due) => ({
    id, title, due, html_url: 'https://cs.example.edu/fa26/', source: 'website', resources: [],
  });
  const createRes = makeRes();
  await handler(
    {
      method: 'POST',
      body: {
        course_name: 'CS 61C',
        term: 'Fall 2026',
        gradescope_url: '12345',
        course_website_url: 'https://cs.example.edu/fa26/',
      },
    },
    createRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: async id => ({
        course_id: id,
        course_url: `https://www.gradescope.com/courses/${id}`,
        assignments: [
          { id: '201', title: 'Project 4 in Rust', due: '2026-12-07' },
          { id: '202', title: 'Project 4 in Python', due: '2026-12-07' },
          { id: '301', title: 'Discussion 3', due: '2026-09-18' },
        ],
      }),
      importCourseWebsite: async url => ({
        course_url: url,
        pages_crawled: 1,
        pages_skipped: 0,
        candidates_reviewed: 2,
        assignments: [
          websiteItem('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'Project 4', '2026-12-07'),
          websiteItem('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'Lab 8', null),
        ],
      }),
    },
  );
  assert.equal(createRes.statusCode, 200);
  const pending = createRes.body.course.pending_assignments;
  assert.deepEqual(
    pending.map(item => [item.assignment_name, item.source]),
    [['Project 4', 'gradescope'], ['Discussion 3', 'gradescope'], ['Lab 8', 'website']],
  );
  assert.deepEqual(pending[0].combined_titles, ['Project 4 in Rust', 'Project 4 in Python']);
  assert.deepEqual(pending[0].source_ids, ['201', '202', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']);

  // An item without a due date ("Lab 8") cannot be published.
  const courseId = createRes.body.course.course_id;
  const undatedRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { action: 'finalize', course_id: courseId, approved_assignment_ids: pending.map(item => item.assignment_id) },
    },
    undatedRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(undatedRes.statusCode, 400);
  assert.match(undatedRes.body.error, /Add a due date to “Lab 8”/);

  // Publishing keeps the record of what the combined item stands for.
  const finalizeRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: {
        action: 'finalize',
        course_id: courseId,
        approved_assignment_ids: pending.filter(item => item.due).map(item => item.assignment_id),
      },
    },
    finalizeRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(finalizeRes.statusCode, 200);
  const saved = db._docs.get(`instructor_course_assignments/uid-1__${courseId}__201`);
  assert.deepEqual(saved.source_ids, ['201', '202', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']);

  // A later website-only sync does not propose deadlines Gradescope already covers.
  const syncRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'sync_course_website', course_id: courseId } },
    syncRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourseWebsite: async url => ({
        course_url: url,
        pages_crawled: 1,
        pages_skipped: 0,
        candidates_reviewed: 3,
        assignments: [
          websiteItem('cccccccccccccccccccccccccccccccc', 'Project 4', '2026-12-07'),
          websiteItem('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'Lab 8', null),
          websiteItem('dddddddddddddddddddddddddddddddd', 'Homework 9', '2026-11-17'),
        ],
      }),
    },
  );
  assert.equal(syncRes.statusCode, 200);
  // Project 4 is covered by Gradescope; Lab 8 was left out (no due date), so it is offered again.
  assert.deepEqual(syncRes.body.course.new_assignments.map(item => item.assignment_name), ['Lab 8', 'Homework 9']);
});

test('assignments cannot be added or edited without a due date', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler({ method: 'POST', body: { course_name: 'CS 10' } }, createRes,
    { verifyUserAuth: authorized, getDb: () => db });
  const res = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'add_assignment', course_id: createRes.body.course.course_id, assignment_name: 'Lab 1' } },
    res,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /due date are required/);
});

test('the website’s own term decides which dates are in range, not a mistyped course term', async () => {
  const db = makeDb();
  const res = makeRes();
  await handler(
    {
      method: 'POST',
      body: { course_name: 'CS 61A', term: 'Spring 2029', course_website_url: 'https://cs61a.org/fa26/' },
    },
    res,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourseWebsite: async url => ({
        course_url: url,
        pages_crawled: 1,
        pages_skipped: 0,
        candidates_reviewed: 1,
        website_term: 'Fall 2026',
        assignments: [{
          id: '0123456789abcdef0123456789abcdef',
          title: 'Homework 3',
          due: '2026-09-24',
          html_url: url,
          source: 'website',
          resources: [],
        }],
      }),
    },
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.course.course_website_term, 'Fall 2026');
  assert.deepEqual(res.body.course.pending_assignments[0].review_reasons, []);
});

test('creating a course without a website does not run the website importer', async () => {
  const db = makeDb();
  const res = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10' } },
    res,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourseWebsite: async () => {
        throw new Error('The website importer should not run without a website URL.');
      },
    },
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.course.course_website_synced_at, undefined);
});

test('a course is not created when its website sync fails', async () => {
  const db = makeDb();
  const res = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 61C', course_website_url: 'https://cs.example.edu/missing/' } },
    res,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourseWebsite: async () => {
        throw new Error('WEBSITE_FETCH_ERROR: The starting course website URL returned HTTP 404.');
      },
    },
  );
  assert.equal(res.statusCode, 502);
  assert.match(res.body.error, /HTTP 404/);

  const listRes = makeRes();
  await handler({ method: 'GET' }, listRes, { verifyUserAuth: authorized, getDb: () => db });
  assert.equal(listRes.body.courses.length, 0);
});

test('course import is limited to instructor accounts', async () => {
  const db = makeDb('student');
  let importCalled = false;
  const res = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10', gradescope_url: 'https://www.gradescope.com/courses/12345' } },
    res,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: async () => { importCalled = true; },
    },
  );
  assert.equal(res.statusCode, 403);
  assert.equal(importCalled, false);
});

test('course import validates the ID and stages assignments for instructor review', async () => {
  const db = makeDb();
  let importedId;
  const res = makeRes();
  await handler(
    {
      method: 'POST',
      body: {
        course_name: 'CS 10',
        term: 'Fall 2026',
        description: 'This legacy field is ignored.',
        gradescope_url: '12345',
        course_website_url: 'https://cs.example.edu/course',
      },
    },
    res,
    {
      verifyUserAuth: authorized,
      getDb: () => db, importCourseWebsite: emptyWebsiteImport,
      importCourse: async id => {
        importedId = id;
        return {
          course_id: id,
          course_name: 'CS 10',
          course_url: 'https://www.gradescope.com/courses/12345',
          assignments: [{ id: '67890', title: 'Homework 1', due: '2026-10-30T23:59:00Z' }],
        };
      },
    },
  );
  assert.equal(res.statusCode, 200);
  assert.equal(importedId, '12345');
  assert.equal(res.body.course.status, 'pending_review');
  assert.equal(res.body.course.pending_assignment_count, 1);
  assert.equal(res.body.course.course_name, 'CS 10');
  assert.equal(res.body.course.term, 'Fall 2026');
  assert.equal('description' in res.body.course, false);
  const courseId = res.body.course.course_id;
  assert.notEqual(courseId, '12345');
  assert.equal('description' in db._docs.get(`instructor_courses/uid-1__${courseId}`), false);
  assert.equal(res.body.course.course_website_url, 'https://cs.example.edu/course');
  assert.equal(res.body.course.pending_assignments[0].assignment_name, 'Homework 1');
  assert.ok(db._docs.has(`instructor_courses/uid-1__${courseId}`));
  assert.ok(db._docs.has(`instructor_course_assignment_reviews/uid-1__${courseId}__67890`));
  assert.equal(db._docs.has(`instructor_course_assignments/uid-1__${courseId}__67890`), false);
});

test('course descriptions are ignored when creating a course', async () => {
  const res = makeRes();
  await handler(
    {
      method: 'POST',
      body: {
        course_name: 'CS 10',
        description: 'Legacy description',
      },
    },
    res,
    { verifyUserAuth: authorized, getDb: () => makeDb() },
  );
  assert.equal(res.statusCode, 200);
  assert.equal('description' in res.body.course, false);
});

test('instructor can create a course without platform IDs and add assignments during review', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'Independent Course' } },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(createRes.statusCode, 200);
  assert.equal(createRes.body.course.status, 'pending_review');
  assert.deepEqual(createRes.body.course.pending_assignments, []);
  const courseId = createRes.body.course.course_id;

  const addRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { action: 'add_assignment', course_id: courseId, assignment_name: 'Project 1', due: '2026-11-15' },
    },
    addRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(addRes.statusCode, 200);

  const discardRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { action: 'add_assignment', due: '2026-10-01', course_id: courseId, assignment_name: 'Discarded draft' },
    },
    discardRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  const removeDraftRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: {
        action: 'remove_assignment',
        course_id: courseId,
        assignment_id: discardRes.body.assignment.assignment_id,
      },
    },
    removeDraftRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(removeDraftRes.statusCode, 200);

  const updateReviewRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: {
        action: 'update_assignment',
        course_id: courseId,
        assignment_id: addRes.body.assignment.assignment_id,
        assignment_name: 'Project 1 revised',
        due: '2026-11-20',
        resources: [{ resource_name: 'Lecture notes', link: 'https://example.edu/notes' }],
      },
    },
    updateReviewRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(updateReviewRes.statusCode, 200);

  const listRes = makeRes();
  await handler(
    { method: 'GET' },
    listRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(listRes.body.courses[0].pending_assignments[0].assignment_name, 'Project 1 revised');
  assert.equal(listRes.body.courses[0].pending_assignments[0].due, '2026-11-20');
  assert.deepEqual(listRes.body.courses[0].pending_assignments[0].resources, [
    { resource_name: 'Lecture notes', resource_type: 'Link', link: 'https://example.edu/notes' },
  ]);
  assert.equal(listRes.body.courses[0].pending_assignments[0].source, 'instructor');

  const finalizeRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: {
        action: 'finalize',
        course_id: courseId,
        approved_assignment_ids: [addRes.body.assignment.assignment_id],
      },
    },
    finalizeRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(finalizeRes.statusCode, 200);
  assert.equal(finalizeRes.body.course.assignments[0].source, 'instructor');
  assert.deepEqual(finalizeRes.body.course.assignments[0].resources, [
    { resource_name: 'Lecture notes', resource_type: 'Link', link: 'https://example.edu/notes' },
  ]);
});

test('instructor can add and remove assignments after course review', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'Independent Course' } },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  const courseId = createRes.body.course.course_id;
  const finalizeRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'finalize', course_id: courseId, approved_assignment_ids: [] } },
    finalizeRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(finalizeRes.statusCode, 200);

  const addRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'add_assignment', due: '2026-10-01', course_id: courseId, assignment_name: 'Reading 1' } },
    addRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(addRes.statusCode, 200);

  const updateRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: {
        action: 'update_assignment',
        course_id: courseId,
        assignment_id: addRes.body.assignment.assignment_id,
        assignment_name: 'Reading 1 revised',
        due: '2026-12-01',
        resources: [{ resource_name: 'Review sheet', resource_type: 'Reading', link: 'https://example.edu/review' }],
      },
    },
    updateRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(updateRes.statusCode, 200);

  const updatedListRes = makeRes();
  await handler(
    { method: 'GET' },
    updatedListRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(updatedListRes.body.courses[0].assignments[0].assignment_name, 'Reading 1 revised');
  assert.equal(updatedListRes.body.courses[0].assignments[0].due, '2026-12-01');
  assert.deepEqual(updatedListRes.body.courses[0].assignments[0].resources, [
    { resource_name: 'Review sheet', resource_type: 'Reading', link: 'https://example.edu/review' },
  ]);

  const removeRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: {
        action: 'remove_assignment',
        course_id: courseId,
        assignment_id: addRes.body.assignment.assignment_id,
      },
    },
    removeRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(removeRes.statusCode, 200);

  const listRes = makeRes();
  await handler(
    { method: 'GET' },
    listRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.deepEqual(listRes.body.courses[0].assignments, []);
});

test('assignment edits are routed by assignment ID when the action field is omitted', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'Independent Course' } },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  const courseId = createRes.body.course.course_id;
  const addRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { action: 'add_assignment', due: '2026-10-01', course_id: courseId, assignment_name: 'Homework 1' },
    },
    addRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );

  const updateRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: {
        course_id: courseId,
        assignment_id: addRes.body.assignment.assignment_id,
        assignment_name: 'Homework 1 Revised',
        due: '2026-11-15',
        resources: [],
      },
    },
    updateRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(updateRes.statusCode, 200);

  const listRes = makeRes();
  await handler(
    { method: 'GET' },
    listRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(listRes.body.courses[0].pending_assignments[0].assignment_name, 'Homework 1 Revised');
});

test('each Gradescope course can be connected to only one course', async () => {
  const db = makeDb();
  db._profiles.set('uid-2', { role: 'instructor' });
  const otherInstructor = async () => ({ authorized: true, uid: 'uid-2', email: 'instructor2@berkeley.edu', email_verified: true });
  let gradescopeCalls = 0;
  const importCourse = async id => {
    gradescopeCalls += 1;
    return { course_id: id, assignments: [{ id: '67890', title: 'Homework 1', due: '2026-10-01' }] };
  };
  const create = async (verifyUserAuth, body) => {
    const res = makeRes();
    await handler({ method: 'POST', body }, res, { verifyUserAuth, getDb: () => db, importCourse });
    return res;
  };

  const first = await create(authorized, { course_name: 'CS 10 - Fall', gradescope_url: '12345' });
  assert.equal(first.statusCode, 200);
  assert.equal(gradescopeCalls, 1);

  // Neither the same instructor nor anyone else can reuse it; both see the same message,
  // which does not say whose course it is.
  const inUse = 'This Gradescope Course ID is already connected to a course in AutoRemind. If you think this is a mistake, please contact the AutoRemind team.';
  const again = await create(authorized, { course_name: 'CS 10 - Spring', gradescope_url: '12345' });
  assert.equal(again.statusCode, 409);
  assert.equal(again.body.error, inUse);
  const other = await create(otherInstructor, { course_name: 'My CS 10', gradescope_url: '12345' });
  assert.equal(other.statusCode, 409);
  assert.equal(other.body.error, inUse);

  // Blocked requests never contact Gradescope, and create nothing.
  assert.equal(gradescopeCalls, 1);
  const courseDocs = [...db._docs.keys()].filter(key => key.startsWith('instructor_courses/'));
  assert.equal(courseDocs.length, 1);

  // A different Gradescope course is fine.
  const otherCourse = await create(otherInstructor, { course_name: 'CS 61A', gradescope_url: '54321' });
  assert.equal(otherCourse.statusCode, 200);

  // Editing a course to use a Gradescope ID another course has is blocked too; nothing changes.
  const editRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { course_id: otherCourse.body.course.course_id, course_name: 'CS 61A', gradescope_url: '12345' },
    },
    editRes,
    { verifyUserAuth: otherInstructor, getDb: () => db, importCourse },
  );
  assert.equal(editRes.statusCode, 409);
  assert.equal(editRes.body.error, inUse);
  assert.equal(
    db._docs.get(`instructor_courses/uid-2__${otherCourse.body.course.course_id}`).gradescope_course_id,
    '54321',
  );

  // Re-saving a course with its own Gradescope ID is not a conflict.
  const resaveRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { course_id: first.body.course.course_id, course_name: 'CS 10', gradescope_url: '12345' },
    },
    resaveRes,
    { verifyUserAuth: authorized, getDb: () => db, importCourse },
  );
  assert.equal(resaveRes.statusCode, 200);

  // Archived courses keep their Gradescope course.
  const archiveRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'archive', course_id: first.body.course.course_id } },
    archiveRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(archiveRes.statusCode, 200);
  assert.equal((await create(otherInstructor, { course_name: 'CS 10', gradescope_url: '12345' })).statusCode, 409);

  // Deleting the course frees it.
  const deleteRes = makeRes();
  await handler(
    { method: 'DELETE', body: { course_id: first.body.course.course_id } },
    deleteRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(deleteRes.statusCode, 200);
  assert.equal((await create(otherInstructor, { course_name: 'CS 10', gradescope_url: '12345' })).statusCode, 200);
});

// An importer that holds every call until `count` calls have started, so that
// concurrent requests all pass the Gradescope ID query before any of them saves.
function gatedImporter(count) {
  let started = 0;
  let open;
  const gate = new Promise(resolve => { open = resolve; });
  return async id => {
    started += 1;
    if (started >= count) open();
    await gate;
    return { course_id: id, assignments: [{ id: '1', title: 'Homework 1', due: '2099-10-01' }] };
  };
}

const GRADESCOPE_IN_USE =
  'This Gradescope Course ID is already connected to a course in AutoRemind. If you think this is a mistake, please contact the AutoRemind team.';

test('two courses created at once cannot both take a Gradescope ID', async () => {
  const db = makeDb();
  db._profiles.set('uid-2', { role: 'instructor' });
  const otherInstructor = async () => ({ authorized: true, uid: 'uid-2', email: 'instructor2@berkeley.edu', email_verified: true });
  const importCourse = gatedImporter(2);
  const create = async (verifyUserAuth, body) => {
    const res = makeRes();
    await handler({ method: 'POST', body }, res, { verifyUserAuth, getDb: () => db, importCourse });
    return res;
  };

  const results = await Promise.all([
    create(authorized, { course_name: 'CS 70', gradescope_url: '777' }),
    create(otherInstructor, { course_name: 'My CS 70', gradescope_url: '777' }),
  ]);
  assert.deepEqual(results.map(res => res.statusCode).sort(), [200, 409]);
  assert.equal(results.find(res => res.statusCode === 409).body.error, GRADESCOPE_IN_USE);

  const withId = [...db._docs.entries()]
    .filter(([key, data]) => key.startsWith('instructor_courses/') && data.gradescope_course_id === '777');
  assert.equal(withId.length, 1);
  assert.equal(db._docs.get('gradescope_course_ids/777').instructor_course_doc, withId[0][0].split('/')[1]);
});

test('two courses edited at once cannot both switch to the same Gradescope ID', async () => {
  const db = makeDb();
  const plainImport = async id => ({ course_id: id, assignments: [{ id: '1', title: 'Homework 1', due: '2099-10-01' }] });
  const create = async body => {
    const res = makeRes();
    await handler({ method: 'POST', body }, res, { verifyUserAuth: authorized, getDb: () => db, importCourse: plainImport });
    return res.body.course.course_id;
  };
  const a = await create({ course_name: 'Course A', gradescope_url: '111' });
  const b = await create({ course_name: 'Course B', gradescope_url: '222' });

  const importCourse = gatedImporter(2);
  const edit = async (courseId, name) => {
    const res = makeRes();
    await handler(
      { method: 'PUT', body: { course_id: courseId, course_name: name, gradescope_url: '333' } },
      res,
      { verifyUserAuth: authorized, getDb: () => db, importCourse },
    );
    return res;
  };
  const results = await Promise.all([edit(a, 'Course A'), edit(b, 'Course B')]);
  assert.deepEqual(results.map(res => res.statusCode).sort(), [200, 409]);

  const ids = [a, b].map(id => db._docs.get(`instructor_courses/uid-1__${id}`).gradescope_course_id);
  assert.equal(ids.filter(id => id === '333').length, 1);
  // The course that lost keeps its old ID and its claim; the winner's old ID is freed.
  const loser = ids[0] === '333' ? '222' : '111';
  const winnerOld = loser === '222' ? '111' : '222';
  assert.ok(ids.includes(loser));
  assert.ok(db._docs.has(`gradescope_course_ids/${loser}`));
  assert.equal(db._docs.has(`gradescope_course_ids/${winnerOld}`), false);
});

test('a Gradescope ID is freed when its course switches to another one or is deleted', async () => {
  const db = makeDb();
  db._profiles.set('uid-2', { role: 'instructor' });
  const otherInstructor = async () => ({ authorized: true, uid: 'uid-2', email: 'instructor2@berkeley.edu', email_verified: true });
  const importCourse = async id => ({ course_id: id, assignments: [{ id: '1', title: 'Homework 1', due: '2099-10-01' }] });
  const deps = verifyUserAuth => ({ verifyUserAuth, getDb: () => db, importCourse });
  const create = async (verifyUserAuth, body) => {
    const res = makeRes();
    await handler({ method: 'POST', body }, res, deps(verifyUserAuth));
    return res;
  };

  const first = await create(authorized, { course_name: 'CS 70', gradescope_url: '500' });
  const courseId = first.body.course.course_id;
  assert.equal(db._docs.get('gradescope_course_ids/500').instructor_course_doc, `uid-1__${courseId}`);

  // Switching to another ID moves the claim; the old ID can then be used elsewhere.
  const switchRes = makeRes();
  await handler(
    { method: 'PUT', body: { course_id: courseId, course_name: 'CS 70', gradescope_url: '501' } },
    switchRes,
    deps(authorized),
  );
  assert.equal(switchRes.statusCode, 200);
  assert.equal(db._docs.has('gradescope_course_ids/500'), false);
  assert.equal(db._docs.get('gradescope_course_ids/501').instructor_course_doc, `uid-1__${courseId}`);
  assert.equal((await create(otherInstructor, { course_name: 'Other', gradescope_url: '500' })).statusCode, 200);
  assert.equal((await create(otherInstructor, { course_name: 'Other 2', gradescope_url: '501' })).statusCode, 409);

  // Deleting the course frees its ID.
  const deleteRes = makeRes();
  await handler({ method: 'DELETE', body: { course_id: courseId } }, deleteRes, deps(authorized));
  assert.equal(deleteRes.statusCode, 200);
  assert.equal(db._docs.has('gradescope_course_ids/501'), false);
  assert.equal((await create(otherInstructor, { course_name: 'Other 3', gradescope_url: '501' })).statusCode, 200);
});

test('a Gradescope ID claimed by a course that failed to save is released', async () => {
  const db = makeDb();
  const importCourse = gatedImporter(2);
  // Two courses with different Gradescope IDs race for one course code: the loser
  // has already claimed its Gradescope ID when it loses the code.
  const create = async gradescopeId => {
    const res = makeRes();
    await handler(
      { method: 'POST', body: { course_name: 'CS 70', gradescope_url: gradescopeId, course_code: 'RACE1' } },
      res,
      { verifyUserAuth: authorized, getDb: () => db, importCourse },
    );
    return res;
  };
  const [first, second] = await Promise.all([create('901'), create('902')]);
  assert.deepEqual([first.statusCode, second.statusCode].sort(), [200, 409]);
  const loserId = first.statusCode === 409 ? '901' : '902';
  const winnerId = loserId === '901' ? '902' : '901';
  assert.equal(db._docs.has(`gradescope_course_ids/${loserId}`), false);
  assert.ok(db._docs.has(`gradescope_course_ids/${winnerId}`));
});

test('course website URL must use HTTP or HTTPS', async () => {
  const res = makeRes();
  await handler(
    {
      method: 'POST',
      body: {
        course_name: 'CS 10',
        course_website_url: 'javascript:alert(1)',
      },
    },
    res,
    { verifyUserAuth: authorized, getDb: () => makeDb(), importCourseWebsite: emptyWebsiteImport },
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /valid course website URL/i);
});

test('instructor can edit course name without changing staged assignments', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    {
      method: 'POST',
      body: {
        course_name: 'CS 10',
        term: 'Fall 2026',
        gradescope_url: '12345',
        course_website_url: 'https://cs.example.edu/course',
      },
    },
    createRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db, importCourseWebsite: emptyWebsiteImport,
      importCourse: async id => ({
        course_id: id,
        course_name: 'CS 10',
        course_url: 'https://www.gradescope.com/courses/12345',
        assignments: [{ id: '67890', title: 'Homework 1', due: '2026-10-30T23:59:00Z' }],
      }),
    },
  );

  const courseId = createRes.body.course.course_id;
  let importCalled = false;
  const res = makeRes();
  await handler(
    {
      method: 'PUT',
      body: {
        course_id: courseId,
        course_name: 'Intro CS',
        term: 'Spring 2027',
        gradescope_url: '12345',
        bcourses_url: '7KN4P5',
        course_website_url: 'https://cs.example.edu/course',
      },
    },
    res,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: async () => {
        importCalled = true;
        throw new Error('Gradescope should not be imported when course sources are unchanged.');
      },
    },
  );
  assert.equal(importCalled, false);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.course.course_name, 'Intro CS');
  assert.equal(res.body.course.term, 'Spring 2027');
  assert.equal('description' in res.body.course, false);
  assert.equal(res.body.course.gradescope_course_id, '12345');
  assert.equal(res.body.course.course_website_url, 'https://cs.example.edu/course');
  assert.equal(res.body.course.status, 'pending_review');
  assert.ok(db._docs.has(`instructor_course_assignment_reviews/uid-1__${courseId}__67890`));

  const clearSourcesRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: {
        course_id: courseId,
        course_name: 'Intro CS',
        term: 'Spring 2027',
        gradescope_url: '',
        course_website_url: '',
      },
    },
    clearSourcesRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(clearSourcesRes.statusCode, 200);
  assert.equal(clearSourcesRes.body.course.gradescope_course_id, null);
  assert.equal(clearSourcesRes.body.course.gradescope_url, '');
  assert.equal(clearSourcesRes.body.course.course_website_url, '');
});

test('editing a course syncs only the source whose identifier changed', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    {
      method: 'POST',
      body: {
        course_name: 'CS 61A',
        term: 'Fall 2026',
        gradescope_url: '12345',
        course_website_url: 'https://cs.example.edu/fa26/',
      },
    },
    createRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db, importCourseWebsite: emptyWebsiteImport,
      importCourse: async id => ({ course_id: id, course_url: '', assignments: [] }),
    },
  );
  const courseId = createRes.body.course.course_id;
  const calls = [];
  const deps = {
    verifyUserAuth: authorized,
    getDb: () => db,
    importCourse: async id => {
      calls.push(`gradescope:${id}`);
      return { course_id: id, course_url: `https://www.gradescope.com/courses/${id}`, assignments: [] };
    },
    importCourseWebsite: async url => {
      calls.push(`website:${url}`);
      return {
        course_url: url,
        pages_crawled: 1,
        pages_skipped: 0,
        candidates_reviewed: 1,
        assignments: [{
          id: '0123456789abcdef0123456789abcdef',
          title: 'Homework 1',
          due: '2026-09-03',
          html_url: url,
          source: 'website',
          resources: [],
        }],
      };
    },
  };
  const edit = async changes => {
    const res = makeRes();
    await handler(
      {
        method: 'PUT',
        body: {
          course_id: courseId,
          course_name: 'CS 61A',
          term: 'Fall 2026',
          gradescope_url: '12345',
          course_website_url: 'https://cs.example.edu/fa26/',
          ...changes,
        },
      },
      res,
      deps,
    );
    return res;
  };

  // Only the name changes: nothing syncs.
  const renamed = await edit({ course_name: 'CS 61A: SICP' });
  assert.equal(renamed.statusCode, 200);
  assert.deepEqual(calls, []);

  // Only the website changes: only the website syncs.
  const newWebsite = await edit({ course_website_url: 'https://cs.example.edu/fa26/schedule' });
  assert.equal(newWebsite.statusCode, 200);
  assert.deepEqual(calls, ['website:https://cs.example.edu/fa26/schedule']);
  assert.equal(newWebsite.body.course.new_assignments.length, 1);
  assert.deepEqual(newWebsite.body.sync_summary, { website: { found: 1 } });
  assert.deepEqual(renamed.body.sync_summary, {});
  assert.ok(newWebsite.body.course.course_website_synced_at);

  // Saving the same values again does not sync.
  calls.length = 0;
  await edit({ course_website_url: 'https://cs.example.edu/fa26/schedule' });
  assert.deepEqual(calls, []);

  // Only the Gradescope ID changes: only Gradescope syncs.
  const newGradescope = await edit({
    gradescope_url: '67890',
    course_website_url: 'https://cs.example.edu/fa26/schedule',
  });
  assert.equal(newGradescope.statusCode, 200);
  assert.deepEqual(calls, ['gradescope:67890']);

  // Both change: both sync, and assignments from both are staged.
  calls.length = 0;
  const bothChanged = await edit({
    gradescope_url: '24680',
    course_website_url: 'https://cs.example.edu/fa26/assignments',
  });
  assert.equal(bothChanged.statusCode, 200);
  assert.deepEqual(calls.sort(), [
    'gradescope:24680',
    'website:https://cs.example.edu/fa26/assignments',
  ]);
  assert.equal(bothChanged.body.course.gradescope_course_id, '24680');
  assert.equal(bothChanged.body.course.course_website_url, 'https://cs.example.edu/fa26/assignments');
});

test('a failed automatic sync does not save the changed course source', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 61C', course_website_url: 'https://cs.example.edu/old/' } },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db, importCourseWebsite: emptyWebsiteImport },
  );
  const courseId = createRes.body.course.course_id;
  const res = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { course_id: courseId, course_name: 'CS 61C', course_website_url: 'https://cs.example.edu/new/' },
    },
    res,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourseWebsite: async () => {
        throw new Error('WEBSITE_FETCH_ERROR: The starting course website URL returned HTTP 404.');
      },
    },
  );
  assert.equal(res.statusCode, 502);
  assert.match(res.body.error, /HTTP 404/);

  const listRes = makeRes();
  await handler({ method: 'GET' }, listRes, { verifyUserAuth: authorized, getDb: () => db });
  assert.equal(listRes.body.courses[0].course_website_url, 'https://cs.example.edu/old/');
});

test('editing course sources syncs only new assignments into review', async () => {
  const db = makeDb();
  const importCourse = async id => ({
    course_id: id,
    course_url: `https://www.gradescope.com/courses/${id}`,
    assignments: [{ id: 'existing', title: 'Original Homework', due: '2026-10-01' }],
  });
  const createRes = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10', gradescope_url: '12345' } },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db, importCourse },
  );
  const courseId = createRes.body.course.course_id;
  const finalizeRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { action: 'finalize', course_id: courseId, approved_assignment_ids: ['existing'] },
    },
    finalizeRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );

  const editRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: {
        course_id: courseId,
        course_name: 'Intro CS',
        term: 'Spring 2027',
        gradescope_url: '54321',
        course_website_url: 'https://cs.example.edu',
      },
    },
    editRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: async id => ({
        course_id: id,
        course_url: `https://www.gradescope.com/courses/${id}`,
        assignments: [
          { id: 'existing', title: 'Renamed by Gradescope', due: '2026-10-01' },
          { id: 'new-assignment', title: 'New Homework', due: '2026-10-01' },
        ],
      }),
      // The website was added in this edit, so it is synced too.
      importCourseWebsite: async url => ({
        course_url: url,
        pages_crawled: 1,
        pages_skipped: 0,
        candidates_reviewed: 0,
        assignments: [],
      }),
    },
  );
  assert.equal(editRes.statusCode, 200);
  assert.equal(editRes.body.course.course_name, 'Intro CS');
  assert.equal(editRes.body.course.gradescope_course_id, '54321');
  assert.equal(editRes.body.course.course_website_url, 'https://cs.example.edu/');
  assert.deepEqual(editRes.body.course.new_assignments.map(assignment => assignment.assignment_id), ['new-assignment']);

  const listRes = makeRes();
  await handler({ method: 'GET' }, listRes, { verifyUserAuth: authorized, getDb: () => db });
  assert.equal(listRes.body.courses[0].assignments[0].assignment_name, 'Original Homework');
  assert.deepEqual(listRes.body.courses[0].new_assignments.map(assignment => assignment.assignment_id), ['new-assignment']);

  const updateSyncedRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: {
        action: 'update_synced_assignment',
        course_id: courseId,
        assignment_id: 'new-assignment',
        assignment_name: 'New Homework (edited)',
        due: '2027-01-15',
        resources: [{
          resource_name: 'Study guide',
          resource_type: 'Reading',
          link: 'https://example.edu/study-guide',
        }],
      },
    },
    updateSyncedRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(updateSyncedRes.statusCode, 200);

  const updatedStagedListRes = makeRes();
  await handler(
    { method: 'GET' },
    updatedStagedListRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(
    updatedStagedListRes.body.courses[0].new_assignments[0].assignment_name,
    'New Homework (edited)',
  );
  assert.equal(updatedStagedListRes.body.courses[0].new_assignments[0].due, '2027-01-15');
  assert.deepEqual(updatedStagedListRes.body.courses[0].new_assignments[0].resources, [{
    resource_name: 'Study guide',
    resource_type: 'Reading',
    link: 'https://example.edu/study-guide',
  }]);

  const reviewRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: {
        action: 'review_synced_assignments',
        course_id: courseId,
        approved_assignment_ids: ['new-assignment'],
      },
    },
    reviewRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(reviewRes.statusCode, 200);
  const reviewedListRes = makeRes();
  await handler({ method: 'GET' }, reviewedListRes, { verifyUserAuth: authorized, getDb: () => db });
  assert.deepEqual(
    reviewedListRes.body.courses[0].assignments.map(assignment => assignment.assignment_id).sort(),
    ['existing', 'new-assignment'],
  );
  assert.deepEqual(reviewedListRes.body.courses[0].new_assignments, []);
});

test('instructor can manually sync Gradescope and stage only new assignments', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10', gradescope_url: '12345' } },
    createRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: async id => ({
        course_id: id,
        assignments: [{ id: 'existing', title: 'Homework 1', due: '2026-10-01' }],
      }),
    },
  );
  const courseId = createRes.body.course.course_id;
  const finalizeRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { action: 'finalize', course_id: courseId, approved_assignment_ids: ['existing'] },
    },
    finalizeRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );

  const syncRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'sync_gradescope', course_id: courseId } },
    syncRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: async id => ({
        course_id: id,
        assignments: [
          { id: 'existing', title: 'Homework 1', due: '2026-10-01' },
          { id: 'new', title: 'Homework 2', due: '2026-10-01' },
        ],
      }),
    },
  );
  assert.equal(syncRes.statusCode, 200);
  assert.equal(syncRes.body.course.new_assignment_count, 1);
  assert.deepEqual(syncRes.body.course.new_assignments.map(assignment => assignment.assignment_id), ['new']);

  const listRes = makeRes();
  await handler({ method: 'GET' }, listRes, { verifyUserAuth: authorized, getDb: () => db });
  assert.deepEqual(listRes.body.courses[0].assignments.map(assignment => assignment.assignment_id), ['existing']);
  assert.deepEqual(listRes.body.courses[0].new_assignments.map(assignment => assignment.assignment_id), ['new']);
});

test('course website sync stages verified assignments for instructor review', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    {
      method: 'POST',
      body: {
        course_name: 'CS 10',
        term: 'Fall 2026',
        course_website_url: 'https://cs.example.edu/',
      },
    },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db, importCourseWebsite: emptyWebsiteImport },
  );
  const courseId = createRes.body.course.course_id;
  const importedAssignments = [{
    id: '0123456789abcdef0123456789abcdef',
    title: 'Homework 1',
    due: '2026-09-15',
    html_url: 'https://cs.example.edu/hw1',
    source: 'website',
    resources: [{
      resource_name: 'Starter code',
      resource_type: 'Link',
      link: 'https://cs.example.edu/hw1.zip',
    }],
  }];
  const syncRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'sync_course_website', course_id: courseId } },
    syncRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourseWebsite: async (url, term) => {
        assert.equal(url, 'https://cs.example.edu/');
        assert.equal(term, 'Fall 2026');
        return {
          course_url: url,
          pages_crawled: 12,
          pages_skipped: 2,
          candidates_reviewed: 4,
          assignments: importedAssignments,
        };
      },
    },
  );
  assert.equal(syncRes.statusCode, 200);
  assert.equal(syncRes.body.course.new_assignment_count, 1);
  assert.equal(syncRes.body.course.course_website_pages_crawled, 12);
  assert.equal(syncRes.body.course.course_website_pages_skipped, 2);
  assert.equal(syncRes.body.course.gradescope_course_id, null);
  assert.equal(syncRes.body.course.gradescope_url, '');

  const listRes = makeRes();
  await handler({ method: 'GET' }, listRes, { verifyUserAuth: authorized, getDb: () => db });
  assert.equal(listRes.body.courses[0].status, 'pending_review');
  assert.equal(listRes.body.courses[0].pending_assignments[0].assignment_name, 'Homework 1');
  assert.equal(listRes.body.courses[0].pending_assignments[0].source, 'website');

  const finalizeRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: {
        action: 'finalize',
        course_id: courseId,
        approved_assignment_ids: [importedAssignments[0].id],
      },
    },
    finalizeRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(finalizeRes.statusCode, 200);
  assert.equal(finalizeRes.body.course.assignments[0].source, 'website');
  assert.deepEqual(finalizeRes.body.course.assignments[0].resources, importedAssignments[0].resources);

  const secondAssignment = {
    id: 'fedcba9876543210fedcba9876543210',
    title: 'Homework 2',
    due: null,
    html_url: 'https://cs.example.edu/hw2',
    source: 'website',
    resources: [],
  };
  const resyncRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'sync_course_website', course_id: courseId } },
    resyncRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourseWebsite: async url => ({
        course_url: url,
        pages_crawled: 12,
        candidates_reviewed: 5,
        assignments: [...importedAssignments, secondAssignment],
      }),
    },
  );
  assert.equal(resyncRes.statusCode, 200);
  assert.equal(resyncRes.body.course.new_assignment_count, 1);
  assert.equal(resyncRes.body.course.new_assignments[0].assignment_name, 'Homework 2');
});

test('assignments sharing a name with existing ones are still shown for review', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    {
      method: 'POST',
      body: { course_name: 'CS 61A', term: 'Fall 2026', course_website_url: 'https://cs.example.edu/' },
    },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db, importCourseWebsite: emptyWebsiteImport },
  );
  const courseId = createRes.body.course.course_id;
  const syncWith = async assignment => {
    const res = makeRes();
    await handler(
      { method: 'PUT', body: { action: 'sync_course_website', course_id: courseId } },
      res,
      {
        verifyUserAuth: authorized,
        getDb: () => db,
        importCourseWebsite: async url => ({
          course_url: url,
          pages_crawled: 1,
          pages_skipped: 0,
          candidates_reviewed: 1,
          assignments: [assignment],
        }),
      },
    );
    return res;
  };

  // Listed before release: no assignment page yet, so the homepage stands in.
  const before = await syncWith({
    id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    title: 'Homework 8: Gleam Data',
    due: '2026-11-12',
    html_url: 'https://cs.example.edu/',
    source: 'website',
    resources: [],
  });
  assert.equal(before.body.course.new_assignment_count, 1);

  // Same name, different item (new link, new due date): staged for the instructor to review.
  const after = await syncWith({
    id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    title: 'Homework 8: Gleam Data',
    due: '2026-11-19',
    html_url: 'https://cs.example.edu/hw/hw08/',
    source: 'website',
    resources: [],
  });
  assert.equal(after.statusCode, 200);
  assert.equal(after.body.course.new_assignment_count, 1);

  // Only the exact same item (same ID) from an earlier sync is skipped.
  const again = await syncWith({
    id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    title: 'Homework 8: Gleam Data',
    due: '2026-11-19',
    html_url: 'https://cs.example.edu/hw/hw08/',
    source: 'website',
    resources: [],
  });
  assert.equal(again.body.course.new_assignment_count, 0);
});

test('course website sync requires a configured course website URL', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10' } },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  const syncRes = makeRes();
  let importCalled = false;
  await handler(
    { method: 'PUT', body: { action: 'sync_course_website', course_id: createRes.body.course.course_id } },
    syncRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourseWebsite: async () => { importCalled = true; },
    },
  );
  assert.equal(syncRes.statusCode, 400);
  assert.equal(importCalled, false);
});

test('incomplete website crawls do not save partial assignment results', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    {
      method: 'POST',
      body: { course_name: 'CS 10', course_website_url: 'https://cs.example.edu/' },
    },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db, importCourseWebsite: emptyWebsiteImport },
  );
  const courseId = createRes.body.course.course_id;
  // Creating the course ran the first website sync.
  const firstSyncedAt = db._docs.get(`instructor_courses/uid-1__${courseId}`).course_website_synced_at;
  assert.ok(firstSyncedAt);
  const syncRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'sync_course_website', course_id: courseId } },
    syncRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourseWebsite: async () => {
        throw new Error('WEBSITE_CRAWL_LIMIT_ERROR: crawl limit reached');
      },
    },
  );
  assert.equal(syncRes.statusCode, 422);
  // The failed sync records nothing: the last successful sync time is unchanged.
  assert.equal(
    db._docs.get(`instructor_courses/uid-1__${courseId}`).course_website_synced_at,
    firstSyncedAt,
  );
  assert.equal(
    [...db._docs.keys()].some(key => key.startsWith('instructor_course_assignment_reviews/')),
    false,
  );
});

test('website fetch failures explain that the source could not be reached', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    {
      method: 'POST',
      body: { course_name: 'CS 10', course_website_url: 'https://cs.example.edu/' },
    },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db, importCourseWebsite: emptyWebsiteImport },
  );
  const syncRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { action: 'sync_course_website', course_id: createRes.body.course.course_id },
    },
    syncRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourseWebsite: async () => {
        throw new Error('WEBSITE_FETCH_ERROR: A course page could not be retrieved. The page returned HTTP 403.');
      },
    },
  );
  assert.equal(syncRes.statusCode, 502);
  assert.match(syncRes.body.error, /HTTP 403/);
  assert.match(syncRes.body.error, /website is public and the link is correct/);
  assertNoInternals(syncRes.body.error);
});

test('AI service failures show instructors a generic message without internals', async () => {
  for (const [marker, expectedMessage] of [
    [
      'WEBSITE_IMPORT_GROQ_AUTH_ERROR: HTTP 401',
      /isn’t available right now/,
    ],
    [
      'WEBSITE_IMPORT_GROQ_MODEL_ERROR: HTTP 404',
      /isn’t available right now/,
    ],
    [
      'WEBSITE_IMPORT_LLM_ERROR: Groq request failed for model openai/gpt-oss-120b',
      /isn’t available right now/,
    ],
  ]) {
    const db = makeDb();
    const createRes = makeRes();
    await handler(
      {
        method: 'POST',
        body: { course_name: 'CS 10', course_website_url: 'https://cs.example.edu/' },
      },
      createRes,
      { verifyUserAuth: authorized, getDb: () => db, importCourseWebsite: emptyWebsiteImport },
    );
    const syncRes = makeRes();
    await handler(
      {
        method: 'PUT',
        body: { action: 'sync_course_website', course_id: createRes.body.course.course_id },
      },
      syncRes,
      {
        verifyUserAuth: authorized,
        getDb: () => db,
        importCourseWebsite: async () => { throw new Error(marker); },
      },
    );
    assert.equal(syncRes.statusCode, 503);
    assert.match(syncRes.body.error, expectedMessage);
    assertNoInternals(syncRes.body.error);
  }
});

test('website imports that exceed the time budget fail with a specific message', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    {
      method: 'POST',
      body: { course_name: 'CS 10', course_website_url: 'https://cs.example.edu/' },
    },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db, importCourseWebsite: emptyWebsiteImport },
  );
  const syncRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { action: 'sync_course_website', course_id: createRes.body.course.course_id },
    },
    syncRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourseWebsite: async () => {
        throw new Error('WEBSITE_IMPORT_TIME_BUDGET_ERROR: The import ran out of time.');
      },
    },
  );
  assert.equal(syncRes.statusCode, 504);
  assert.match(syncRes.body.error, /took too long to sync/);
  assertNoInternals(syncRes.body.error);
  assert.match(syncRes.body.error, /No assignments were imported/);
});

test('daily AI quota errors tell instructors when to retry without naming the provider', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    {
      method: 'POST',
      body: { course_name: 'CS 10', course_website_url: 'https://cs.example.edu/' },
    },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db, importCourseWebsite: emptyWebsiteImport },
  );
  const syncRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { action: 'sync_course_website', course_id: createRes.body.course.course_id },
    },
    syncRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourseWebsite: async () => {
        throw new Error(
          'WEBSITE_IMPORT_DAILY_QUOTA_ERROR: retry after 1278 seconds',
        );
      },
    },
  );
  assert.equal(syncRes.statusCode, 429);
  assert.match(syncRes.body.error, /busy right now.*about 22 minutes/);
  assertNoInternals(syncRes.body.error);
});

test('Gradescope sync rejects courses without a Gradescope ID', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10' } },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  const importCourse = async () => {
    assert.fail('Gradescope should not be called for a course without a Gradescope ID');
  };
  const syncRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'sync_gradescope', course_id: createRes.body.course.course_id } },
    syncRes,
    { verifyUserAuth: authorized, getDb: () => db, importCourse },
  );
  assert.equal(syncRes.statusCode, 400);
  assert.match(syncRes.body.error, /Gradescope Course ID/);
});

test('instructor finalizes only approved imported assignments', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    {
      method: 'POST',
      body: {
        course_name: 'CS 10',
        gradescope_url: '12345',
        course_website_url: 'https://cs.example.edu/course',
      },
    },
    createRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db, importCourseWebsite: emptyWebsiteImport,
      importCourse: async id => ({
        course_id: id,
        assignments: [
          { id: '67890', title: 'Homework 1', due: '2026-10-30T23:59:00Z' },
          { id: '67891', title: 'Homework 2', due: '2026-11-06T23:59:00Z' },
        ],
      }),
    },
  );

  const courseId = createRes.body.course.course_id;
  const res = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { action: 'finalize', course_id: courseId, approved_assignment_ids: ['67891'] },
    },
    res,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.course.status, 'finalized');
  assert.equal(res.body.course.assignment_count, 1);
  assert.equal(res.body.course.course_website_url, 'https://cs.example.edu/course');
  assert.equal(db._docs.has(`instructor_course_assignments/uid-1__${courseId}__67891`), true);
  assert.equal(db._docs.has(`instructor_course_assignments/uid-1__${courseId}__67890`), false);
  assert.equal(db._docs.has(`instructor_course_assignment_reviews/uid-1__${courseId}__67890`), false);
  assert.equal(db._docs.has(`instructor_course_assignment_reviews/uid-1__${courseId}__67891`), false);

  const listRes = makeRes();
  await handler(
    { method: 'GET' },
    listRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(listRes.statusCode, 200);
  assert.deepEqual(listRes.body.courses[0].assignments.map(assignment => assignment.assignment_id), ['67891']);
  assert.deepEqual(listRes.body.courses[0].pending_assignments, []);
});

test('assignments with the same due date sort by assignment name', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10', gradescope_url: '12345' } },
    createRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: async id => ({
        course_id: id,
        assignments: [
          { id: 'hw10', title: 'Homework 10', due: '2026-11-06T23:59:00Z' },
          { id: 'hw8', title: 'Homework 8', due: '2026-11-06T23:59:00Z' },
          { id: 'hw7', title: 'Homework 7', due: '2026-11-06T23:59:00Z' },
        ],
      }),
    },
  );

  const courseId = createRes.body.course.course_id;
  const finalizeRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { action: 'finalize', course_id: courseId, approved_assignment_ids: ['hw10', 'hw8', 'hw7'] },
    },
    finalizeRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(finalizeRes.statusCode, 200);

  const listRes = makeRes();
  await handler({ method: 'GET' }, listRes, { verifyUserAuth: authorized, getDb: () => db });
  assert.deepEqual(
    listRes.body.courses[0].assignments.map(assignment => assignment.assignment_name),
    ['Homework 7', 'Homework 8', 'Homework 10'],
  );
});

test('instructor can finalize a course while rejecting all imported assignments', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10', gradescope_url: '12345' } },
    createRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: async id => ({
        course_id: id,
        assignments: [{ id: '67890', title: 'Not an assignment', due: '2026-10-01' }],
      }),
    },
  );

  const courseId = createRes.body.course.course_id;
  const res = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'finalize', course_id: courseId, approved_assignment_ids: [] } },
    res,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.course.status, 'finalized');
  assert.equal(res.body.course.assignment_count, 0);
  assert.equal(db._docs.has(`instructor_course_assignments/uid-1__${courseId}__67890`), false);
});

test('instructor cannot finalize a course that is not owned or pending review', async () => {
  const db = makeDb();
  const res = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { action: 'finalize', course_id: 'not-owned-course', approved_assignment_ids: [] },
    },
    res,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.error, 'Course review not found.');
});

test('instructor cannot edit a course owned by another user', async () => {
  const db = makeDb();
  const res = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { course_id: 'not-owned-course', course_name: 'Changed' },
    },
    res,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.error, 'Course not found.');
});

test('instructor can archive and restore their course', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10', term: 'Fall 2026' } },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  const courseId = createRes.body.course.course_id;

  const archiveRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'archive', course_id: courseId } },
    archiveRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(archiveRes.statusCode, 200);
  assert.equal(archiveRes.body.course.archived, true);

  const listRes = makeRes();
  await handler(
    { method: 'GET' },
    listRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(listRes.body.courses[0].archived, true);
  assert.equal(listRes.body.courses[0].term, 'Fall 2026');

  const restoreRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'unarchive', course_id: courseId } },
    restoreRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(restoreRes.statusCode, 200);
  assert.equal(restoreRes.body.course.archived, false);
});

test('instructor cannot archive a course owned by another user', async () => {
  const res = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'archive', course_id: 'not-owned-course' } },
    res,
    { verifyUserAuth: authorized, getDb: () => makeDb() },
  );
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.error, 'Course not found.');
});

test('instructor can delete their course and its assignments and pending reviews', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10', gradescope_url: '12345' } },
    createRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: async id => ({
        course_id: id,
        assignments: [{ id: '67890', title: 'Homework 1', due: '2026-10-01' }],
      }),
    },
  );
  const courseId = createRes.body.course.course_id;
  db._docs.set(`instructor_course_assignments/uid-1__${courseId}__67891`, {
    owner_uid: 'uid-1',
    course_id: courseId,
    assignment_id: '67891',
  });

  const res = makeRes();
  await handler(
    { method: 'DELETE', body: { course_id: courseId } },
    res,
    { verifyUserAuth: authorized, getDb: () => db },
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.course.course_name, 'CS 10');
  assert.equal(db._docs.has(`instructor_courses/uid-1__${courseId}`), false);
  assert.equal(db._docs.has(`instructor_course_assignment_reviews/uid-1__${courseId}__67890`), false);
  assert.equal(db._docs.has(`instructor_course_assignments/uid-1__${courseId}__67891`), false);
});

test('instructor cannot delete a course owned by another user', async () => {
  const db = makeDb();
  const res = makeRes();
  await handler(
    { method: 'DELETE', body: { course_id: 'not-owned-course' } },
    res,
    { verifyUserAuth: authorized, getDb: () => db },
  );

  assert.equal(res.statusCode, 404);
  assert.equal(res.body.error, 'Course not found.');
});

test('course import rejects invalid IDs without contacting Gradescope', async () => {
  const db = makeDb();
  let importCalled = false;
  const res = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10', gradescope_url: 'not-a-course' } },
    res,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: async () => { importCalled = true; },
    },
  );
  assert.equal(res.statusCode, 400);
  assert.equal(importCalled, false);
});

test('a course can sync from both configured assignment sources', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    {
      method: 'POST',
      body: {
        course_name: 'CS 10',
        gradescope_url: '12345',
        course_website_url: 'https://cs.example.edu/course',
      },
    },
    createRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db, importCourseWebsite: emptyWebsiteImport,
      importCourse: async id => ({
        course_id: id,
        course_name: 'CS 10',
        course_url: '',
        assignments: [],
      }),
    },
  );
  assert.equal(createRes.statusCode, 200);
  const courseId = createRes.body.course.course_id;
  assert.equal(createRes.body.course.gradescope_course_id, '12345');
  assert.equal(createRes.body.course.course_website_url, 'https://cs.example.edu/course');

  let gradescopeImported = false;
  let websiteImported = false;
  const syncRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'sync_all_sources', course_id: courseId } },
    syncRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: async id => {
        gradescopeImported = true;
        return {
          course_id: id,
          course_url: 'https://www.gradescope.com/courses/12345',
          assignments: [{ id: 'gs-homework', title: 'Gradescope Homework', due: '2026-10-01' }],
        };
      },
      importCourseWebsite: async url => {
        websiteImported = true;
        return {
          course_url: url,
          pages_crawled: 1,
          candidates_reviewed: 1,
          assignments: [{
            id: '0123456789abcdef0123456789abcdef',
            title: 'Website Homework',
            due: null,
            html_url: `${url}hw1`,
            source: 'website',
            resources: [],
          }],
        };
      },
    },
  );
  assert.equal(syncRes.statusCode, 200);
  assert.equal(gradescopeImported, true);
  assert.equal(websiteImported, true);
  assert.equal(syncRes.body.course.new_assignment_count, 2);
  assert.equal(syncRes.body.course.course_website_pages_crawled, 1);
  assert.deepEqual(
    syncRes.body.course.new_assignments.map(assignment => assignment.source).sort(),
    ['gradescope', 'website'],
  );
  assert.equal(syncRes.body.course.gradescope_course_id, '12345');
  assert.equal(syncRes.body.course.course_website_url, 'https://cs.example.edu/course');
});

test('a re-sync records the course website as a second source of items the course already has', async () => {
  const db = makeDb();
  const gradescope = async id => ({
    course_id: id,
    course_name: 'CS 10',
    course_url: 'https://www.gradescope.com/courses/12345',
    assignments: [
      { id: 'gs-hw1', title: 'Homework 1', due: '2026-10-01' },
      { id: 'gs-hw2', title: 'Homework 2', due: '2026-10-08' },
    ],
  });
  const createRes = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10', gradescope_url: '12345', course_website_url: 'https://cs.example.edu/course' } },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db, importCourseWebsite: emptyWebsiteImport, importCourse: gradescope },
  );
  assert.equal(createRes.statusCode, 200);
  const courseId = createRes.body.course.course_id;

  const syncRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'sync_all_sources', course_id: courseId } },
    syncRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: gradescope,
      importCourseWebsite: async url => ({
        course_url: url,
        pages_crawled: 1,
        candidates_reviewed: 2,
        assignments: [
          { id: '0123456789abcdef0123456789abcdef', title: 'Homework 1', due: '2026-10-01', html_url: `${url}hw1`, source: 'website', resources: [] },
          // A different date is not recorded silently.
          { id: 'fedcba9876543210fedcba9876543210', title: 'Homework 2', due: '2026-10-09', html_url: `${url}hw2`, source: 'website', resources: [] },
        ],
      }),
    },
  );
  assert.equal(syncRes.statusCode, 200);
  const stored = id => [...db._docs.values()].find(data => data.assignment_id === id && data.course_id === courseId);
  assert.deepEqual(stored('gs-hw1').merged_versions.map(version => version.source), ['gradescope', 'website']);
  assert.ok(stored('gs-hw1').source_ids.includes('0123456789abcdef0123456789abcdef'));
  // Still in review, so the sync shows both dates; Gradescope's is used and flagged to confirm.
  assert.deepEqual(stored('gs-hw2').merged_versions.map(version => [version.source, version.due]),
    [['gradescope', '2026-10-08'], ['website', '2026-10-09']]);
  assert.equal(stored('gs-hw2').due, '2026-10-08');
  assert.ok(stored('gs-hw2').review_reasons.length);

  // Syncing again does not list the website twice.
  const againRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'sync_all_sources', course_id: courseId } },
    againRes,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: gradescope,
      importCourseWebsite: async url => ({
        course_url: url,
        pages_crawled: 1,
        candidates_reviewed: 1,
        assignments: [
          { id: '0123456789abcdef0123456789abcdef', title: 'Homework 1', due: '2026-10-01', html_url: `${url}hw1`, source: 'website', resources: [] },
        ],
      }),
    },
  );
  assert.equal(againRes.statusCode, 200);
  assert.equal(stored('gs-hw1').merged_versions.length, 2);
});

test('a re-sync replaces stale review items but keeps the ones the instructor edited', async () => {
  const db = makeDb();
  const createRes = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 61A', term: 'Fall 2026', course_website_url: 'https://cs.example.edu/' } },
    createRes,
    { verifyUserAuth: authorized, getDb: () => db, importCourseWebsite: emptyWebsiteImport },
  );
  const courseId = createRes.body.course.course_id;
  const syncWith = async assignments => {
    const res = makeRes();
    await handler(
      { method: 'PUT', body: { action: 'sync_course_website', course_id: courseId } },
      res,
      {
        verifyUserAuth: authorized,
        getDb: () => db,
        importCourseWebsite: async url => ({ course_url: url, pages_crawled: 1, candidates_reviewed: 1, assignments }),
      },
    );
    assert.equal(res.statusCode, 200);
    return res;
  };
  const item = (id, title, due) => ({ id, title, due, html_url: 'https://cs.example.edu/', source: 'website', resources: [] });
  const inReview = () => [...db._docs.values()]
    .filter(data => data.course_id === courseId && data.assignment_name)
    .map(data => [data.assignment_name, data.due]).sort();

  await syncWith([item('a'.repeat(32), 'Quiz 1', '2026-09-04'), item('b'.repeat(32), 'Lab 2', '2026-09-09')]);
  const lab = [...db._docs.values()].find(data => data.assignment_id === 'b'.repeat(32));
  const editRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'update_assignment', course_id: courseId, assignment_id: lab.assignment_id, assignment_name: 'Lab 2', due: '2026-09-10' } },
    editRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );

  // The importer now reads Quiz 1 as undated and Lab 2 differently.
  const res = await syncWith([item('c'.repeat(32), 'Quiz 1', null), item('d'.repeat(32), 'Lab 2', '2026-09-09')]);

  assert.deepEqual(inReview(), [['Lab 2', '2026-09-09'], ['Lab 2', '2026-09-10'], ['Quiz 1', null]]);
  // Both changed from what was waiting for review: Quiz 1's date and Lab 2's new reading.
  assert.equal(res.body.course.new_assignment_count, 2);
});

test('Gradescope course ID can be entered without its URL', async () => {
  const db = makeDb();
  let importedId;
  const res = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10', gradescope_url: '12345' } },
    res,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: async id => {
        importedId = id;
        return { course_id: id, course_name: 'CS 10', course_url: '', assignments: [] };
      },
    },
  );
  assert.equal(res.statusCode, 200);
  assert.equal(importedId, '12345');
  assert.equal(res.body.course.gradescope_url, 'https://www.gradescope.com/courses/12345');
});

test('Gradescope entry codes are rejected because only numeric course IDs are supported', async () => {
  const db = makeDb();
  let importCalled = false;
  const res = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10', gradescope_url: '7KN4P5' } },
    res,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: async () => { importCalled = true; },
    },
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /numeric Gradescope Course ID/i);
  assert.equal(importCalled, false);
});

test('missing Gradescope server credentials show a generic unavailable message', async () => {
  const res = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10', gradescope_url: '12345' } },
    res,
    {
      verifyUserAuth: authorized,
      getDb: () => makeDb(),
      importCourse: async () => {
        throw new Error('GRADESCOPE_CONFIG_ERROR: Configure Gradescope credentials');
      },
    },
  );
  assert.equal(res.statusCode, 503);
  assert.match(res.body.error, /couldn’t connect to Gradescope right now/);
  assertNoInternals(res.body.error);
});

test('Gradescope login failures show a generic unavailable message', async () => {
  const res = makeRes();
  await handler(
    { method: 'POST', body: { course_name: 'CS 10', gradescope_url: '12345' } },
    res,
    {
      verifyUserAuth: authorized,
      getDb: () => makeDb(),
      importCourse: async () => {
        throw new Error('GRADESCOPE_AUTH_ERROR: Gradescope rejected the shared account login (HTTP 401).');
      },
    },
  );
  assert.equal(res.statusCode, 503);
  assert.match(res.body.error, /couldn’t connect to Gradescope right now/);
  assertNoInternals(res.body.error);
});

test('legacy bCourses course IDs are ignored when creating a course', async () => {
  const db = makeDb();
  let importCalled = false;
  const res = makeRes();
  await handler(
    {
      method: 'POST',
      body: {
        course_name: 'Data Science 1',
        bcourses_url: '7KN4P5',
      },
    },
    res,
    {
      verifyUserAuth: authorized,
      getDb: () => db,
      importCourse: async () => { importCalled = true; },
    },
  );
  assert.equal(res.statusCode, 200);
  assert.equal(importCalled, false);
  assert.equal(res.body.course.course_name, 'Data Science 1');
  assert.equal(res.body.course.assignment_count, 0);
  assert.equal('bcourses_course_id' in res.body.course, false);
  assert.equal('bcourses_url' in res.body.course, false);
  assert.ok(db._docs.has(`instructor_courses/uid-1__${res.body.course.course_id}`));
});

test('course creation rejects unsafe or unrelated platform URLs', async () => {
  const db = makeDb();
  const res = makeRes();
  await handler(
    {
      method: 'POST',
      body: {
        course_name: 'CS 10',
        gradescope_url: 'https://www.gradescope.com.evil.example/courses/12345',
      },
    },
    res,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(res.statusCode, 400);
});

test('course creation rejects full URLs because only numeric course IDs are accepted', async () => {
  const res = makeRes();
  await handler(
    {
      method: 'POST',
      body: {
        course_name: 'CS 10',
        gradescope_url: 'https://www.gradescope.com/courses/12345',
      },
    },
    res,
    { verifyUserAuth: authorized, getDb: () => makeDb() },
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /numeric Gradescope Course ID/i);
});

test('instructor assignment removal falls back to query if document ID is non-standard', async () => {
  const db = makeDb();
  const courseId = 'cs10-custom';
  db._docs.set(`instructor_courses/uid-1__${courseId}`, {
    owner_uid: 'uid-1',
    course_id: courseId,
    course_name: 'CS 10',
    status: 'finalized',
    assignment_count: 1,
  });
  // Simulate a doc with an arbitrary/legacy key not matching assignmentDocumentId format
  db._docs.set('instructor_course_assignments/legacy-key-xyz', {
    owner_uid: 'uid-1',
    course_id: courseId,
    assignment_id: 'legacy-assign-1',
    assignment_name: 'Legacy Assignment',
  });

  const res = makeRes();
  await handler(
    {
      method: 'PUT',
      body: { action: 'remove_assignment', course_id: courseId, assignment_id: 'legacy-assign-1' },
    },
    res,
    { verifyUserAuth: authorized, getDb: () => db },
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(db._docs.has('instructor_course_assignments/legacy-key-xyz'), false);
  assert.equal(db._docs.get(`instructor_courses/uid-1__${courseId}`).assignment_count, 0);
});

test('instructor assignment creation and editing preserves custom resource tags', async () => {
  const db = makeDb();
  const courseId = 'cs61a-tags';
  db._docs.set(`instructor_courses/uid-1__${courseId}`, {
    owner_uid: 'uid-1',
    course_id: courseId,
    course_name: 'CS 61A',
    status: 'finalized',
    assignment_count: 0,
  });

  const addRes = makeRes();
  await handler(
    {
      method: 'PUT',
      body: {
        action: 'add_assignment',
        course_id: courseId,
        assignment_name: 'Project 1 Hog',
        due: '2026-09-15',
        resources: [
          { resource_name: 'Project Spec', resource_type: 'Spec', link: 'https://cs61a.org/proj/hog/' },
          { resource_name: 'Starter Code', resource_type: 'Starter Code', link: 'https://cs61a.org/proj/hog.zip' },
        ],
      },
    },
    addRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );

  assert.equal(addRes.statusCode, 200);
  assert.equal(addRes.body.success, true);
  assert.deepEqual(addRes.body.assignment.resources, [
    { resource_name: 'Project Spec', resource_type: 'Spec', link: 'https://cs61a.org/proj/hog/' },
    { resource_name: 'Starter Code', resource_type: 'Starter Code', link: 'https://cs61a.org/proj/hog.zip' },
  ]);
});

test('versions of one deadline staged for review are merged into one item when listed', async () => {
  const db = makeDb();
  db._docs.set('instructor_courses/uid-1__cs10', {
    owner_uid: 'uid-1', course_id: 'cs10', course_name: 'CS 10', term: 'Fall 2026',
    status: 'pending_review', pending_assignment_count: 4,
  });
  const staged = (id, name, due, reasons = []) => db._docs.set(
    `instructor_course_assignment_reviews/uid-1__cs10__${id}`,
    {
      owner_uid: 'uid-1', course_id: 'cs10', assignment_id: id, assignment_name: name,
      due, source: 'gradescope', html_url: '', resources: [], review_reasons: reasons,
    },
  );
  // Legacy item with "Same name as" notes.
  staged('1', 'Lab 2: Build Your Own Blocks (Code)', '2026-09-10', ['Same name as “Lab 2: Build Your Own Blocks (Conceptual)”']);
  staged('2', 'Lab 2: Build Your Own Blocks (Conceptual)', '2026-09-10', ['Same name as “Lab 2: Build Your Own Blocks (Code)”']);
  staged('3', 'Optional Lab 2: Object-Oriented Programming (Code)', '2026-09-10', ['Same name as “Lab 2: Build Your Own Blocks (Code)”']);
  staged('4', 'Homework 1', '2026-09-05', ['Due 2026-09-05, which is outside Fall 2026. Check the date.']);

  const res = makeRes();
  await handler({ method: 'GET' }, res, { verifyUserAuth: authorized, getDb: () => db });
  const course = res.body.courses[0];
  assert.equal(course.pending_assignment_count, 2);
  assert.deepEqual(
    course.pending_assignments.map(item => [item.assignment_id, item.assignment_name, item.due, item.review_reasons]),
    [['4', 'Homework 1', '2026-09-05', []], ['1', 'Lab 2', '2026-09-10', []]],
  );
  assert.equal(course.pending_assignments[1].merged_versions.length, 3);
  // Saved: the merged item replaces its versions.
  assert.equal(db._docs.has('instructor_course_assignment_reviews/uid-1__cs10__2'), false);
  assert.equal(db._docs.get('instructor_course_assignment_reviews/uid-1__cs10__1').assignment_name, 'Lab 2');

  // Publishing it keeps the versions it stands for; a checked version is also
  // added as its own deadline.
  const finalizeRes = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'finalize', course_id: 'cs10', approved_assignment_ids: ['1', '4', '1#v1'] } },
    finalizeRes,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(finalizeRes.statusCode, 200, JSON.stringify(finalizeRes.body));
  const published = db._docs.get('instructor_course_assignments/uid-1__cs10__1');
  assert.equal(published.assignment_name, 'Lab 2');
  assert.equal(published.merged_versions.length, 3);
  const version = db._docs.get('instructor_course_assignments/uid-1__cs10__1-v1');
  assert.equal(version.assignment_name, 'Lab 2: Build Your Own Blocks (Conceptual)');
  assert.equal(version.due, '2026-09-10');
});

test('versions of a merged item can be added on their own after a later sync', async () => {
  const db = makeDb();
  db._docs.set('instructor_courses/uid-1__cs10', {
    owner_uid: 'uid-1', course_id: 'cs10', course_name: 'CS 10', status: 'finalized', assignment_count: 0,
  });
  db._docs.set('instructor_course_assignment_reviews/uid-1__cs10__1', {
    owner_uid: 'uid-1', course_id: 'cs10', assignment_id: '1', assignment_name: 'Lab 2', due: '2026-09-10',
    source: 'gradescope', html_url: '', resources: [], review_reasons: [], source_ids: ['1', '2', '3'],
    merged_versions: [
      { assignment_name: 'Lab 2 (Code)', due: '2026-09-10', source: 'gradescope', html_url: '' },
      { assignment_name: 'Lab 2 (Conceptual)', due: '2026-09-11', source: 'gradescope', html_url: '' },
      { assignment_name: 'Lab 2 (Notes)', due: null, source: 'website', html_url: '' },
    ],
  });
  const review = ids => {
    const res = makeRes();
    return handler(
      { method: 'PUT', body: { action: 'review_synced_assignments', course_id: 'cs10', approved_assignment_ids: ids } },
      res,
      { verifyUserAuth: authorized, getDb: () => db },
    ).then(() => res);
  };
  // An undated version can't be added, and unknown versions are refused.
  assert.equal((await review(['1#v2'])).statusCode, 400);
  assert.equal((await review(['1#v9'])).statusCode, 400);

  const res = await review(['1#v1']);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(db._docs.get('instructor_course_assignments/uid-1__cs10__1-v1').assignment_name, 'Lab 2 (Conceptual)');
  assert.equal(db._docs.has('instructor_course_assignments/uid-1__cs10__1'), false);
});

test('all versions of an item can be published together as separate assignments', async () => {
  const db = makeDb();
  db._docs.set('instructor_courses/uid-1__cs162', {
    owner_uid: 'uid-1', course_id: 'cs162', course_name: 'CS 162', status: 'pending_review',
  });
  db._docs.set('instructor_course_assignment_reviews/uid-1__cs162__6', {
    owner_uid: 'uid-1', course_id: 'cs162', assignment_id: '6', assignment_name: 'Homework 6', due: null,
    source: 'website', html_url: '', resources: [], review_reasons: ['Versions are due on different days.'],
    merged_versions: [
      { assignment_name: 'Homework 6 Gradescope Raft Quiz', due: '2026-11-30', source: 'website', html_url: '' },
      { assignment_name: 'Homework 6', due: '2026-12-11', source: 'website', html_url: '' },
      { assignment_name: 'Homework 6 Quiz', due: '2026-11-30', source: 'website', html_url: '' },
    ],
  });
  const res = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'finalize', course_id: 'cs162', approved_assignment_ids: ['6#v0', '6#v1', '6#v2'] } },
    res,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const published = [...db._docs].filter(([key]) => key.startsWith('instructor_course_assignments/'))
    .map(([, doc]) => [doc.assignment_name, doc.due]);
  assert.deepEqual(published, [
    ['Homework 6 Gradescope Raft Quiz', '2026-11-30'], ['Homework 6', '2026-12-11'], ['Homework 6 Quiz', '2026-11-30'],
  ]);
});

test('a version of a merged item can be edited and deleted like an assignment', async () => {
  const db = makeDb();
  db._docs.set('instructor_courses/uid-1__cs10', {
    owner_uid: 'uid-1', course_id: 'cs10', course_name: 'CS 10', status: 'pending_review',
  });
  const key = 'instructor_course_assignment_reviews/uid-1__cs10__1';
  db._docs.set(key, {
    owner_uid: 'uid-1', course_id: 'cs10', assignment_id: '1', assignment_name: 'Lab 2', due: '2026-09-10',
    source: 'gradescope', html_url: '', resources: [], review_reasons: [],
    merged_versions: [
      { assignment_name: 'Lab 2 (Code)', due: '2026-09-10', source: 'gradescope', html_url: '' },
      { assignment_name: 'Lab 2 (Conceptual)', due: null, source: 'website', html_url: '' },
    ],
  });
  const put = async body => {
    const res = makeRes();
    await handler({ method: 'PUT', body: { course_id: 'cs10', ...body } }, res, { verifyUserAuth: authorized, getDb: () => db });
    return res;
  };

  const edited = await put({
    action: 'update_assignment', assignment_id: '1#v1', assignment_name: 'Lab 2 Conceptual', due: '2026-09-11', resources: [],
  });
  assert.equal(edited.statusCode, 200, JSON.stringify(edited.body));
  assert.deepEqual(
    db._docs.get(key).merged_versions.map(version => [version.assignment_name, version.due]),
    [['Lab 2 (Code)', '2026-09-10'], ['Lab 2 Conceptual', '2026-09-11']],
  );
  // The merged item itself is untouched.
  assert.equal(db._docs.get(key).assignment_name, 'Lab 2');

  const removed = await put({ action: 'remove_assignment', assignment_id: '1#v0' });
  assert.equal(removed.statusCode, 200, JSON.stringify(removed.body));
  assert.deepEqual(db._docs.get(key).merged_versions.map(version => version.assignment_name), ['Lab 2 Conceptual']);
  assert.equal((await put({ action: 'remove_assignment', assignment_id: '1#v5' })).statusCode, 404);
});

test('a new course lists every part of a project, each with where its dates were found', async () => {
  const db = makeDb();
  const call = async (method, body) => {
    const res = makeRes();
    await handler({ method, body, query: {} }, res, {
      verifyUserAuth: authorized, getDb: () => db, importRoster: async id => ({ course_id: id, students: [] }),
      importCourse: async () => ({ course_id: '9', course_url: 'https://www.gradescope.com/courses/9', assignments: [
        { id: '1', title: 'Project 4: Artifact', due: '2026-11-13T23:59:00-08:00', html_url: '' },
        { id: '2', title: 'Postterm 3: with Snap!', due: '2050-11-05T23:59:00-07:00', html_url: '' },
      ] }),
      importCourseWebsite: async url => ({ course_url: url, website_term: 'Fall 2026', pages_crawled: 3, candidates_reviewed: 4, assignments: [
        ['a', 'Project 4 Research Document', '2026-10-28'], ['b', 'Project 4 Artifact', '2026-11-13'],
        ['c', 'Project 4 Peer Comments', '2026-11-20'], ['d', 'Postterm 3', '2026-12-13'],
      ].map(([id, title, due]) => ({
        id: id.repeat(32), title, due, source: 'website', html_url: 'https://cs.example.edu/', resources: [],
        due_source: { page: 'Projects', url: 'https://cs.example.edu/projects/', text: `${title} | ${due}` },
      })) }),
    });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    return res.body;
  };
  const { course: { course_id } } = await call('POST', {
    course_name: 'CS 10', term: 'Fall 2026', course_website_url: 'https://cs.example.edu/', gradescope_url: '9',
  });
  const review = async () => (await call('GET')).courses[0].pending_assignments;
  const found = item => (item.due_source || item.merged_versions?.find(version => version.due_source)?.due_source)?.text;
  assert.deepEqual((await review()).map(item => [item.assignment_name, String(item.due).slice(0, 10), found(item)]).sort(), [
    ['Postterm 3: with Snap!', '2026-12-13', 'Postterm 3 | 2026-12-13'], // Gradescope's 2050 is a placeholder
    ['Project 4 Peer Comments', '2026-11-20', 'Project 4 Peer Comments | 2026-11-20'],
    ['Project 4 Research Document', '2026-10-28', 'Project 4 Research Document | 2026-10-28'],
    ['Project 4: Artifact', '2026-11-13', 'Project 4 Artifact | 2026-11-13'],
  ]);

  // A date the instructor picks is not from that page any more; a new name or time changes nothing.
  const edit = (assignment_id, assignment_name, due) =>
    call('PUT', { action: 'update_assignment', course_id, assignment_id, assignment_name, due, resources: [] });
  const comments = 'c'.repeat(32);
  const source = async () => (await review()).find(item => item.assignment_id === comments).due_source?.page;
  await edit(comments, 'Peer Comments', '2026-11-20T17:00');
  assert.equal(await source(), 'Projects');
  await edit(comments, 'Peer Comments', '2026-11-21');
  assert.equal(await source(), undefined);
});

test('items merged under the old date rule switch to the new one, and editing clears notes', async () => {
  const db = makeDb();
  db._docs.set('instructor_courses/uid-1__cs10', {
    owner_uid: 'uid-1', course_id: 'cs10', course_name: 'CS 10', status: 'pending_review',
  });
  const key = 'instructor_course_assignment_reviews/uid-1__cs10__1';
  db._docs.set(key, {
    owner_uid: 'uid-1', course_id: 'cs10', assignment_id: '1', assignment_name: 'Lab 2', due: '2026-09-10',
    source: 'gradescope', html_url: '', resources: [],
    review_reasons: ['Versions are due on different days (2026-09-10, 2026-09-12). Check the date.'],
    merged_versions: [
      { assignment_name: 'Lab 2 (Code)', due: '2026-09-10', source: 'gradescope', html_url: '' },
      { assignment_name: 'Lab 2 (OOP)', due: '2026-09-12', source: 'gradescope', html_url: '' },
    ],
  });
  const list = async () => {
    const res = makeRes();
    await handler({ method: 'GET' }, res, { verifyUserAuth: authorized, getDb: () => db });
    return res.body.courses[0].pending_assignments[0];
  };
  const before = await list();
  assert.equal(before.due, null);
  assert.deepEqual(before.review_reasons, [
    'Versions are due on different days. Use Edit to choose the due date.',
  ]);
  assert.equal(db._docs.get(key).due, null);

  const res = makeRes();
  await handler(
    { method: 'PUT', body: { action: 'update_assignment', course_id: 'cs10', assignment_id: '1', assignment_name: 'Lab 2', due: '2026-09-12', resources: [] } },
    res,
    { verifyUserAuth: authorized, getDb: () => db },
  );
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const after = await list();
  assert.equal(after.due, '2026-09-12');
  assert.deepEqual(after.review_reasons, []);
});

test('items combined under the old "Combines" note list their versions when listed', async () => {
  const db = makeDb();
  db._docs.set('instructor_courses/uid-1__cs61a', {
    owner_uid: 'uid-1', course_id: 'cs61a', course_name: 'CS 61A', status: 'pending_review',
  });
  const key = 'instructor_course_assignment_reviews/uid-1__cs61a__201';
  db._docs.set(key, {
    owner_uid: 'uid-1', course_id: 'cs61a', assignment_id: '201', assignment_name: 'Optional Lab 1',
    due: '2026-09-10', source: 'gradescope', html_url: 'https://www.gradescope.com/x', resources: [], review_reasons: [],
    source_ids: ['201', '202', 'w1'],
    combined_titles: [
      'Optional Lab 1: Linear Recursion in Python (Conceptual)',
      'Optional Lab 1: Linear Recursion in Python (Code)',
    ],
  });
  const res = makeRes();
  await handler({ method: 'GET' }, res, { verifyUserAuth: authorized, getDb: () => db });
  const item = res.body.courses[0].pending_assignments[0];
  assert.deepEqual(item.merged_versions.map(version => [version.assignment_name, version.due]), [
    ['Optional Lab 1: Linear Recursion in Python (Conceptual)', '2026-09-10'],
    ['Optional Lab 1: Linear Recursion in Python (Code)', '2026-09-10'],
  ]);
  assert.equal(db._docs.get(key).merged_versions.length, 2);
});

test('a published instructor course reaches its students through the existing records', async () => {
  const { syncStudentCourseFromRoster } = await import('../students/syncCourse.js');
  const { getStudentDeadlines } = await import('../deadlines/get.js');
  const db = makeDb();
  // A student in a sheet-run course keeps it and gets this course too.
  db._docs.set('class_roster/other@berkeley.edu', { name: 'Other', email: 'other@berkeley.edu', course_code: 'CS61A' });
  db._docs.set('students/Ana@berkeley.edu', { email: 'Ana@berkeley.edu', course_code: 'CS61A' });
  const deps = {
    verifyUserAuth: authorized,
    getDb: () => db,
    importCourse: async id => ({
      course_id: id,
      course_url: `https://www.gradescope.com/courses/${id}`,
      assignments: [
        { id: '1', title: 'Homework 1', due: '2026-09-08' },
        { id: '2', title: 'Lab 1', due: '2026-09-03T06:59:00Z' },
      ],
    }),
    importRoster: async id => ({
      course_id: id,
      students: [
        { name: 'Ana Lee', email: 'Ana@berkeley.edu' },
        { name: 'Other', email: 'other@berkeley.edu' },
      ],
    }),
  };

  const createRes = makeRes();
  await handler({ method: 'POST', body: { course_name: 'CS 70: Discrete Math', term: 'Fall 2026', gradescope_url: '555' } }, createRes, deps);
  assert.equal(createRes.statusCode, 200);
  const courseId = createRes.body.course.course_id;
  // Nothing reaches students while the course is still in review.
  assert.equal([...db._docs.keys()].some(key => key.startsWith('deadlines/')), false);

  const finalizeRes = makeRes();
  await handler({
    method: 'PUT',
    body: { action: 'finalize', course_id: courseId, approved_assignment_ids: ['1', '2'] },
  }, finalizeRes, deps);
  assert.equal(finalizeRes.statusCode, 200);
  assert.equal(finalizeRes.body.course.course_code, 'CS70-FA26');
  // Both students are on the roster; only Ana has an AutoRemind account.
  assert.deepEqual(finalizeRes.body.roster, { students: 2, with_accounts: 1, added: 2, removed: 0, submissions: 0 });

  // The same records a hand-set-up course has.
  const homework = db._docs.get('deadlines/CS70-FA26__Homework_1');
  assert.deepEqual({ ...homework, updated_at: undefined }, {
    course_code: 'CS70-FA26',
    assignment_code: 'Homework 1',
    assignment_name: 'Homework 1',
    due: '2026-09-08T23:59:59',
    release: null,
    release_notice: null,
    updated_at: undefined,
  });
  assert.equal(db._docs.get('deadlines/CS70-FA26__Lab_1').due, '2026-09-02T23:59:00');
  assert.deepEqual(db._docs.get('class_roster/ana@berkeley.edu').course_codes, ['CS70-FA26']);
  assert.equal(db._docs.get('class_roster/ana@berkeley.edu').course_code, 'CS70-FA26');
  assert.deepEqual(db._docs.get('class_roster/other@berkeley.edu').course_codes, ['CS61A', 'CS70-FA26']);
  assert.equal(db._docs.get('class_roster/other@berkeley.edu').course_code, 'CS61A', 'legacy course stays put');

  // The existing student code moves the student into the course and shows its deadlines.
  const synced = await syncStudentCourseFromRoster(db, 'Ana@berkeley.edu');
  assert.equal(synced.courseCode, 'CS70-FA26');
  assert.deepEqual(synced.courseCodes, ['CS70-FA26']);
  const shown = await getStudentDeadlines(db, 'Ana@berkeley.edu');
  assert.deepEqual(shown.data.map(item => item.assignment_name), ['Lab 1', 'Homework 1']);

  // Edits and removals reach students too.
  const editRes = makeRes();
  await handler({
    method: 'PUT',
    body: { action: 'update_assignment', course_id: courseId, assignment_id: '1', assignment_name: 'Homework 1', due: '2026-09-10' },
  }, editRes, deps);
  assert.equal(editRes.statusCode, 200);
  assert.equal(db._docs.get('deadlines/CS70-FA26__Homework_1').due, '2026-09-10T23:59:59');
  const removeRes = makeRes();
  await handler({ method: 'PUT', body: { action: 'remove_assignment', course_id: courseId, assignment_id: '2' } }, removeRes, deps);
  assert.equal(removeRes.statusCode, 200);
  assert.equal(db._docs.has('deadlines/CS70-FA26__Lab_1'), false);

  // Deleting the course takes it back out of the student records only.
  const deleteRes = makeRes();
  await handler({ method: 'DELETE', body: { course_id: courseId } }, deleteRes, deps);
  assert.equal(deleteRes.statusCode, 200);
  assert.equal([...db._docs.keys()].some(key => key.startsWith('deadlines/CS70-FA26')), false);
  assert.equal(db._docs.has('class_roster/ana@berkeley.edu'), false, 'only course gone: roster entry deleted');
  assert.deepEqual(db._docs.get('class_roster/other@berkeley.edu').course_codes, ['CS61A'], 'other course kept');
  assert.equal(db._docs.get('class_roster/other@berkeley.edu').course_code, 'CS61A');
  assert.deepEqual(db._docs.get('class_roster/other@berkeley.edu').course_codes, ['CS61A']);
  // Ana's account no longer lists the deleted course.
  assert.deepEqual(db._docs.get('students/Ana@berkeley.edu').course_codes, []);
});

test('dropping or deleting an instructor course never touches a student\'s other courses', async () => {
  const { syncCourseRoster, removeCourseFromStudents } = await import('./studentRecords.js');
  const db = makeDb();
  const seed = (email, codes, extra = {}) => {
    db._docs.set(`class_roster/${email}`, { name: email, email, course_code: codes[0], course_codes: codes });
    db._docs.set(`students/${email}`, { email, course_code: codes[0], course_codes: codes, ...extra });
  };
  seed('both@b.edu', ['CS61A', 'CS70-FA26']);
  seed('first@b.edu', ['CS70-FA26', 'CS61C'], { category_prefs: { homework: false, exam: true } });
  seed('only@b.edu', ['CS70-FA26']);
  seed('pinned@b.edu', ['CS70-FA26'], { course_code_pinned: true });
  seed('stays@b.edu', ['CS61C', 'CS70-FA26']);
  seed('unrelated@b.edu', ['CS61A']);

  const summary = await syncCourseRoster(db, 'CS70-FA26', [{ name: 'Stays', email: 'stays@b.edu' }]);
  assert.equal(summary.removed, 4);
  assert.equal(summary.added, 0);
  const codes = key => db._docs.get(key)?.course_codes;
  assert.deepEqual(codes('class_roster/both@b.edu'), ['CS61A']);
  assert.deepEqual(codes('students/both@b.edu'), ['CS61A']);
  // The single legacy course moves to one they still have, with its types.
  assert.equal(db._docs.get('class_roster/first@b.edu').course_code, 'CS61C');
  assert.equal(db._docs.get('students/first@b.edu').course_code, 'CS61C');
  assert.deepEqual(db._docs.get('students/first@b.edu').category_prefs, { lab: true, homework: false, project: true });
  // No course left: off the roster, and no more reminders for it.
  assert.equal(db._docs.has('class_roster/only@b.edu'), false);
  assert.deepEqual(codes('students/only@b.edu'), []);
  assert.deepEqual(codes('students/pinned@b.edu'), ['CS70-FA26']);
  assert.deepEqual(codes('class_roster/stays@b.edu'), ['CS61C', 'CS70-FA26']);

  await removeCourseFromStudents(db, 'CS70-FA26');
  assert.deepEqual(codes('class_roster/stays@b.edu'), ['CS61C']);
  assert.deepEqual(codes('students/stays@b.edu'), ['CS61C']);
  assert.deepEqual(codes('class_roster/unrelated@b.edu'), ['CS61A']);
});

test('a Gradescope course already set up in AutoRemind cannot be created again', async () => {
  const db = makeDb();
  const res = makeRes();
  await handler({ method: 'POST', body: { course_name: 'CS 61A', term: 'Fall 2026', gradescope_url: '1370542' } }, res, {
    verifyUserAuth: authorized,
    getDb: () => db,
    importCourse: async () => { throw new Error('should not import'); },
  });
  assert.equal(res.statusCode, 409);
});

test('a roster the shared account cannot read does not undo publishing', async () => {
  const db = makeDb();
  const deps = {
    verifyUserAuth: authorized,
    getDb: () => db,
    importCourse: async id => ({ course_id: id, course_url: '', assignments: [{ id: '1', title: 'Quiz 1', due: '2026-09-08' }] }),
    importRoster: async () => { throw new Error('GRADESCOPE_ROSTER_ERROR: no access'); },
  };
  const createRes = makeRes();
  await handler({ method: 'POST', body: { course_name: 'Data 8', term: 'Fall 2026', gradescope_url: '777' } }, createRes, deps);
  const finalizeRes = makeRes();
  await handler({
    method: 'PUT',
    body: { action: 'finalize', course_id: createRes.body.course.course_id, approved_assignment_ids: ['1'] },
  }, finalizeRes, deps);
  assert.equal(finalizeRes.statusCode, 200);
  assert.match(finalizeRes.body.roster.error, /as a TA/);
  assert.equal(db._docs.get('deadlines/DATA8-FA26__Quiz_1').due, '2026-09-08T23:59:59');
});

test('students who submitted on Gradescope get no more reminders for that assignment', async () => {
  const db = makeDb();
  const askedFor = [];
  // Due dates far ahead, so the items are still upcoming whenever the test runs.
  const deps = {
    verifyUserAuth: authorized,
    getDb: () => db,
    importCourse: async id => ({
      course_id: id,
      course_url: '',
      assignments: [
        { id: '11', title: 'Homework 1', due: '2099-09-08' },
        { id: '12', title: 'Homework 2', due: '2099-09-15' },
      ],
    }),
    importRoster: async (id, assignmentIds) => {
      askedFor.push(...assignmentIds);
      return {
        course_id: id,
        students: [
          { name: 'Ana Lee', email: 'Ana@berkeley.edu' },
          { name: 'Bo Kim', email: 'bo@berkeley.edu' },
          { name: 'Cy', email: 'cy@berkeley.edu' },
        ],
        submissions: [
          { assignment_id: '11', email: 'Ana@berkeley.edu', name: 'Ana Lee', sid: '1', status: 'Ungraded' },
          { assignment_id: '11', email: 'bo@berkeley.edu', name: 'Bo Kim', sid: null, status: 'Missing' },
          // Also in another course: written for this course too.
          { assignment_id: '11', email: 'cy@berkeley.edu', name: 'Cy', sid: null, status: 'Graded' },
        ],
      };
    },
  };
  db._docs.set('class_roster/cy@berkeley.edu', { name: 'Cy', email: 'cy@berkeley.edu', course_code: 'CS61A' });
  const createRes = makeRes();
  await handler({ method: 'POST', body: { course_name: 'EECS 16A', term: 'Fall 2099', gradescope_url: '888' } }, createRes, deps);
  const courseId = createRes.body.course.course_id;
  const finalizeRes = makeRes();
  await handler({ method: 'PUT', body: { action: 'finalize', course_id: courseId, approved_assignment_ids: ['11', '12'] } }, finalizeRes, deps);
  assert.equal(finalizeRes.statusCode, 200);
  assert.deepEqual(askedFor.sort(), ['11', '12']);
  assert.equal(finalizeRes.body.roster.submissions, 3);
  assert.deepEqual(db._docs.get('class_roster/cy@berkeley.edu').course_codes, ['CS61A', 'EECS16A-FA99']);

  // The records the reminder job reads: (email, assignment name) -> status.
  const submissions = [...db._docs.entries()].filter(([key]) => key.startsWith('assignment_submissions/'));
  assert.deepEqual(
    submissions.map(([, record]) => [record.email, record.assignment_name, record.status, record.course_code]).sort(),
    [
      ['Ana@berkeley.edu', 'Homework 1', 'Ungraded', 'EECS16A-FA99'],
      ['bo@berkeley.edu', 'Homework 1', 'Missing', 'EECS16A-FA99'],
      ['cy@berkeley.edu', 'Homework 1', 'Graded', 'EECS16A-FA99'],
    ],
  );

  // Deleting the course removes its submission records too.
  const deleteRes = makeRes();
  await handler({ method: 'DELETE', body: { course_id: courseId } }, deleteRes, deps);
  assert.equal([...db._docs.keys()].some(key => key.startsWith('assignment_submissions/')), false);
});

test('each published item keeps its type, and students see the course\'s types', async () => {
  const { loadCourse, publicCourseConfig, registerCourse, getCourse } = await import('../../shared/courses.js');
  const db = makeDb();
  const deps = {
    verifyUserAuth: authorized,
    getDb: () => db,
    importCourse: async id => ({
      course_id: id,
      course_url: '',
      assignments: [
        { id: '21', title: 'Problem Set 1', due: '2099-09-08' },
        { id: '22', title: 'Final Exam', due: '2099-12-15' },
      ],
    }),
    importCourseWebsite: async url => ({
      course_url: url,
      pages_crawled: 1,
      pages_skipped: 0,
      candidates_reviewed: 1,
      // The website reader judged this one a project from the page.
      assignments: [{ id: 'f'.repeat(32), title: 'Robot Arena', due: '2099-10-23', html_url: url, source: 'website', resources: [], type: 'project' }],
    }),
  };
  const createRes = makeRes();
  await handler({
    method: 'POST',
    body: { course_name: 'CS 188', term: 'Fall 2099', gradescope_url: '999', course_website_url: 'https://cs188.example.edu/' },
  }, createRes, deps);
  assert.equal(createRes.statusCode, 200);
  const pending = createRes.body.course.pending_assignments;
  assert.deepEqual(
    pending.map(item => [item.assignment_name, item.category]).sort(),
    [['Final Exam', 'exam'], ['Problem Set 1', 'homework'], ['Robot Arena', 'project']],
  );
  const courseId = createRes.body.course.course_id;
  const finalizeRes = makeRes();
  await handler({
    method: 'PUT',
    body: { action: 'finalize', course_id: courseId, approved_assignment_ids: pending.map(item => item.assignment_id) },
  }, finalizeRes, deps);
  assert.equal(finalizeRes.statusCode, 200);

  // The course is saved like a courses.json entry, with ids shared with CS61A/CS10/CS61C.
  const config = db._docs.get('course_configs/CS188-FA99');
  assert.deepEqual(config.categories.map(category => category.id), ['homework', 'project', 'exam']);
  assert.deepEqual(config.matchers.find(matcher => matcher.category === 'project'),
    { category: 'project', match: 'exact', patterns: ['robot arena'] });

  // The instructor changes a type; the course follows.
  const editRes = makeRes();
  await handler({
    method: 'PUT',
    body: { action: 'update_assignment', course_id: courseId, assignment_id: '22', assignment_name: 'Final Exam', due: '2099-12-15', category: 'midterm' },
  }, editRes, deps);
  assert.equal(editRes.statusCode, 200);
  assert.deepEqual(db._docs.get('course_configs/CS188-FA99').categories.map(category => category.id), ['homework', 'project', 'midterm']);

  // A student's dashboard reads the course's types (another server instance loads them from Firestore).
  registerCourse('CS188-FA99', null);
  assert.equal(getCourse('CS188-FA99'), null);
  await loadCourse(db, 'CS188-FA99');
  assert.deepEqual(publicCourseConfig('CS188-FA99').categories.map(category => category.label), ['Homework', 'Projects', 'Midterms']);
  registerCourse('CS188-FA99', null);
});

test('course codes are never shared, even when courses are published at the same moment', async () => {
  const { ensureCourseCode } = await import('./studentRecords.js');
  const db = makeDb();
  const courseDoc = (id, name) => {
    db._docs.set(`instructor_courses/${id}`, { course_name: name, course_id: id, owner_uid: 'uid-1' });
    return { id, data: () => db._docs.get(`instructor_courses/${id}`) };
  };

  // Two "CS 70" courses at once get different codes.
  const [first, second] = await Promise.all([
    ensureCourseCode(db, courseDoc('a', 'CS 70')),
    ensureCourseCode(db, courseDoc('b', 'CS 70: Discrete Math')),
  ]);
  assert.deepEqual([first, second].sort(), ['CS70', 'CS70-2']);

  // One course published twice at once settles on one code.
  const same = courseDoc('c', 'Data 100');
  const [x, y] = await Promise.all([ensureCourseCode(db, same), ensureCourseCode(db, same)]);
  assert.equal(x, 'DATA100');
  assert.equal(y, 'DATA100');

  // A code only a student still carries is not reused; nor is a courses.json code.
  db._docs.set('students/old@berkeley.edu', { course_code: 'EE16A' });
  assert.equal(await ensureCourseCode(db, courseDoc('d', 'EE 16A')), 'EE16A-2');
  assert.equal(await ensureCourseCode(db, courseDoc('e', 'CS 61A')), 'CS61A-2');
  // Also when it is only in a student's list, or is the key bCourses settings use.
  db._docs.set('students/two@berkeley.edu', { course_code: 'CS61A', course_codes: ['CS61A', 'EE16B'] });
  assert.equal(await ensureCourseCode(db, courseDoc('g', 'EE 16B')), 'EE16B-2');
  assert.equal(await ensureCourseCode(db, courseDoc('h', 'bCourses')), 'BCOURSES-2');

  // A code that was claimed moments ago isn't handed out, even while its course isn't there.
  db._docs.delete('instructor_courses/a');
  db._docs.delete('instructor_courses/b');
  const again = await ensureCourseCode(db, courseDoc('f', 'CS 70'));
  assert.equal(again, 'CS70-3');

  // Once given, a course keeps its code even if renamed.
  db._docs.set('instructor_courses/f', { ...db._docs.get('instructor_courses/f'), course_name: 'Math 54' });
  assert.equal(await ensureCourseCode(db, { id: 'f', data: () => db._docs.get('instructor_courses/f') }), 'CS70-3');
});

test('instructors may choose the course code when creating a course, but never a used one', async () => {
  const db = makeDb();
  const deps = {
    verifyUserAuth: authorized,
    getDb: () => db,
    importCourse: async id => ({ course_id: id, course_url: '', assignments: [] }),
  };
  const call = async body => {
    const res = makeRes();
    await handler({ method: body.action ? 'PUT' : 'POST', body }, res, deps);
    return res;
  };

  // The form's suggestion comes from the name.
  assert.equal((await call({ action: 'course_code_status', course_name: 'CS 70: Discrete Math' })).body.suggested, 'CS70');

  // Left blank, the course gets the suggestion; typed, it gets the instructor's (tidied).
  const auto = await call({ course_name: 'CS 70', term: 'Fall 2099' });
  assert.equal(auto.statusCode, 200);
  assert.equal(auto.body.course.course_code, 'CS70-FA99');
  const typed = await call({ course_name: 'Discrete Math', term: 'Fall 2099', course_code: ' cs 70a ' });
  assert.equal(typed.body.course.course_code, 'CS70A');

  // A used code, or one from courses.json, is refused before anything is imported.
  for (const code of ['cs70-fa99', 'CS61A']) {
    const taken = await call({ course_name: 'Another', term: 'Fall 2099', course_code: code, gradescope_url: '5' });
    assert.equal(taken.statusCode, 409, code);
    assert.match(taken.body.error, /already used by another course/);
  }
  assert.equal((await call({ action: 'course_code_status', course_code: 'CS70-FA99' })).body.available, false);
  assert.equal((await call({ action: 'course_code_status', course_code: 'CS71' })).body.available, true);
  // The suggestion adds the term, and skips taken codes.
  assert.equal((await call({ action: 'course_code_status', course_name: 'CS 70', term: 'Spring 2027' })).body.suggested, 'CS70-SP27');
  assert.equal((await call({ action: 'course_code_status', course_name: 'CS 70', term: 'Fall 2099' })).body.suggested, 'CS70-FA99-2');

  // Badly formed codes are refused.
  for (const code of ['7', 'C', 'CS 70!', 'A'.repeat(21), 'CS-']) {
    const bad = await call({ course_name: 'Another', term: '', course_code: code });
    assert.equal(bad.statusCode, 400, code);
  }

  // Two courses asking for the same free code at once: exactly one gets it.
  const results = await Promise.all([
    call({ course_name: 'Twin A', term: '', course_code: 'TWIN1' }),
    call({ course_name: 'Twin B', term: '', course_code: 'TWIN1' }),
  ]);
  assert.deepEqual(results.map(res => res.statusCode).sort(), [200, 409]);

  // The code can't be changed by editing the course.
  const courseId = typed.body.course.course_id;
  const edit = makeRes();
  await handler({ method: 'PUT', body: { course_id: courseId, course_name: 'Renamed', term: '', course_code: 'NEW1' } }, edit, deps);
  assert.equal(edit.statusCode, 200);
  assert.equal(db._docs.get(`instructor_courses/uid-1__${courseId}`).course_code, 'CS70A');
});

test('the daily roster job refreshes students and submissions, never assignments', async () => {
  const { syncAllRosters } = await import('../../jobs/syncInstructorRosters.js');
  const db = makeDb();
  const gradescope = {
    '601': ['Homework 1'],
    '602': ['Lab 1'],
    '603': ['Quiz 1'],
  };
  const deps = {
    verifyUserAuth: authorized,
    getDb: () => db,
    importCourse: async id => ({
      course_id: id,
      course_url: '',
      assignments: gradescope[id].map((title, index) => ({ id: `${id}${index}`, title, due: '2099-09-08' })),
    }),
  };
  const publish = async (name, gradescopeId) => {
    const createRes = makeRes();
    await handler({ method: 'POST', body: { course_name: name, term: 'Fall 2099', gradescope_url: gradescopeId } }, createRes, deps);
    const courseId = createRes.body.course.course_id;
    await handler({
      method: 'PUT',
      body: { action: 'finalize', course_id: courseId, approved_assignment_ids: [`${gradescopeId}0`] },
    }, makeRes(), deps);
    return courseId;
  };
  await publish('Math 1A', '601');
  await publish('Math 1B', '602');
  const archivedId = await publish('Math 1C', '603');
  await handler({ method: 'PUT', body: { action: 'archive', course_id: archivedId } }, makeRes(), deps);

  // Overnight in Gradescope: Math 1A gains Cy and loses Ana; Bo submits Homework 1.
  const rosters = {
    '601': {
      students: [{ name: 'Bo Kim', email: 'bo@berkeley.edu' }, { name: 'Cy Wu', email: 'cy@berkeley.edu' }],
      submissions: [
        { assignment_id: '6010', email: 'bo@berkeley.edu', name: 'Bo Kim', status: 'Ungraded' },
        { assignment_id: '6010', email: 'cy@berkeley.edu', name: 'Cy Wu', status: 'Missing' },
      ],
    },
  };
  db._docs.set('class_roster/ana@berkeley.edu', { name: 'Ana', email: 'ana@berkeley.edu', course_code: 'MATH1A-FA99' });
  const asked = [];
  const importRoster = async (id, assignmentIds) => {
    asked.push(id);
    if (!rosters[id]) throw new Error('GRADESCOPE_ROSTER_ERROR: not a TA');
    return { course_id: id, ...rosters[id] };
  };
  const assignmentsBefore = [...db._docs.keys()].filter(key => key.startsWith('instructor_course_assignments/')).sort();

  // A dry run reads and writes nothing.
  const dry = await syncAllRosters(db, { apply: false, importRoster, log: () => {} });
  assert.deepEqual([asked, dry], [[], { synced: [], failed: [] }]);

  const { synced, failed } = await syncAllRosters(db, { apply: true, importRoster, log: () => {} });
  // Archived Math 1C is skipped; Math 1B failing doesn't stop Math 1A.
  assert.deepEqual(asked.sort(), ['601', '602']);
  assert.equal(synced.length, 1);
  assert.equal(failed.length, 1);
  assert.equal(db._docs.get('class_roster/cy@berkeley.edu').course_code, 'MATH1A-FA99');
  assert.equal(db._docs.has('class_roster/ana@berkeley.edu'), false);
  assert.equal(db._docs.get('assignment_submissions/MATH1A-FA99__Homework_1__bo@berkeley.edu').status, 'Ungraded');
  // Assignments are left to the professor.
  assert.deepEqual([...db._docs.keys()].filter(key => key.startsWith('instructor_course_assignments/')).sort(), assignmentsBefore);
});

test('a self-selected instructor not on INSTRUCTOR_EMAILS is refused on every request', async () => {
  // The saved role says instructor, but the account was never approved.
  const db = makeDb('instructor');
  const notListed = async () => ({ authorized: true, uid: 'uid-1', email: 'someone@berkeley.edu', email_verified: true });
  const unverified = async () => ({ authorized: true, uid: 'uid-1', email: 'instructor1@berkeley.edu', email_verified: false });
  let gradescopeCalls = 0;
  const importCourse = async id => {
    gradescopeCalls += 1;
    return { course_id: id, assignments: [] };
  };
  for (const verifyUserAuth of [notListed, unverified]) {
    for (const req of [
      { method: 'GET' },
      { method: 'POST', body: { course_name: 'CS 70', gradescope_url: '4242' } },
      { method: 'PUT', body: { action: 'sync_roster', course_id: 'course-x' } },
      { method: 'DELETE', body: { course_id: 'course-x' } },
    ]) {
      const res = makeRes();
      await handler(req, res, { verifyUserAuth, getDb: () => db, importCourse });
      assert.equal(res.statusCode, 403, `${req.method} ${req.body?.action || ''}`);
    }
  }
  // Nothing was imported, so the Gradescope ID was never claimed.
  assert.equal(gradescopeCalls, 0);
  assert.equal(db._docs.has('gradescope_course_ids/4242'), false);
});

/** A published course with one Gradescope project and one homework. */
async function publishedCourse(db) {
  const deps = {
    verifyUserAuth: authorized,
    getDb: () => db,
    importCourse: async id => ({
      course_id: id,
      course_url: '',
      assignments: [
        { id: '1', title: 'Project 1', due: '2099-10-20T17:00:00-07:00', release: '2099-10-01T09:00:00-07:00' },
        { id: '2', title: 'Homework 1', due: '2099-09-08' },
      ],
    }),
  };
  const call = async body => {
    const res = makeRes();
    await handler({ method: body.action || body.course_id ? 'PUT' : 'POST', body }, res, deps);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    return res.body;
  };
  const { course } = await call({ course_name: 'CS 12', term: 'Fall 2099', gradescope_url: '4321' });
  await call({ action: 'finalize', course_id: course.course_id, approved_assignment_ids: ['1', '2'] });
  return { call, deps, courseId: course.course_id, code: course.course_code };
}

test('due times and release dates reach students, and editing keeps or changes the time', async () => {
  const db = makeDb();
  const { call, deps, courseId, code } = await publishedCourse(db);
  const project = () => db._docs.get(`deadlines/${code}__Project_1`);
  assert.equal(project().due, '2099-10-20T17:00:00');
  assert.equal(project().release, '2099-10-01T09:00:00');
  assert.equal(db._docs.get(`deadlines/${code}__Homework_1`).due, '2099-09-08T23:59:59');

  const edit = due => ({ action: 'update_assignment', course_id: courseId, assignment_id: '1', assignment_name: 'Project 1', due });
  await call(edit('2099-10-21T09:30'));
  assert.equal(project().due, '2099-10-21T09:30:00');
  assert.equal(project().release, '2099-10-01T09:00:00');
  await call(edit('2099-10-21T23:59'));
  assert.equal(project().due, '2099-10-21T23:59:59');
  for (const bad of ['2099-10-21T25:00', '2099-10-21T9:30', 'tomorrow', '']) {
    const res = makeRes();
    await handler({ method: 'PUT', body: edit(bad) }, res, deps);
    assert.equal(res.statusCode, 400, bad);
  }
});

test('release and early project reminders are off until switched on per course', async () => {
  const db = makeDb();
  const { call, courseId, code } = await publishedCourse(db);
  const enabled = () => {
    const { features } = db._docs.get(`course_configs/${code}`);
    return [features.release_reminder.enabled, features.project_early_reminder.enabled];
  };
  assert.deepEqual(enabled(), [false, false]);
  const course = { course_id: courseId, course_name: 'CS 12', term: 'Fall 2099' };
  await call({ ...course, release_reminder: true });
  assert.deepEqual(enabled(), [true, false]);
  await call({ ...course, project_early_reminder: true });
  assert.deepEqual(enabled(), [true, true], 'a switch left out of the request keeps its setting');
  await call({ ...course, release_reminder: false, project_early_reminder: false });
  assert.deepEqual(enabled(), [false, false]);
  await call({ ...course, release_reminder: true, project_early_reminder: true });
  assert.deepEqual(enabled(), [true, true]);
  // No projects left: the early option has nothing to act on, so students don't see it.
  await call({ action: 'update_assignment_type', course_id: courseId, assignment_id: '1', category: 'homework' });
  assert.deepEqual(enabled(), [true, false]);
});

test('changing a type from the list changes only the type, and keeps review warnings', async () => {
  const db = makeDb();
  const { call, deps, courseId, code } = await publishedCourse(db);
  await call({ action: 'update_assignment_type', course_id: courseId, assignment_id: '2', category: 'lab' });
  const published = db._docs.get(`instructor_course_assignments/uid-1__${courseId}__2`);
  assert.deepEqual([published.category, published.assignment_name, published.due], ['lab', 'Homework 1', '2099-09-08']);
  assert.ok(db._docs.get(`course_configs/${code}`).categories.some(category => category.id === 'lab'));

  const key = `instructor_course_assignment_reviews/uid-1__${courseId}__9`;
  db._docs.set(key, {
    owner_uid: 'uid-1', course_id: courseId, assignment_id: '9', assignment_name: 'Quiz 1', due: null, source: 'gradescope',
    review_reasons: ['Versions are due on different days. Use Edit to choose the due date.'],
    merged_versions: [{ assignment_name: 'Quiz 1', due: '2099-09-08', source: 'gradescope' }],
  });
  const review = { action: 'update_assignment_type', course_id: courseId, in_review: true };
  await call({ ...review, assignment_id: '9', category: 'exam' });
  await call({ ...review, assignment_id: '9#v0', category: 'project' });
  assert.equal(db._docs.get(key).category, 'exam');
  assert.equal(db._docs.get(key).review_reasons.length, 1);
  await call({ action: 'review_synced_assignments', course_id: courseId, approved_assignment_ids: ['9#v0'] });
  assert.equal(db._docs.get(`instructor_course_assignments/uid-1__${courseId}__9-v0`).category, 'project');

  const res = makeRes();
  await handler({ method: 'PUT', body: { ...review, assignment_id: '9', category: 'nonsense' } }, res, deps);
  assert.equal(res.statusCode, 400);
});

test('a course’s time zone decides when its deadlines are due, and changing it moves them', async () => {
  const db = makeDb();
  const { call, deps, courseId, code } = await publishedCourse(db);
  const deadline = name => db._docs.get(`deadlines/${code}__${name}`);
  assert.equal('time_zone' in deadline('Homework_1'), false);

  const course = { course_id: courseId, course_name: 'CS 12', term: 'Fall 2099' };
  const { course: saved } = await call({ ...course, timezone: 'America/New_York' });
  assert.equal(saved.timezone, 'America/New_York');
  // 11:59 PM in New York is 8:59 PM in Berkeley. Gradescope's own time is an exact moment, so it stays.
  assert.equal(deadline('Homework_1').due, '2099-09-08T20:59:59');
  assert.equal(deadline('Homework_1').time_zone, 'America/New_York');
  assert.equal(deadline('Project_1').due, '2099-10-20T17:00:00');
  assert.equal(deadline('Project_1').release.slice(0, 10), '2099-10-01');

  await call({ action: 'update_assignment', course_id: courseId, assignment_id: '1', assignment_name: 'Project 1', due: '2099-10-21T09:30' });
  assert.equal(deadline('Project_1').due, '2099-10-21T06:30:00');
  await call(course);
  assert.equal(deadline('Homework_1').time_zone, 'America/New_York', 'a request without a time zone keeps it');

  await call({ ...course, timezone: 'America/Los_Angeles' });
  assert.equal(deadline('Homework_1').due, '2099-09-08T23:59:59');
  assert.equal('time_zone' in deadline('Homework_1'), false);

  const res = makeRes();
  await handler({ method: 'PUT', body: { ...course, timezone: 'Mars/Base' } }, res, deps);
  assert.equal(res.statusCode, 400);
});

test('a new course keeps its time zone through review, and sources are matched by its days', async () => {
  const db = makeDb();
  const deps = {
    verifyUserAuth: authorized,
    getDb: () => db,
    // 10 PM in Berkeley on the 7th is already the 8th in New York, the day the website lists.
    importCourse: async id => ({
      course_id: id, course_url: '', assignments: [{ id: '1', title: 'Homework 1', due: '2099-09-07T22:00:00-07:00' }],
    }),
    importCourseWebsite: async url => ({
      course_url: url, pages_crawled: 1, pages_skipped: 0, candidates_reviewed: 1,
      assignments: [{ id: 'a'.repeat(32), title: 'Homework 1', due: '2099-09-08', source: 'website', html_url: url, resources: [] }],
    }),
  };
  const call = async (method, body) => {
    const res = makeRes();
    await handler({ method, body }, res, deps);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    return res.body.course;
  };
  const created = await call('POST', {
    course_name: 'CS 12', term: 'Fall 2099', timezone: 'America/New_York', gradescope_url: '4321', course_website_url: 'https://cs.example.edu/',
  });
  assert.equal(created.timezone, 'America/New_York');
  assert.equal(created.pending_assignments.length, 1);
  assert.deepEqual(created.pending_assignments[0].review_reasons || [], []);
  await call('PUT', { action: 'finalize', course_id: created.course_id, approved_assignment_ids: ['1'] });
  assert.equal(db._docs.get(`instructor_courses/uid-1__${created.course_id}`).timezone, 'America/New_York');
  assert.equal(db._docs.get(`deadlines/${created.course_code}__Homework_1`).time_zone, 'America/New_York');
});

test('one assignment can have its own time zone, and go back to its course’s', async () => {
  const db = makeDb();
  const { call, deps, courseId, code } = await publishedCourse(db);
  const deadline = name => db._docs.get(`deadlines/${code}__${name}`);
  const edit = extra => ({
    action: 'update_assignment', course_id: courseId, assignment_id: '2', assignment_name: 'Homework 1', due: '2099-09-08T23:59', ...extra,
  });
  await call(edit({ timezone: 'America/New_York' }));
  assert.deepEqual([deadline('Homework_1').due, deadline('Homework_1').time_zone], ['2099-09-08T20:59:59', 'America/New_York']);
  assert.equal('time_zone' in deadline('Project_1'), false, 'only that assignment changes');

  // It keeps its zone when the course's changes, and a Pacific one in such a course says so.
  const course = { course_id: courseId, course_name: 'CS 12', term: 'Fall 2099' };
  await call({ ...course, timezone: 'Europe/London' });
  assert.equal(deadline('Homework_1').time_zone, 'America/New_York');
  assert.equal(deadline('Project_1').time_zone, 'Europe/London');
  await call(edit({ timezone: 'America/Los_Angeles' }));
  assert.deepEqual([deadline('Homework_1').due, deadline('Homework_1').time_zone], ['2099-09-08T23:59:59', 'America/Los_Angeles']);

  await call(edit()); // a request without a time zone keeps it
  assert.equal(deadline('Homework_1').time_zone, 'America/Los_Angeles');
  await call(edit({ timezone: '' }));
  assert.deepEqual([deadline('Homework_1').due, deadline('Homework_1').time_zone], ['2099-09-08T15:59:59', 'Europe/London']);

  const res = makeRes();
  await handler({ method: 'PUT', body: edit({ timezone: 'Mars/Base' }) }, res, deps);
  assert.equal(res.statusCode, 400);
});

test('a time zone chosen during review is kept when the assignment is published', async () => {
  const db = makeDb();
  const { call, courseId, code } = await publishedCourse(db);
  for (const id of ['8', '9']) {
    db._docs.set(`instructor_course_assignment_reviews/uid-1__${courseId}__${id}`, {
      owner_uid: 'uid-1', course_id: courseId, assignment_id: id, assignment_name: `Quiz ${id}`, due: '2099-09-08', source: 'gradescope',
      review_reasons: [], merged_versions: [{ assignment_name: `Quiz ${id} (A)`, due: '2099-09-08', source: 'gradescope' }],
    });
  }
  const edit = { action: 'update_synced_assignment', course_id: courseId, due: '2099-09-08T23:59', timezone: 'America/New_York' };
  await call({ ...edit, assignment_id: '8', assignment_name: 'Quiz 8' });
  await call({ ...edit, assignment_id: '9#v0', assignment_name: 'Quiz 9A' });
  await call({ action: 'review_synced_assignments', course_id: courseId, approved_assignment_ids: ['8', '9#v0'] });
  assert.equal(db._docs.get(`deadlines/${code}__Quiz_8`).due, '2099-09-08T20:59:59');
  assert.equal(db._docs.get(`deadlines/${code}__Quiz_9A`).time_zone, 'America/New_York');

  await call({ action: 'add_assignment', course_id: courseId, assignment_name: 'Lab 5', due: '2099-09-09T23:59', timezone: 'America/New_York' });
  assert.equal(db._docs.get(`deadlines/${code}__Lab_5`).due, '2099-09-09T20:59:59');
});

test('reminder switches chosen while creating a course are kept when it is published', async () => {
  const db = makeDb();
  const deps = {
    verifyUserAuth: authorized,
    getDb: () => db,
    importCourse: async id => ({
      course_id: id, course_url: '', assignments: [{ id: '1', title: 'Project 1', due: '2099-10-20', release: '2099-10-01' }],
    }),
  };
  const call = async (method, body) => {
    const res = makeRes();
    await handler({ method, body }, res, deps);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    return res.body.course;
  };
  const course = await call('POST', {
    course_name: 'CS 12', term: 'Fall 2099', gradescope_url: '4321', release_reminder: false, project_early_reminder: true,
  });
  await call('PUT', { action: 'finalize', course_id: course.course_id, approved_assignment_ids: ['1'] });
  const { features } = db._docs.get(`course_configs/${course.course_code}`);
  assert.deepEqual([features.release_reminder.enabled, features.project_early_reminder.enabled], [false, true]);
});

test('release dates come only from the source the instructor picked, unless they typed one', async () => {
  const db = makeDb();
  const website = (n, title, extra) => ({
    id: String(n).repeat(32), title, due: '2099-10-20', source: 'website', html_url: 'https://cs.example.edu/', resources: [], ...extra,
  });
  const deps = {
    verifyUserAuth: authorized,
    getDb: () => db,
    importCourse: async id => ({
      course_id: id, course_url: '', assignments: [
        { id: '1', title: 'Homework 1', due: '2099-10-20', release: '2099-10-01' },
        { id: '2', title: 'Homework 2', due: '2099-10-20', release: '2099-10-02' },
      ],
    }),
    importCourseWebsite: async url => ({
      course_url: url, pages_crawled: 1, pages_skipped: 0, candidates_reviewed: 2,
      assignments: [website(1, 'Homework 1', { release: '2099-10-08' }), website(3, 'Homework 3', { release: '2099-10-09' })],
    }),
  };
  const call = async (method, body) => {
    const res = makeRes();
    await handler({ method, body }, res, deps);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    return res.body;
  };
  const form = { course_name: 'CS 12', term: 'Fall 2099' };
  const { course } = await call('POST', {
    ...form, release_source: 'website', gradescope_url: '4321', course_website_url: 'https://cs.example.edu/',
  });
  const ids = course.pending_assignments.map(item => item.assignment_id);
  await call('PUT', { action: 'finalize', course_id: course.course_id, approved_assignment_ids: ids });
  const released = () => [1, 2, 3].map(n =>
    db._docs.get(`deadlines/${course.course_code}__Homework_${n}`).release?.slice(0, 10) || null);
  const shown = async () => {
    const [listed] = (await call('GET')).courses;
    return [1, 2, 3].map(n => listed.assignments.find(item => item.assignment_name === `Homework ${n}`).release || null);
  };
  assert.deepEqual(released(), ['2099-10-08', null, '2099-10-09']);
  assert.deepEqual(await shown(), released(), 'instructors see what students get');

  await call('PUT', { ...form, course_id: course.course_id, release_source: 'gradescope' });
  assert.deepEqual(released(), ['2099-10-01', '2099-10-02', null]);
  assert.deepEqual(await shown(), released());

  const third = ids.find(id => id.startsWith('3'));
  await call('PUT', {
    action: 'update_assignment', course_id: course.course_id, assignment_id: third, assignment_name: 'Homework 3', due: '2099-10-20', release: '2099-10-11',
  });
  assert.deepEqual(released(), ['2099-10-01', '2099-10-02', '2099-10-11']);
  await call('PUT', { ...form, course_id: course.course_id, release_source: 'website' });
  assert.deepEqual(released(), ['2099-10-08', null, '2099-10-11'], 'a typed release date stays');
});

test('a suggested release date is used once the instructor publishes it, unless it was removed', async () => {
  const db = makeDb();
  const day = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  const item = (letter, title, extra) => ({
    id: letter.repeat(32), title, due: day(30), html_url: 'https://cs.example.edu/', source: 'website', resources: [], ...extra,
  });
  const suggest = date => ({ release_suggestion: { date, text: 'Fri 9/4 | Released' } });
  const call = async (method, body, website = {}) => {
    const res = makeRes();
    await handler({ method, body }, res, {
      verifyUserAuth: authorized, getDb: () => db,
      importCourseWebsite: async url => ({ ...await emptyWebsiteImport(url), assignments: website.items || [] }),
    });
    return res;
  };
  const create = items => call('POST', {
    course_name: 'CS 9', term: 'Fall 2026', course_website_url: 'https://cs.example.edu/', release_reminder: true,
  }, { items });
  for (const bad of [day(30), day(31), 'soon', undefined]) {
    assert.notEqual((await create([item('a', 'Project 1', suggest(bad))])).statusCode, 200, `refused: ${bad}`);
  }
  const made = await create([
    item('a', 'Project 1', suggest(day(10))), item('b', 'Project 2', suggest(day(11))), item('c', 'Project 3', suggest(day(12))),
  ]);
  assert.equal(made.statusCode, 200, JSON.stringify(made.body));
  const course_id = made.body.course.course_id;
  const answer = (letter, accept, release, in_review) => call('PUT', {
    action: 'answer_release_suggestion', course_id, assignment_id: letter.repeat(32), accept, release, in_review,
  });
  const listed = async list => Object.fromEntries((await call('GET')).body.courses[0][list]
    .map(a => [a.assignment_name, [a.release || null, a.release_suggestion?.date || null]]));

  assert.equal((await answer('a', true, day(9), true)).statusCode, 409, 'only the date that was shown');
  assert.equal((await answer('a', undefined, day(10), true)).statusCode, 400);
  assert.equal((await answer('a', true, day(10), true)).body.release, day(10));
  assert.equal((await answer('b', false, day(11), true)).body.release, null);
  assert.deepEqual(await listed('pending_assignments'), {
    'Project 1': [day(10), null], 'Project 2': [null, null], 'Project 3': [null, day(12)],
  });

  const published = await call('PUT', { action: 'finalize', course_id, approved_assignment_ids: ['a', 'b', 'c'].map(l => l.repeat(32)) });
  assert.equal(published.statusCode, 200, JSON.stringify(published.body));
  const students = () => Object.fromEntries([...db._docs].filter(([key]) => key.startsWith('deadlines/'))
    .map(([, d]) => [d.assignment_name, [d.release?.slice(0, 10) || null, d.release_notice]]));
  // Publishing what review showed is the approval.
  assert.deepEqual(students(), { 'Project 1': [day(10), day(10)], 'Project 2': [null, null], 'Project 3': [day(12), day(12)] });
  assert.deepEqual((await listed('assignments'))['Project 3'], [day(12), null]);

  // The same for an item, or a version of one, found by a later sync. One cleared with Edit stays cleared.
  const staged = (id, extra) => db._docs.set(`instructor_course_assignment_reviews/uid-1__${course_id}__${id}`, {
    owner_uid: 'uid-1', course_id, assignment_id: id, assignment_name: `Project ${id}`, due: day(30), source: 'website',
    html_url: '', resources: [], review_reasons: [], ...extra,
  });
  staged('4', suggest(day(13)));
  staged('5', suggest(day(13)));
  staged('6', { due: null, merged_versions: [
    { assignment_name: 'Project 6 Report', due: day(29), source: 'website', html_url: '', ...suggest(day(14)) },
    { assignment_name: 'Project 6 Code', due: day(30), source: 'website', html_url: '' },
  ] });
  assert.equal((await call('PUT', {
    action: 'update_synced_assignment', course_id, assignment_id: '5', assignment_name: 'Project 5', due: day(30), release: '',
  })).statusCode, 200);
  const added = await call('PUT', { action: 'review_synced_assignments', course_id, approved_assignment_ids: ['4', '5', '6#v0'] });
  assert.equal(added.statusCode, 200, JSON.stringify(added.body));
  const { 'Project 4': four, 'Project 5': five, 'Project 6 Report': six } = await listed('assignments');
  assert.deepEqual([four, five, six], [[day(13), null], [null, null], [day(14), null]]);
});

test('a second course can use a Gradescope ID only while the local testing switch is on', async t => {
  t.after(() => { delete process.env.ALLOW_DUPLICATE_GRADESCOPE_ID; });
  const db = makeDb();
  const create = async course_name => {
    const res = makeRes();
    await handler({ method: 'POST', body: { course_name, term: 'Fall 2026', gradescope_url: '12345' } }, res, {
      verifyUserAuth: authorized, getDb: () => db,
      importCourse: async id => ({ course_id: id, course_url: '', assignments: [] }),
    });
    return res;
  };
  assert.equal((await create('CS 1')).statusCode, 200);
  assert.equal((await create('CS 2')).statusCode, 409);
  process.env.ALLOW_DUPLICATE_GRADESCOPE_ID = 'true';
  const claim = structuredClone(db._docs.get('gradescope_course_ids/12345'));
  const copy = await create('CS 2');
  assert.equal(copy.statusCode, 200, JSON.stringify(copy.body));
  assert.deepEqual(db._docs.get('gradescope_course_ids/12345'), claim, 'the first course keeps its claim');
  process.env.ALLOW_DUPLICATE_GRADESCOPE_ID = 'false';
  assert.equal((await create('CS 3')).statusCode, 409);
});

test('any term gives a course code its term', () => {
  const codes = {
    'Fall 2026': 'FA26', 'Spring 2027': 'SP27', 'Summer 2027': 'SU27', 'Winter 2027': 'WI27', 'Autumn 2026': 'AU26',
    "autumn '26": 'AU26', WI27: 'WI27', Fall2026: 'FA26', 'Winter Quarter 2027': 'WI27', 'Fall Semester, 2026': 'FA26',
    'Summer Session A 2027': 'SU27', 'Summer 1 2027': 'SU27', '2027 Winter': 'WI27',
    '2026-27 Winter': 'WI27', 'Fall 2026-2027': 'FA26', 'Fall 2099': 'FA99',
    'J-Term 2027': 'J27', 'Intersession 2027': 'IN27', 'Michaelmas 2026': 'MI26', 2027: '27',
    f26: 'FA26', F26: 'FA26', 'f 26': 'FA26', s27: 'SP27', w27: 'WI27', fa26: 'FA26', fall26: 'FA26', 'fal 2026': 'FA26',
    // Without a (whole) year: the season that is on now or comes next.
    fall: 'FA26', 'Fall 202': 'FA26', F2: 'FA26', Winter: 'WI27', spring: 'SP27', Summer: 'SU27', Michaelmas: 'MI26',
    '': null, ' - ': null,
  };
  const now = new Date(2026, 11, 31);
  for (const [term, code] of Object.entries(codes)) assert.equal(termCode(term, now), code, term);
  assert.equal(termCode('Spring', new Date(2027, 1, 1)), 'SP27');
});

test('a name without a course number gives a short, valid code', async () => {
  const { courseCodeBase, normalizeCourseCode } = await import('./studentRecords.js');
  for (const [name, code] of Object.entries({
    'CS 70: Discrete Math': 'CS70', 'Intro to Biology': 'BIOLOGY', 'Introduction to Computer Science': 'COMPUTER',
    'Discrete Math': 'DISCRETEMATH', 'Intro': 'INTRO', '61C': 'COURSE61C', '': 'COURSE', '微积分': 'COURSE',
  })) {
    assert.equal(courseCodeBase(name), code, name);
    assert.equal(normalizeCourseCode(code), code);
  }
});

test('deleting a course frees its code, and a taken code comes with a free one', async () => {
  const db = makeDb();
  const call = async (method, body) => {
    const res = makeRes();
    await handler({ method, body, query: {} }, res, { verifyUserAuth: authorized, getDb: () => db });
    return res;
  };
  const create = name => call('POST', { course_name: name, term: 'Fall 2099' });
  const status = (course_code, term) => call('PUT', { action: 'course_code_status', course_code, term }).then(res => res.body);
  const first = await create('CS 70');
  assert.equal(first.body.course.course_code, 'CS70-FA99');
  assert.equal((await status('CS70-FA99', 'Fall 2099')).suggested, 'CS70-FA99-2');
  assert.equal((await status('cs61c', 'f99')).suggested, 'CS61C-FA99');
  assert.equal((await status('CS70-SP99', 'Fall 2099')).suggested, undefined);

  const removed = await call('DELETE', { course_id: first.body.course.course_id });
  assert.equal(removed.statusCode, 200, JSON.stringify(removed.body));
  assert.equal((await status('CS70-FA99', 'Fall 2099')).available, true);
  assert.equal((await create('CS 70')).body.course.course_code, 'CS70-FA99');

  // A claim left by a course deleted before codes were freed doesn't count, unless a student still has the code.
  const old = '2026-01-01T00:00:00.000Z';
  for (const code of ['CS71-FA99', 'CS72-FA99']) db._docs.set(`course_codes/${code}`, { instructor_course_doc: 'gone', claimed_at: old });
  db._docs.set('students/a@berkeley.edu', { course_codes: ['CS72-FA99'] });
  assert.equal((await create('CS 71')).body.course.course_code, 'CS71-FA99');
  assert.equal((await create('CS 72')).body.course.course_code, 'CS72-FA99-2');
  // One made just now belongs to a course that is still being saved.
  db._docs.set('course_codes/CS73-FA99', { instructor_course_doc: 'saving', claimed_at: new Date().toISOString() });
  assert.equal((await create('CS 73')).body.course.course_code, 'CS73-FA99-2');
});

// A published course with one website assignment, and helpers to sync, act on and read it.
async function courseWithResources(resources = []) {
  const db = makeDb();
  const url = 'https://bio.example.edu/';
  const deps = { verifyUserAuth: authorized, getDb: () => db };
  const homework = { id: 'a'.repeat(32), title: 'Homework 1', due: '2026-09-15', html_url: url, source: 'website', resources };
  const site = (assignments, extra = {}) => async () => ({
    course_url: url, pages_crawled: 1, candidates_reviewed: 1, assignments, ...extra,
  });
  const send = async (body, more = {}) => {
    const res = makeRes();
    await handler({ method: body.action ? 'PUT' : 'POST', body }, res, { ...deps, ...more });
    return res;
  };
  const created = await send(
    { course_name: 'Biology 1', course_code: 'BIO1', term: 'Fall 2026', course_website_url: url },
    { importCourseWebsite: site([homework]) },
  );
  const courseId = created.body.course.course_id;
  const published = await send({ action: 'finalize', course_id: courseId, approved_assignment_ids: [homework.id] });
  assert.equal(published.statusCode, 200);
  return {
    db, homework, courseId, send,
    sync: (assignments, extra) => send(
      { action: 'sync_course_website', course_id: courseId }, { importCourseWebsite: site(assignments, extra) },
    ),
    course: async () => {
      const res = makeRes();
      await handler({ method: 'GET' }, res, deps);
      return res.body.courses[0];
    },
    studentResources: () => [...db._docs].filter(([key]) => key.startsWith('assignment_resources/')).map(([, data]) => data)
      .sort((a, b) => a.position - b.position),
    studentLinks: () => [...db._docs].filter(([key]) => key.startsWith('assignment_resources/')).map(([, data]) => data.link).sort(),
  };
}
const reading = (name, link, type = 'Reading') => ({ resource_name: name, resource_type: type, link });
const CELLS = reading('Ch 1: Cells', 'https://bio.example.edu/ch1');
const LECTURE = reading('Lecture 1: Cells', 'https://youtu.be/cells', 'Video');

test('resources found for a published assignment wait for the instructor', async () => {
  const page = await courseWithResources();
  const synced = await page.sync([{ ...page.homework, resources: [CELLS, LECTURE] }]);
  assert.equal(synced.statusCode, 200);
  assert.equal(synced.body.course.new_assignment_count, 0);
  assert.equal(synced.body.course.found_resource_count, 2);
  let [assignment] = (await page.course()).assignments;
  assert.deepEqual(assignment.resources, []);
  assert.deepEqual(assignment.suggested_resources, [CELLS, LECTURE]);
  assert.deepEqual(page.studentLinks(), []);

  // One is approved; an address that was never found is ignored.
  const reviewed = await page.send({
    action: 'review_found_resources', course_id: page.courseId,
    approved_resources: [{ assignment_id: page.homework.id, links: [LECTURE.link, 'https://evil.example/'] }],
  });
  assert.equal(reviewed.statusCode, 200);
  assert.equal(reviewed.body.course.added_count, 1);
  [assignment] = (await page.course()).assignments;
  assert.deepEqual(assignment.resources, [LECTURE]);
  assert.deepEqual(assignment.suggested_resources, []);
  assert.deepEqual(page.studentLinks(), [LECTURE.link]);

  // The one left out is not offered again.
  const again = await page.sync([{ ...page.homework, resources: [CELLS, LECTURE] }]);
  assert.equal(again.body.course.found_resource_count, 0);
});

test('a sync whose resource search was cut short keeps what was already waiting', async () => {
  const page = await courseWithResources();
  await page.sync([{ ...page.homework, resources: [CELLS] }]);
  const cut = await page.sync([page.homework], { resources_finished: false });
  assert.equal(cut.body.course.found_resource_count, 1);
  assert.equal(cut.body.course.website_resources_finished, false);
  assert.equal((await page.course()).website_resources_finished, false);
  // A finished search replaces them.
  const full = await page.sync([{ ...page.homework, resources: [LECTURE] }], { resources_finished: true });
  assert.equal(full.body.course.found_resource_count, 1);
  const course = await page.course();
  assert.deepEqual(course.assignments[0].suggested_resources, [LECTURE]);
  assert.equal(course.website_resources_finished, true);
});

test('a link removed in Edit is not offered again, and one added there stops waiting', async () => {
  const page = await courseWithResources([CELLS]);
  await page.sync([{ ...page.homework, resources: [CELLS, LECTURE] }]);
  const edited = await page.send({
    action: 'update_assignment', course_id: page.courseId, assignment_id: page.homework.id,
    assignment_name: 'Homework 1', due: '2026-09-15', resources: [LECTURE],
  });
  assert.equal(edited.statusCode, 200);
  assert.deepEqual((await page.course()).assignments[0].suggested_resources, []);
  const synced = await page.sync([{ ...page.homework, resources: [CELLS, LECTURE] }]);
  assert.equal(synced.body.course.found_resource_count, 0);
  assert.deepEqual((await page.course()).assignments[0].resources, [LECTURE]);
});

test('an assignment the website links later is the same assignment, not a new one', async () => {
  const page = await courseWithResources();
  const linked = { ...page.homework, id: 'b'.repeat(32), html_url: 'https://bio.example.edu/hw1/', resources: [CELLS] };
  const synced = await page.sync([linked]);
  assert.equal(synced.body.course.new_assignment_count, 0);
  assert.equal(synced.body.course.found_resource_count, 1);
  // Due another day, it is shown for review.
  const moved = await page.sync([{ ...linked, id: 'c'.repeat(32), due: '2026-09-22' }]);
  assert.equal(moved.body.course.new_assignment_count, 1);
});

test('reviewing found resources needs a valid list and the instructor’s own course', async () => {
  const page = await courseWithResources();
  for (const approved of [undefined, 'all', [{ assignment_id: 1, links: [] }], [{ assignment_id: 'x', links: [5] }]]) {
    const res = await page.send({ action: 'review_found_resources', course_id: page.courseId, approved_resources: approved });
    assert.equal(res.statusCode, 400);
  }
  const other = await page.send({ action: 'review_found_resources', course_id: 'not-mine', approved_resources: [] });
  assert.equal(other.statusCode, 404);
});

test('resources reach students in the order of the instructor’s list, and added ones join the count', async () => {
  const lecture = n => reading(`Lecture ${n}: Topic`, `https://bio.example.edu/l${n}`, 'Link');
  const page = await courseWithResources([lecture(9), lecture(11)]);
  await page.sync([{ ...page.homework, resources: [CELLS, lecture(8), lecture(9), lecture(10), lecture(11)] }]);
  const waiting = (await page.course()).assignments[0].suggested_resources;
  const reviewed = await page.send({
    action: 'review_found_resources', course_id: page.courseId,
    approved_resources: [{ assignment_id: page.homework.id, links: waiting.map(resource => resource.link) }],
  });
  const names = (await page.course()).assignments[0].resources.map(resource => resource.resource_name);
  assert.deepEqual(names, [...[8, 9, 10, 11].map(n => `Lecture ${n}: Topic`), CELLS.resource_name]);
  assert.deepEqual(reviewed.body.course.assignments[0].resources.map(resource => resource.resource_name), names);
  assert.deepEqual(page.studentResources().map(resource => resource.resource_name), names);
});

test('two resources with one name both reach students', async () => {
  const slides = reading('Lecture 1: Cells', 'https://bio.example.edu/l1.pdf', 'Slides');
  const page = await courseWithResources([LECTURE, slides]);
  assert.deepEqual(page.studentLinks(), [slides.link, LECTURE.link].sort());
});
