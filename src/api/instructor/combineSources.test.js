import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assignmentKey,
  combineSourceAssignments,
  addResources,
  dateSources,
  dismissedByEdit,
  dueDay,
  mergeDuplicateReviewItems,
  mergeResources,
  missingResources,
  outsideTermChecker,
  publishedNameReasons,
  termDateRange,
  websiteItemsCoveredByGradescope,
  withWebsiteSource,
} from './combineSources.js';

const gs = (id, title, due) => ({ id, title, due, html_url: `https://www.gradescope.com/courses/1/assignments/${id}` });
const web = (id, title, due) => ({ id, title, due, html_url: 'https://cs.example.edu/', source: 'website', resources: [] });

test('assignments match on kind and number, keeping deadline-changing qualifiers', () => {
  assert.equal(assignmentKey('Coding HW3: IntLists'), 'homework 3');
  assert.equal(assignmentKey('Homework 3'), 'homework 3');
  assert.equal(assignmentKey('Project 4 in Rust'), 'project 4');
  assert.equal(assignmentKey('Proj 4'), 'project 4');
  assert.equal(assignmentKey('Project 1 Checkpoint 2'), 'project 1 checkpoint 2');
  assert.equal(assignmentKey('Homework 1 Part 2'), 'homework 1 part 2');
  assert.equal(assignmentKey('Midterm Part 1 Retake'), 'midterm part 1 retake');
  assert.equal(assignmentKey('Final Exam'), 'final exam');
  assert.equal(assignmentKey('Postterm 3: with Snap! - HOFs (MKH)'), 'postterm 3');
  assert.equal(assignmentKey('Post-term 3'), 'postterm 3');
  assert.equal(assignmentKey('Hog Strategy Contest'), null);
});

test('Gradescope due times are compared by Berkeley calendar day', () => {
  assert.equal(dueDay('2026-09-25'), '2026-09-25');
  assert.equal(dueDay('2026-09-26T06:59:00Z'), '2026-09-25'); // 11:59 PM Pacific
  assert.equal(dueDay('2026-09-25T23:59:00-07:00'), '2026-09-25');
  assert.equal(dueDay(null), null);
  // A time without a zone is Berkeley's, whatever time zone the server runs in.
  assert.equal(dueDay('2026-09-25T02:00:00'), '2026-09-25');
  assert.equal(dueDay('2026-09-25 23:59:59'), '2026-09-25');
});

test('merging keeps Gradescope\'s due time and release date, and fills a missing date from the website', () => {
  const combined = combineSourceAssignments(
    [{ ...gs('101', 'Homework 1', '2026-10-20T17:00:00-07:00'), release: '2026-10-10T09:00:00-07:00' }, gs('102', 'Homework 2', null)],
    [web('w1', 'Homework 1', '2026-10-20'), web('w2', 'Homework 2', '2026-10-27')],
  );
  assert.deepEqual(combined.map(item => [item.due, item.release, item.review_reasons]), [
    ['2026-10-20T17:00:00-07:00', '2026-10-10T09:00:00-07:00', undefined],
    ['2026-10-27', undefined, undefined],
  ]);
});

test('versions merged in review also use Gradescope\'s date over the website\'s', () => {
  const { items } = mergeDuplicateReviewItems([
    { assignment_id: 'w', assignment_name: 'Homework 4', due: '2026-10-05', source: 'website' },
    { assignment_id: 'g', assignment_name: 'HW4', due: '2026-10-03T00:00:00Z', source: 'gradescope' },
  ]);
  assert.equal(items[0].due, '2026-10-03T00:00:00Z');
  assert.match(items[0].review_reasons[0], /^Versions are due on different days\. Gradescope/);
});

test('a website item and its Gradescope item become one item with Gradescope details', () => {
  const combined = combineSourceAssignments(
    [gs('101', 'HW3: Recursion', '2026-09-25T06:59:00Z')],
    [web('w1', 'Homework 3', '2026-09-24')],
  );
  assert.equal(combined.length, 1);
  assert.equal(combined[0].title, 'HW3: Recursion');
  assert.equal(combined[0].due, '2026-09-25T06:59:00Z');
  assert.equal(combined[0].source, 'gradescope');
  assert.deepEqual(combined[0].source_ids, ['101', 'w1']);
});

