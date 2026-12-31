import test from 'node:test';
import assert from 'node:assert/strict';

import { syncCourseRoster, decideRosterEntry, decideRosterPrune } from './studentRecords.js';

// Instructor course rosters use the same multi-course rules as the Google Sheet
// roster sync (services/gradesync_input/sync_student_courses.py).

function makeDb(seed = {}) {
  const docs = new Map(Object.entries(seed).map(([k, v]) => [k, structuredClone(v)]));
  const ref = (key) => ({
    key,
    async get() { return { exists: docs.has(key), data: () => structuredClone(docs.get(key)) }; },
  });
  return {
    _docs: docs,
    collection(name) {
      return {
        doc: (id) => ref(`${name}/${id}`),
        where(field, op, value) {
          const hits = [...docs.entries()]
            .filter(([k]) => k.startsWith(`${name}/`))
            .filter(([, d]) => (op === 'array-contains'
              ? Array.isArray(d[field]) && d[field].includes(value)
              : d[field] === value));
          return {
            async get() {
              return { docs: hits.map(([k, d]) => ({ id: k.slice(name.length + 1), ref: ref(k), data: () => structuredClone(d) })) };
            },
          };
        },
      };
    },
    batch() {
      const ops = [];
      return {
        set(r, v, o = {}) { ops.push(() => docs.set(r.key, o.merge ? { ...docs.get(r.key), ...v } : v)); },
        delete(r) { ops.push(() => docs.delete(r.key)); },
        async commit() { ops.forEach((op) => op()); },
      };
    },
  };
}

const NOW = '2027-01-10T00:00:00.000Z';

test('roster entry adds the course and keeps the others', () => {
  assert.deepEqual(
    decideRosterEntry({ course_code: 'CS61A' }, 'cs70-sp27', 'Ana', 'ana@b.edu', NOW),
    { name: 'Ana', email: 'ana@b.edu', course_codes: ['CS61A', 'CS70-SP27'], course_code: 'CS61A', updated_at: NOW },
  );
});

test('prune drops only this course, deletes when none is left', () => {
  assert.deepEqual(decideRosterPrune({ course_codes: ['CS61A'] }, 'CS70-SP27', NOW), ['keep']);
  assert.deepEqual(decideRosterPrune({ course_codes: ['CS70-SP27'] }, 'CS70-SP27', NOW), ['delete']);
  assert.deepEqual(
    decideRosterPrune({ course_codes: ['CS70-SP27', 'CS61A'], course_code: 'CS70-SP27' }, 'CS70-SP27', NOW),
    ['update', { course_codes: ['CS61A'], course_code: 'CS61A', updated_at: NOW }],
  );
});

test('re-sync: a dropped student loses only this course, roster and account', async () => {
  const db = makeDb({
    'class_roster/ana@b.edu': { email: 'ana@b.edu', course_codes: ['CS61A', 'CS70-SP27'], course_code: 'CS61A' },
    'class_roster/bo@b.edu': { email: 'bo@b.edu', course_codes: ['CS70-SP27'], course_code: 'CS70-SP27' },
    // Old one-course shape, still in this course.
    'class_roster/cy@b.edu': { email: 'cy@b.edu', course_code: 'CS70-SP27' },
    'students/ana@b.edu': { email: 'ana@b.edu', course_codes: ['CS61A', 'CS70-SP27'], course_code: 'CS70-SP27' },
  });
  const summary = await syncCourseRoster(db, 'CS70-SP27', [{ name: 'Dee', email: 'dee@b.edu' }], NOW);
  assert.equal(summary.students, 1);
  assert.equal(summary.added, 1);
  assert.equal(summary.removed, 3);
  assert.equal(summary.with_accounts, 0);
  assert.deepEqual(db._docs.get('class_roster/ana@b.edu').course_codes, ['CS61A']);
  assert.equal(db._docs.has('class_roster/bo@b.edu'), false);
  assert.equal(db._docs.has('class_roster/cy@b.edu'), false, 'old-shape entries are found and pruned too');
  assert.deepEqual(db._docs.get('class_roster/dee@b.edu').course_codes, ['CS70-SP27']);
  const ana = db._docs.get('students/ana@b.edu');
  assert.deepEqual(ana.course_codes, ['CS61A']);
  assert.equal(ana.course_code, 'CS61A');
});

test('counts only roster students who have an AutoRemind account', async () => {
  const db = makeDb({ 'students/ana@b.edu': { email: 'ana@b.edu' } });
  const summary = await syncCourseRoster(db, 'CS70-SP27', [
    { name: 'Ana', email: 'Ana@b.edu' }, { name: 'Bo', email: 'bo@b.edu' },
  ], NOW);
  assert.equal(summary.students, 2);
  assert.equal(summary.with_accounts, 1);
});

test('a course\'s "Other" type gets its own key, so it never shares bCourses settings', async () => {
  const { courseConfigFor } = await import('./studentRecords.js');
  const config = courseConfigFor({ course_name: 'CS 70' }, 'CS70-SP27', [
    { assignment_id: '1', assignment_name: 'Homework 1', due: '2027-02-01', category: 'homework' },
    { assignment_id: '2', assignment_name: 'Reading Response', due: '2027-02-02', category: 'other' },
  ]);
  assert.deepEqual(config.categories.map(c => [c.id, c.name, c.label]), [
    ['homework', 'Homework', 'Homework'],
    ['misc', 'Misc', 'Other'],
  ]);
  assert.deepEqual(config.matchers.find(m => m.category === 'misc').patterns, ['reading response']);
});

test('a type the instructor typed in is a category of its own, before "Other"', async () => {
  const { courseConfigFor } = await import('./studentRecords.js');
  const item = (id, name, category) => ({ assignment_id: id, assignment_name: name, due: '2027-02-01', category });
  const config = courseConfigFor({ course_name: 'CS 70' }, 'CS70-SP27', [
    item('1', 'Extra', 'other'), item('2', 'RR 1', 'custom:Reading Response'),
    item('3', 'RR 2', 'custom:reading  response'), item('4', 'Vitamin 1', 'vitamin'),
  ]);
  assert.deepEqual(config.categories.map(c => [c.id, c.label]), [
    ['vitamin', 'Vitamins'], ['custom-reading-response', 'Reading Response'], ['misc', 'Other'],
  ]);
  assert.deepEqual(config.matchers.find(m => m.category === 'custom-reading-response').patterns, ['rr 1', 'rr 2']);
});
