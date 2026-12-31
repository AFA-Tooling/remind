import test from 'node:test';
import assert from 'node:assert/strict';

import { combineSourceAssignments, mergeDuplicateReviewItems, releaseSource, withCourseRelease } from './combineSources.js';
import { releaseNotice } from './studentRecords.js';

const website = extra => ({
  id: 'a'.repeat(32), title: 'Homework 3', due: '2026-09-24', source: 'website', html_url: 'https://cs.example.edu/', ...extra,
});
const gradescope = extra => ({ id: '3', title: 'Homework 3', due: '2026-09-24T23:59:00-07:00', ...extra });
const combinedRelease = (g, w) => combineSourceAssignments([gradescope(g)], [website(w)])[0].release;

test('the release date is the day the website lists it, else Gradescope’s', () => {
  const release = '2026-09-10T09:00:00-07:00';
  assert.equal(combinedRelease({ release }, { release: '2026-09-14' }), '2026-09-14');
  assert.equal(combinedRelease({ release }, {}), release);
  assert.equal(combinedRelease({}, { release: '2026-09-14' }), '2026-09-14');
  assert.equal(combinedRelease({}, {}), undefined);
});

test('a website release on or after Gradescope’s due date is not used, and due dates never change', () => {
  const [item] = combineSourceAssignments(
    [gradescope({ due: '2026-09-13T17:00:00-07:00' })], [website({ release: '2026-09-14' })],
  );
  assert.equal(item.release, undefined);
  assert.equal(item.due, '2026-09-13T17:00:00-07:00');
  // Listed on the day it is due, says Gradescope: that row is about the deadline.
  assert.equal(combinedRelease({ due: '2026-09-14T17:00:00-07:00' }, { due: null, release: '2026-09-14' }), undefined);
});

test('a lab that the website lists and makes due on one day comes out that day', () => {
  const lab = { assignment_name: 'Lab 4', due: '2026-09-14', release: '2026-09-14', source: 'website' };
  const course = { course_website_url: 'https://cs.example.edu/' };
  assert.equal(withCourseRelease(lab, course).release, '2026-09-14');
  assert.equal(combinedRelease({ due: '2026-09-14T17:00:00-07:00' }, { due: '2026-09-14', release: '2026-09-14' }), '2026-09-14');
  assert.equal(withCourseRelease({ ...lab, release: '2026-09-15' }, course).release, undefined);
});

test('merged review items keep a release date', () => {
  const stored = (id, source, extra) => ({
    assignment_id: id, assignment_name: 'Homework 3', due: '2026-09-24', source, html_url: '', resources: [], ...extra,
  });
  const { items } = mergeDuplicateReviewItems([
    stored('3', 'gradescope', { release: '2026-09-10T09:00:00-07:00' }), stored('w', 'website', { release: '2026-09-14' }),
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0].release, '2026-09-14');
});

// 8 AM and noon in Berkeley on Sep 14: before and after the 9 AM reminder job.
const EARLY = new Date('2026-09-14T15:00:00Z');
const NOON = new Date('2026-09-14T19:00:00Z');

test('students are told on the release day, or once at the next run if it was approved late', () => {
  assert.equal(releaseNotice({ release: '2026-09-20' }, NOON), '2026-09-20');
  assert.equal(releaseNotice({ release: '2026-09-14' }, EARLY), '2026-09-14');
  assert.equal(releaseNotice({ release: '2026-09-14' }, NOON), '2026-09-15');
  assert.equal(releaseNotice({ release: '2026-09-10' }, NOON), '2026-09-15');
  assert.equal(releaseNotice({ release: '2026-09-01' }, NOON), '2026-09-01', 'over a week old: never announced');
  assert.equal(releaseNotice({}, NOON), null);
});

test('saving a course again never announces an assignment twice', () => {
  const told = { release: '2026-09-10', release_notice: '2026-09-10' };
  assert.equal(releaseNotice(told, NOON), '2026-09-10');
  assert.equal(releaseNotice({ ...told, release: '2026-09-12' }, NOON), '2026-09-10');
  assert.equal(releaseNotice({ release: '2026-09-10', release_notice: '2026-09-15' }, NOON), '2026-09-15', 'still waiting');
  assert.equal(releaseNotice({ release: null, release_notice: '2026-09-10' }, NOON), '2026-09-10');
  assert.equal(releaseNotice({ release: '2026-09-20', release_notice: '2026-09-10' }, NOON), '2026-09-20', 'moved later');
});

test('a suggested release date is only shown when the course has nothing better, and is never a release date', () => {
  const release_suggestion = { date: '2026-09-14', text: 'Mon 9/14 | HW 3 Released' };
  const site = { course_website_url: 'https://cs.example.edu/', gradescope_course_id: '1' };
  const shown = (g, w, course = site) => {
    const [{ id: _id, title, ...item }] = combineSourceAssignments([gradescope(g)], [website({ release_suggestion, ...w })]);
    const { release, release_suggestion: suggestion } = withCourseRelease({ assignment_name: title, ...item }, course);
    return { release, suggested: suggestion?.date };
  };
  assert.deepEqual(shown({}, {}), { release: undefined, suggested: '2026-09-14' });
  assert.deepEqual(shown({}, { release: '2026-09-10' }), { release: '2026-09-10', suggested: undefined });
  assert.deepEqual(shown({ due: '2026-09-13T17:00:00-07:00' }, {}), { release: undefined, suggested: undefined }, 'after it is due');
  assert.deepEqual(
    shown({ release: '2026-09-09' }, {}, { ...site, release_source: 'gradescope' }), { release: '2026-09-09', suggested: undefined },
  );
  const answered = { assignment_name: 'Homework 3', due: '2026-09-24', source: 'website', release_edited: true, release_suggestion };
  assert.deepEqual(withCourseRelease({ ...answered, release: null }, site).release_suggestion, undefined, 'dismissed');
});

test('where a release date was found is shown only with the date found there', () => {
  const release_source = { page: 'Home Page', url: 'https://cs.example.edu/', text: 'Mon 9/14 | HW 3 Released' };
  const item = { assignment_name: 'Homework 3', due: '2026-09-24', source: 'website', release: '2026-09-14', release_source };
  const site = { course_website_url: 'https://cs.example.edu/', gradescope_course_id: '1' };
  assert.deepEqual(withCourseRelease(item, site).release_source, release_source);
  for (const [other, course] of [
    [{ ...item, release: '2026-09-12', release_edited: true }, site],
    [item, { ...site, release_source: 'gradescope' }],
    [{ ...item, due: '2026-09-13' }, site],
  ]) assert.equal('release_source' in withCourseRelease(other, course), false);
});

test('release dates never come from a source the course does not have', () => {
  const both = { course_website_url: 'https://cs.example.edu/', gradescope_course_id: '1' };
  assert.equal(releaseSource({ ...both, release_source: 'gradescope' }), 'gradescope');
  assert.equal(releaseSource({ ...both, gradescope_course_id: null, release_source: 'gradescope' }), 'website');
  assert.equal(releaseSource({ ...both, course_website_url: '', release_source: 'website' }), 'gradescope');
});