test('when Gradescope and the website disagree on the day, Gradescope is used and flagged', () => {
  const combined = combineSourceAssignments(
    [gs('101', 'Project 2', '2026-10-19T06:59:00Z')],
    [web('w1', 'Project 2', '2026-10-15')],
  );
  assert.equal(combined.length, 1);
  assert.equal(combined[0].title, 'Project 2');
  assert.equal(combined[0].due, '2026-10-19T06:59:00Z');
  assert.deepEqual(combined[0].review_reasons, ['Versions are due on different days. Gradescope’s due date is used. Use Edit to change it.']);
  assert.deepEqual(
    combined[0].merged_versions.map(version => [version.assignment_name, version.due, version.source]),
    [['Project 2', '2026-10-19T06:59:00Z', 'gradescope'], ['Project 2', '2026-10-15', 'website']],
  );
  assert.deepEqual(combined[0].source_ids, ['101', 'w1']);
});

test('a website date matching Gradescope (or no website date) keeps Gradescope’s date', () => {
  const combined = combineSourceAssignments(
    [gs('101', 'Homework 5', '2026-10-20T06:59:00Z'), gs('102', 'Homework 6', '2026-10-27T06:59:00Z')],
    [web('w1', 'Homework 5', '2026-10-19'), web('w2', 'Homework 6', null)],
  );
  assert.deepEqual(combined.map(item => [item.title, item.due, item.review_reasons, item.merged_versions.length]), [
    ['Homework 5', '2026-10-20T06:59:00Z', undefined, 2],
    ['Homework 6', '2026-10-27T06:59:00Z', undefined, 2],
  ]);
});

test('a generic website deadline combines several Gradescope versions due the same day', () => {
  const combined = combineSourceAssignments(
    [
      gs('201', 'Project 4 in Rust', '2026-06-07'),
      gs('202', 'Project 4 in Python', '2026-06-07'),
      gs('203', 'Homework 1', '2026-06-01'),
    ],
    [web('w4', 'Project 4', '2026-06-07')],
  );
  assert.deepEqual(combined.map(item => item.title), ['Project 4', 'Homework 1']);
  const project = combined[0];
  assert.equal(project.due, '2026-06-07');
  assert.equal(project.source, 'gradescope');
  assert.deepEqual(project.combined_titles, ['Project 4 in Rust', 'Project 4 in Python']);
  // Every version stays visible so the instructor can pick any of them.
  assert.deepEqual(
    project.merged_versions.map(version => [version.assignment_name, version.source]),
    [['Project 4 in Rust', 'gradescope'], ['Project 4 in Python', 'gradescope'], ['Project 4', 'website']],
  );
  assert.deepEqual(project.source_ids, ['201', '202', 'w4']);
});

test('Gradescope versions with different dates are not merged into one', () => {
  const combined = combineSourceAssignments(
    [gs('201', 'Project 4 in Rust', '2026-06-07'), gs('202', 'Project 4 in Python', '2026-06-09')],
    [web('w4', 'Project 4', '2026-06-07')],
  );
  assert.deepEqual(
    combined.map(item => [item.title, item.source_ids]),
    [['Project 4 in Rust', ['201', 'w4']], ['Project 4 in Python', ['202']]],
  );
});

test('unmatched items from either source are all kept, including Gradescope discussions', () => {
  const combined = combineSourceAssignments(
    [gs('301', 'Discussion 3', '2026-09-18'), gs('302', 'Homework 2', '2026-09-11')],
    [web('w1', 'Lab 2', null), web('w2', 'Lab 2', '2026-09-09'), web('w3', 'Midterm', '2026-10-20')],
  );
  assert.deepEqual(
    combined.map(item => item.title),
    ['Discussion 3', 'Homework 2', 'Lab 2', 'Lab 2', 'Midterm'],
  );
});

test('website items already covered by the course’s Gradescope items are recognized', () => {
  const existing = [
    { assignment_id: '201', assignment_name: 'Project 4 in Rust', due: '2026-06-07', source: 'gradescope' },
    { assignment_id: '202', assignment_name: 'Project 4 in Python', due: '2026-06-07', source: 'gradescope' },
    { assignment_id: 'w9', assignment_name: 'Lab 9', due: null, source: 'website' },
  ];
  const covered = websiteItemsCoveredByGradescope(existing, [
    web('w4', 'Project 4', '2026-06-07'),
    web('w5', 'Homework 5', '2026-06-01'),
  ]);
  assert.deepEqual([...covered], [['w4', ['201', '202']]]);
});

test('a later website date that disagrees with Gradescope is not treated as covered', () => {
  const existing = [
    { assignment_id: '102', assignment_name: 'Project 2: Spelling Bee', due: '2026-10-03T06:59:00Z', source: 'gradescope' },
    { assignment_id: '103', assignment_name: 'Project 3: 2048', due: '2026-10-20T06:59:00Z', source: 'gradescope' },
  ];
  const covered = websiteItemsCoveredByGradescope(existing, [
    web('w2', 'Project 2', '2026-10-01'),
    web('w3', 'Project 3', '2026-10-19'),
  ]);
  assert.deepEqual([...covered], [['w3', ['103']]]);
});

const staged = (id, assignment_name, due, source = 'gradescope') => ({
  assignment_id: id, assignment_name, due, source, html_url: '', resources: [], review_reasons: [],
});

test('versions of one deadline merge into one item with the most likely due date', () => {
  const { items, removedIds } = mergeDuplicateReviewItems([
    staged('1', 'Lab 2: Build Your Own Blocks (Code)', '2026-09-10'),
    staged('2', 'Lab 2: Build Your Own Blocks (Conceptual)', '2026-09-10'),
    staged('3', 'Optional Lab 2: Object-Oriented Programming (Code)', '2026-09-12'),
    staged('4', 'Homework 1', '2026-09-05'),
  ]);
  assert.deepEqual(removedIds, ['2']);
  // Another lab with the same number, due another day, is not a version of it.
  assert.deepEqual(items.map(item => [item.assignment_id, item.assignment_name, item.due]), [
    ['1', 'Lab 2: Build Your Own Blocks', '2026-09-10'],
    ['3', 'Optional Lab 2: Object-Oriented Programming (Code)', '2026-09-12'],
    ['4', 'Homework 1', '2026-09-05'],
  ]);
  assert.deepEqual(items[0].source_ids, ['1', '2']);
  assert.deepEqual(items[0].merged_versions.map(version => version.assignment_name), [
    'Lab 2: Build Your Own Blocks (Code)',
    'Lab 2: Build Your Own Blocks (Conceptual)',
  ]);
  assert.deepEqual(items.map(item => item.review_reasons), [[], [], []]);
});

test('versions that agree on the day merge with nothing to check', () => {
  const { items } = mergeDuplicateReviewItems([
    staged('w', 'Project 5', null, 'website'),
    staged('g', 'Project 5 RESUBMISSION: Final Project Submission', '2026-12-10T07:59:00Z'),
  ]);
  assert.deepEqual(items.map(item => [item.assignment_id, item.assignment_name, item.due, item.review_reasons]), [
    ['g', 'Project 5', '2026-12-10T07:59:00Z', []],
  ]);
});

test('a version without a date takes the date of the others', () => {
  const { items } = mergeDuplicateReviewItems([
    staged('w', 'Homework 4', null, 'website'),
    staged('g', 'HW4: Trees', '2026-10-02T06:59:00Z'),
    staged('x', 'Homework 4', '2026-10-01', 'website'),
  ]);
  // Gradescope's due time is used for the shared day.
  assert.deepEqual(items.map(item => [item.assignment_name, item.due, item.review_reasons]), [
    ['Homework 4', '2026-10-02T06:59:00Z', []],
  ]);
});

test('an already merged item absorbs later versions', () => {
  const first = mergeDuplicateReviewItems([
    staged('1', 'Lab 2 (Code)', '2026-09-10'),
    staged('2', 'Lab 2 (Conceptual)', '2026-09-10'),
  ]).items;
  const { items } = mergeDuplicateReviewItems([...first, staged('5', 'Lab 2 (Extra)', '2026-09-10')]);
  assert.equal(items.length, 1);
  assert.equal(items[0].merged_versions.length, 3);
  assert.deepEqual(items[0].source_ids, ['1', '2', '5']);
});

test('versions with conflicting dates all outside the term merge with no due date', () => {
  const { items } = mergeDuplicateReviewItems([
    staged('a', 'Postterm 3: with Snap! - COMBINE (C)', '2050-11-05'),
    staged('b', 'Postterm 3: with Snap! - HOFs (MKH)', '2050-11-05'),
    staged('c', 'Postterm 3: with Snap! - Recursion (R)', '2050-11-05'),
    staged('d', 'Postterm 3: With Snap! (HOFs)', '2052-06-14'),
    staged('e', 'Postterm 3: With Snap! (Recursion)', '2052-06-14'),
  ], outsideTermChecker('Fall 2026'));
  assert.equal(items.length, 1);
  assert.equal(items[0].assignment_name, 'Postterm 3');
  assert.equal(items[0].due, null);
  assert.equal(items[0].merged_versions.length, 5);
  assert.deepEqual(items[0].review_reasons, [
    'Versions are due on different days. Use Edit to choose the due date.',
  ]);
});

test('versions agreeing on one day keep it, even outside the term', () => {
  const { items } = mergeDuplicateReviewItems([
    staged('a', 'Lab 5: Lists + HOFs (Conceptual)', '2050-08-15'),
    staged('b', 'Lab 5: Lists + HOFs (Code)', '2050-08-15'),
  ], outsideTermChecker('Fall 2026'));
  assert.deepEqual(items.map(item => [item.assignment_name, item.due, item.review_reasons]), [
    ['Lab 5', '2050-08-15', []],
  ]);
});

test('items named like a published assignment are noted', () => {
  const reasons = publishedNameReasons(
    [staged('n', 'Project 3', '2026-10-23'), staged('m', 'Lab 4', '2026-10-01')],
    [{ assignment_id: 'old', assignment_name: 'Project 3' }],
  );
  assert.deepEqual(Object.fromEntries(reasons), { n: ['Same name as “Project 3”, already in this course'] });
});

test('each term has a date range, from the term or the course website address', () => {
  assert.deepEqual(termDateRange('Fall 2026'), ['2026-07-15', '2027-01-31']);
  assert.deepEqual(termDateRange('Spring 2027'), ['2026-12-15', '2027-06-15']);
  assert.deepEqual(termDateRange('', 'https://cs61a.org/fa26/'), ['2026-07-15', '2027-01-31']);
  assert.equal(termDateRange('', 'https://www.eecs70.org/'), null);
});

test('Gradescope topic names combine with the website item whose page is that topic', () => {
  const gradescope = [
    { id: 'g1', title: 'Hog', due: '2026-09-17T23:59' },
    { id: 'g2', title: 'Hog Checkpoint', due: '2026-09-10T23:59' },
    { id: 'g3', title: 'Ants Checkpoint 2', due: '2026-10-21T23:59' },
    { id: 'g4', title: 'Scheme', due: '2026-08-24T23:59' },
  ];
  const website = [
    { id: 'w1', title: 'Project 1', due: '2026-09-17', html_url: 'https://cs61a.org/fa26/projects/hog/', source: 'website' },
    { id: 'w2', title: 'Project 1 Checkpoint 1', due: '2026-09-10', html_url: 'https://cs61a.org/fa26/projects/hog/', source: 'website' },
    { id: 'w3', title: 'Project 3 Checkpoint 2', due: '2026-10-21', html_url: 'https://cs61a.org/fa26/projects/ants/', source: 'website' },
    // Same topic but a different day, or no page of its own: not combined.
    { id: 'w4', title: 'Project 3 Checkpoint 1', due: '2026-10-16', html_url: 'https://cs61a.org/fa26/projects/ants/', source: 'website' },
    { id: 'w5', title: 'Quiz 1', due: null, html_url: 'https://cs61a.org/fa26/', source: 'website' },
  ];
  const combined = combineSourceAssignments(gradescope, website);
  assert.deepEqual(
    combined.map(item => [item.title, item.source, [...(item.source_ids || [item.id])].sort().join(',')]),
    [
      ['Hog', 'gradescope', 'g1,w1'],
      ['Hog Checkpoint', 'gradescope', 'g2,w2'],
      ['Ants Checkpoint 2', 'gradescope', 'g3,w3'],
      ['Scheme', 'gradescope', 'g4'],
      ['Project 3 Checkpoint 1', 'website', 'w4'],
      ['Quiz 1', 'website', 'w5'],
    ],
  );
});

test('different website deliverables of one project are not merged into one item', () => {
  const site = (id, name, due) => ({ assignment_id: id, assignment_name: name, due, source: 'website', resources: [] });
  const { items, removedIds } = mergeDuplicateReviewItems([
    site('a', 'Project 4 Research Document', '2026-10-28'),
    site('b', 'Project 4 Artifact', '2026-11-13'),
    site('c', 'Project 4 Peer Comments', '2026-11-20'),
    // Two versions of one deadline (same day) still merge.
    site('d', 'Project 5', '2026-12-02'),
    site('e', 'Project 5 TypeScript', '2026-12-02'),
  ]);
  assert.deepEqual(items.map(item => [item.assignment_name, item.due]), [
    ['Project 4 Research Document', '2026-10-28'],
    ['Project 4 Artifact', '2026-11-13'],
    ['Project 4 Peer Comments', '2026-11-20'],
    ['Project 5', '2026-12-02'],
  ]);
  assert.deepEqual(removedIds, ['e']);
});

const shownAs = ({ items }) => items.map(item => [item.assignment_name, item.due, item.merged_versions?.length || 1]);

test('the parts of a project stay separate even when the site also names the whole project', () => {
  const site = (id, name, due) => staged(id, name, due, 'website');
  assert.deepEqual(shownAs(mergeDuplicateReviewItems([
    site('a', 'Project 4 Research Document', '2026-10-28'),
    site('b', 'Project 4 Artifact', '2026-11-13'),
    site('c', 'Project 4 Presentation', '2026-11-17'),
    // The same day is the same deadline; the same part without a date is that part.
    site('d', 'Project 4', '2026-11-13'),
    site('e', 'Project 4 Presentations', null),
  ])), [
    ['Project 4 Research Document', '2026-10-28', 1],
    ['Project 4 Artifact', '2026-11-13', 2],
    ['Project 4 Presentation', '2026-11-17', 2],
  ]);
});

test('Computer Quiz 1 and Paper Quiz 1 are two assignments, on one day or on two', () => {
  const quizzes = [['Computer Quiz 1', '2026-11-12'], ['Paper Quiz 1', '2026-11-17'], ['Computer Quiz 2', '2026-12-01'], ['Paper Quiz 2', '2026-12-01'],
    ['Computer Quiz 3', '2026-12-10'], ['Paper Quiz 3', null]];
  const site = quizzes.map(([name, due], n) => staged(`q${n}`, name, due, 'website'));
  assert.deepEqual(shownAs(mergeDuplicateReviewItems(site)), quizzes.map(([name, due]) => [name, due, 1]));
  // Two that a later sync finds are told apart by the published ones.
  assert.deepEqual(shownAs(mergeDuplicateReviewItems(site.slice(2, 4), () => false, site.slice(0, 2))), [
    ['Computer Quiz 2', '2026-12-01', 1], ['Paper Quiz 2', '2026-12-01', 1]]);
  assert.equal(publishedNameReasons(site.slice(0, 1), site.slice(1)).size, 0);
  assert.equal(publishedNameReasons(site.slice(0, 1), [...site.slice(1), staged('old', 'Quiz 1 (Computer)', '2026-11-12', 'website')]).size, 1);
  // Two entries of one of them are still one, whichever way they are written.
  assert.deepEqual(shownAs(mergeDuplicateReviewItems([...site.slice(0, 2), staged('again', 'Quiz 1 (Computer)', '2026-11-12', 'website')])), [
    ['Computer Quiz 1', '2026-11-12', 2], ['Paper Quiz 1', '2026-11-17', 1]]);
});

test('each sort of quiz goes with its own on Gradescope', () => {
  const site = [web('w1', 'Computer Quiz 1', '2026-11-12'), web('w2', 'Paper Quiz 1', '2026-11-17'), web('w3', 'Computer Quiz 2', '2026-12-01'),
    web('w4', 'Paper Quiz 2', '2026-12-01')];
  const together = gradescope => combineSourceAssignments(gradescope, site).map(item => [item.title, item.source_ids?.length || 1]);
  assert.deepEqual(together([gs('g1', 'Paper Quiz 1', '2026-11-17T23:59:00-08:00'), gs('g2', 'Computer Quiz 2', '2026-12-01T23:59:00-08:00')]), [
    ['Paper Quiz 1', 2], ['Computer Quiz 2', 2], ['Computer Quiz 1', 1], ['Paper Quiz 2', 1]]);
  // A plain "Quiz 1" is the one due that day. A plain "Quiz 2" could be either, so nothing is lost.
  assert.deepEqual(together([gs('g1', 'Quiz 1', '2026-11-17T23:59:00-08:00'), gs('g2', 'Quiz 2', '2026-12-01T23:59:00-08:00')]), [
    ['Quiz 1', 2], ['Quiz 2', 1], ['Computer Quiz 1', 1], ['Computer Quiz 2', 1], ['Paper Quiz 2', 1]]);
});

test('words before a name that are no count of their own change nothing', () => {
  // CS 61B's "Coding HW2" and "Theory HW4" share one count, and both are the website's "Homework".
  const together = combineSourceAssignments(
    [gs('g1', 'Coding HW3: IntLists', '2026-09-14T23:59:00-07:00'), gs('g2', 'Theory HW4', '2026-09-21T23:59:00-07:00')],
    [web('w1', 'Homework 3', '2026-09-14'), web('w2', 'Homework 4', '2026-09-21')],
  );
  assert.deepEqual(together.map(item => item.source_ids.length), [2, 2]);
  // Gradescope's two halves on two days are two deadlines. The website's plain name still finds its own.
  const halves = combineSourceAssignments(
    [gs('g1', 'Written HW1', '2026-09-10T23:59:00-07:00'), gs('g2', 'Coding HW1', '2026-09-12T23:59:00-07:00')], [web('w1', 'Homework 1', '2026-09-10')],
  );
  assert.deepEqual(halves.map(item => [item.title, item.source_ids]), [['Written HW1', ['g1', 'w1']], ['Coding HW1', ['g2']]]);
  // Two halves of one homework, always due together, are versions of it.
  assert.deepEqual(shownAs(mergeDuplicateReviewItems([
    staged('a', 'Written Homework 1', '2026-09-10', 'website'), staged('b', 'Coding Homework 1', '2026-09-10', 'website'),
    staged('c', 'Written Homework 2', '2026-09-17', 'website'), staged('d', 'Coding Homework 2', '2026-09-17', 'website'),
  ])), [['Homework 1', '2026-09-10', 2], ['Homework 2', '2026-09-17', 2]]);
});

test('one name on two days is one item whose sources disagree', () => {
  const { items } = mergeDuplicateReviewItems([
    staged('a', 'Project 4', '2026-11-13', 'website'), staged('b', 'Project 4', '2026-11-20', 'website'),
  ]);
  assert.deepEqual(items.map(item => [item.assignment_name, item.due, item.review_reasons]), [
    ['Project 4', null, ['Versions are due on different days. Use Edit to choose the due date.']],
  ]);
});

test('a resubmission has a deadline of its own', () => {
  const again = gs('2', 'Project 1 RESUBMISSION: Wordle-lite', '2026-09-30');
  // The project was extended on Gradescope: still the project, never its resubmission.
  const combined = combineSourceAssignments([gs('1', 'Project 1: Wordle-lite', '2026-09-18'), again], [web('w', 'Project 1', '2026-09-16')]);
  assert.deepEqual(combined.map(item => [item.title, item.due, item.source_ids]), [
    ['Project 1: Wordle-lite', '2026-09-18', ['1', 'w']], ['Project 1 RESUBMISSION: Wordle-lite', '2026-09-30', ['2']],
  ]);
  assert.deepEqual(shownAs(mergeDuplicateReviewItems([
    staged('1', 'Project 1: Wordle-lite', '2026-09-30'), staged('2', 'Project 1 RESUBMISSION: Wordle-lite', '2026-09-30'),
  ])).length, 2, 'even when both are due the same day');
});

test('each part of a project on Gradescope goes with that part on the website', () => {
  const combined = combineSourceAssignments([
    gs('1', 'Project 4: Research Document', '2026-10-28'), gs('2', 'Project 4: Artifact', '2026-11-13'),
    gs('3', 'Project 4 Comments', '2026-11-19'), gs('4', 'Project 4: Makeup Presentations', '2026-11-13'),
    gs('5', 'Project 5: Final Project Proposal', '2026-11-06'), gs('6', 'Project 5: Final Project Submission', '2026-12-07'),
  ], [
    web('a', 'Project 4 Research Document', '2026-10-28'), web('b', 'Project 4 Artifact', '2026-11-13'),
    web('c', 'Project 4 Presentation', '2026-11-17'), web('d', 'Project 4 Peer Comments', '2026-11-20'),
    // The website's own name for Gradescope's Project 5.
    web('e', 'Final Project Proposals', '2026-11-06'), web('f', 'Final Project', '2026-12-07'), web('g', 'Final Project Oral Exams', '2026-12-11'),
  ]);
  assert.deepEqual(combined.map(item => (item.source_ids || [item.id]).join('+')), ['1+a', '2+b', '3+d', '4', '5+e', '6+f', 'c', 'g']);
  assert.match(combined[2].review_reasons[0], /Gradescope’s due date is used/, 'the comments are due on two days');
});

test('a placeholder date on Gradescope does not beat the website’s', () => {
  const outside = outsideTermChecker('Fall 2026');
  const [item] = combineSourceAssignments([gs('1', 'Postterm 3', '2050-11-05')], [web('w', 'Postterm 3', '2026-12-13')], outside);
  assert.deepEqual([item.due, item.review_reasons], ['2026-12-13', undefined]);
  const { items } = mergeDuplicateReviewItems([
    staged('1', 'Postterm 3: with Snap! (HOFs)', '2050-11-05'), staged('w', 'Postterm 3', '2026-12-13', 'website'),
  ], outside);
  assert.deepEqual(items.map(({ assignment_name: name, due }) => [name, due]), [['Postterm 3', '2026-12-13']]);
});

test('a part of a project is not “Already in Course” because of another part', () => {
  const published = [staged('p', 'Project 4 Artifact', '2026-11-13')];
  const found = [staged('a', 'Project 4 Peer Comments', '2026-11-20'), staged('b', 'Project 4: Artifact', '2026-11-14'), staged('c', 'Project 4', '2026-11-20')];
  assert.deepEqual([...publishedNameReasons(found, published).keys()], ['b', 'c']);
});

test('where a date was found is kept only as a page, a web address and some of its words', () => {
  const due_source = { page: 'Syllabus', url: 'https://cs.edu/syllabus/', text: 'Quest 1 | Due: SUN 9/27' };
  assert.deepEqual(dateSources({ due_source, release_source: { ...due_source, extra: 1 } }), { due_source, release_source: due_source });
  assert.equal(dateSources({ due_source: { ...due_source, text: 'x'.repeat(900) } }).due_source.text.length, 400);
  for (const bad of [null, 'Syllabus', { ...due_source, url: 'javascript:alert(1)' }, { ...due_source, page: '' }, { page: 'Syllabus' }]) {
    assert.deepEqual(dateSources({ due_source: bad }), {});
  }
  const [item] = combineSourceAssignments([gs('1', 'Quest 1', '2026-09-27')], [{ ...web('w', 'Quest 1', '2026-09-27'), due_source }]);
  assert.deepEqual(item.merged_versions.map(version => version.due_source), [undefined, due_source], 'on the website’s version');
});

const link = (type, name, url) => ({ resource_type: type, resource_name: name, link: url });

test('found resources are offered only when the assignment lacks that kind and never had the link', () => {
  const item = {
    resources: [link('Link', 'Assignment Link', 'https://cs.edu/hw1/'), link('Video', 'My Video', 'https://youtu.be/mine')],
    dismissed_resources: ['https://cs.edu/old.pdf'],
  };
  assert.deepEqual(missingResources(item, [
    link('Link', 'Assignment Link', 'https://cs.edu/hw1-new/'), // it has one
    link('Video', 'Lecture 3', 'https://youtu.be/three'), // the instructor picked a video already
    link('Reading', 'Old', 'https://cs.edu/old.pdf'), // turned down before
    link('Reading', 'Ch 1', 'https://cs.edu/ch1.html'),
    link('Reading', 'Ch 1 again', 'https://cs.edu/ch1.html'),
    link('Link', 'Starter Guide', 'https://cs.edu/guide/'),
  ]).map(resource => resource.resource_name), ['Ch 1', 'Starter Guide']);
  assert.deepEqual(missingResources({}, []), []);
});

test('links an instructor removes are remembered until they add them back', () => {
  const item = { resources: [link('Reading', 'A', 'https://cs.edu/a'), link('Reading', 'B', 'https://cs.edu/b')] };
  const removed = dismissedByEdit(item, [item.resources[1]]);
  assert.equal(removed.length, 1);
  const after = { resources: [item.resources[1]], dismissed_resources: removed };
  assert.deepEqual(missingResources({ ...after, resources: [] }, item.resources).map(found => found.resource_name), ['B']);
  assert.deepEqual(dismissedByEdit(after, item.resources), []);
});

test('a website source found later does not bring back a removed link', () => {
  const guide = link('Link', 'Guide', 'https://cs.edu/guide');
  const page = link('Link', 'Assignment Link', 'https://cs.edu/hw1');
  const stored = {
    assignment_id: 'g1', assignment_name: 'Homework 1', due: '2026-09-15', source: 'gradescope', resources: [],
    dismissed_resources: dismissedByEdit({ resources: [guide] }, []),
  };
  const updates = withWebsiteSource(stored, [{ source: 'website', due: '2026-09-15', resources: [page, guide] }], ['w1']);
  assert.deepEqual(updates.resources, [page]);
  assert.deepEqual(mergeResources([page], [page, guide]), [page, guide]);
});

test('a due time with no time zone is Berkeley time, whatever zone the server is in', async () => {
  const { dueDay } = await import('./combineSources.js');
  assert.equal(dueDay('2026-09-17T23:59'), '2026-09-17');
  assert.equal(dueDay('2026-09-17T00:30:00'), '2026-09-17');
  assert.equal(dueDay('2026-09-17 08:00'), '2026-09-17');
  // With a zone, it's converted to Berkeley's day.
  assert.equal(dueDay('2026-09-18T05:00:00Z'), '2026-09-17');
  assert.equal(dueDay('2026-09-17T23:59:00-07:00'), '2026-09-17');
});

test('a link added to a list goes to its place in the count', () => {
  const list = names => names.map(name => link('Link', name, `https://bio.example.edu/${encodeURIComponent(name)}`));
  const added = (current, more) => addResources(list(current), list(more)).map(resource => resource.resource_name);
  assert.deepEqual(
    added(['Assignment Link', 'Ch 14.2: Means', 'Lecture 9: Cells', 'Lecture 11: Maps'],
      ['Lecture 10: Genes', 'Ch 14.10: Sums', 'Lecture 8: Rows', 'Lecture 12: Trees', 'Ch 14.1: Tables', 'Study Guide', 'Lecture 9: Cells']),
    ['Assignment Link', 'Ch 14.1: Tables', 'Ch 14.2: Means', 'Ch 14.10: Sums',
      'Lecture 8: Rows', 'Lecture 9: Cells', 'Lecture 10: Genes', 'Lecture 11: Maps', 'Lecture 12: Trees', 'Study Guide'],
  );
  // What has no number, or nothing but one, just joins the end, and nobody's own order changes.
  assert.deepEqual(added(['Notes', 'Lecture 5', 'Lecture 4'], ['Guide', '3', '2']), ['Notes', 'Lecture 5', 'Lecture 4', 'Guide', '3', '2']);
  assert.deepEqual(added([], ['Lecture 2', 'Lecture 1']), ['Lecture 1', 'Lecture 2']);
});
