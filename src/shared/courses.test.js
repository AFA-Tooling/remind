import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assignmentTypeFor,
  customType,
  defaultCourseCode,
  defaultCategoryPrefs,
  publicCourseConfig,
  sanitizeCategoryPrefs,
  sanitizeExtraReminderDays,
  sanitizeMainReminderOff,
  mergeCategoryPrefs,
  listCourseCodes,
  studentCourseCodes,
  studentCoursePrefs,
  studentSettingsFor,
  usesPerCourseSettings,
  categoryIdsForCourses,
  sanitizeCourseSettings,
  BCOURSES_SETTINGS_KEY,
} from './courses.js';

const ALL_ON_61A = { lab: true, homework: true, quiz: true, project: true };
const ALL_ON_61C = { lab: true, homework: true, project: true };

test('a final report is not the final exam', () => {
  const types = titles => Object.fromEntries(titles.map(title => [title, assignmentTypeFor(title)]));
  assert.deepEqual(types(['Final Report', 'Final Group Presentation', 'Final Project Report', 'Project 1 Final Report']), {
    'Final Report': 'other', 'Final Group Presentation': 'other', 'Final Project Report': 'project', 'Project 1 Final Report': 'project',
  });
  for (const exam of ['Final', 'Final Exam', 'Final (Alternate)', 'Final - Version A', 'Final Part 2', 'Final Retake', 'Final Exam Submission']) {
    assert.equal(assignmentTypeFor(exam), 'exam', exam);
  }
  assert.equal(assignmentTypeFor('Final Report', 'project'), 'project'); // the type the website gives comes first
});

test('default course is CS61A', () => {
  assert.equal(defaultCourseCode(), 'CS61A');
});

test('listCourseCodes returns every configured course, sorted', () => {
  const codes = listCourseCodes();
  assert.ok(codes.includes('CS61A'));
  assert.deepEqual(codes, [...codes].sort());
});

test('default category prefs match legacy keys', () => {
  assert.deepEqual(defaultCategoryPrefs('CS61A'), {
    lab: true,
    homework: true,
    quiz: true,
    project: true,
  });
});

test('public course config exposes UI fields', () => {
  const cfg = publicCourseConfig('CS61A');
  assert.equal(cfg.course_code, 'CS61A');
  assert.equal(cfg.display_name, 'CS 61A');
  assert.equal(cfg.categories.length, 4);
  assert.equal(cfg.features.project_early_reminder.enabled, true);
  assert.equal(cfg.features.release_reminder.enabled, true);
});

test('sanitize drops unknown category keys', () => {
  assert.deepEqual(
    sanitizeCategoryPrefs('CS61A', { lab: false, homework: true, nonsense: true }),
    {
      lab: false,
      homework: true,
      quiz: false,
      project: false,
    },
  );
});

test('merge preserves known prefs and defaults new ones on', () => {
  assert.deepEqual(mergeCategoryPrefs('CS61A', { lab: false }), {
    lab: false,
    homework: true,
    quiz: true,
    project: true,
  });
});

// --- studentCourseCodes (mirrors test_courses.py) ---------------------------

test('course codes: legacy single course', () => {
  assert.deepEqual(studentCourseCodes({ course_code: 'CS61A' }), ['CS61A']);
});

test('course codes: new list is normalized and de-duplicated', () => {
  const student = { course_codes: [' cs61a', 'CS61A', 'CS61C', ''], course_code: 'CS10' };
  assert.deepEqual(studentCourseCodes(student), ['CS61A', 'CS61C']);
});

test('course codes: empty when the student has no course', () => {
  assert.deepEqual(studentCourseCodes({}), []);
  assert.deepEqual(studentCourseCodes({ course_code: '' }), []);
  assert.deepEqual(studentCourseCodes(null), []);
});

test('course codes: an empty list wins over a stale legacy field', () => {
  assert.deepEqual(studentCourseCodes({ course_codes: [], course_code: 'CS61A' }), []);
});

// --- studentCoursePrefs -----------------------------------------------------

test("prefs: the student's own course", () => {
  const student = {
    course_code: 'CS61A',
    category_prefs: { lab: false },
    project_early_reminder: true,
    release_reminder: false,
  };
  assert.deepEqual(studentCoursePrefs(student, 'CS61A'), {
    category_prefs: { ...ALL_ON_61A, lab: false },
    project_early_reminder: true,
    release_reminder: false,
  });
});

test('prefs: the same settings apply to every course', () => {
  const student = {
    course_code: 'CS61A',
    course_codes: ['CS61A', 'CS61C'],
    category_prefs: { lab: false, quiz: false },
    project_early_reminder: true,
    release_reminder: false,
  };
  assert.deepEqual(studentCoursePrefs(student, 'cs61c'), {
    category_prefs: { ...ALL_ON_61C, lab: false }, // CS61C has no quiz category
    project_early_reminder: true,
    release_reminder: false,
  });
});

test('prefs: missing fields follow the pipeline defaults', () => {
  assert.deepEqual(studentCoursePrefs({}, 'CS61C'), {
    category_prefs: ALL_ON_61C,
    project_early_reminder: false,
    release_reminder: true,
  });
});

// --- sanitizeExtraReminderDays ----------------------------------------------

const EMPTY_CS61A_EXTRAS = {
  other: [], lab: [], homework: [], quiz: [], project: [],
};

test('extra reminder days: keeps valid days for course types and other', () => {
  assert.deepEqual(
    sanitizeExtraReminderDays('CS61A', { project: [1], other: [0] }),
    { ...EMPTY_CS61A_EXTRAS, project: [1], other: [0] },
  );
});

test('extra reminder days: every row is written, empty when unset', () => {
  // set({merge:true}) merges nested maps, so cleared rows must be sent as [].
  assert.deepEqual(sanitizeExtraReminderDays('CS61A', {}), EMPTY_CS61A_EXTRAS);
});

test('extra reminder days: drops bad values, dedupes, sorts high to low', () => {
  const out = sanitizeExtraReminderDays('CS61A', {
    project: [1, 3, 1, 0, 6, -1, 2.5, '2', true, null],
  });
  assert.deepEqual(out.project, [3, 1, 0]);
});

test('extra reminder days: drops types that are not in the course', () => {
  const out = sanitizeExtraReminderDays('CS61A', { postterm: [1], made_up: [2] });
  assert.equal('postterm' in out, false);
  assert.equal('made_up' in out, false);
});

test('extra reminder days: non-array row is treated as empty', () => {
  assert.deepEqual(sanitizeExtraReminderDays('CS61A', { project: 1 }).project, []);
});

test('extra reminder days: unknown course only gets the other row', () => {
  assert.deepEqual(
    sanitizeExtraReminderDays('NOPE', { project: [1], other: [2] }),
    { other: [2] },
  );
  assert.deepEqual(sanitizeExtraReminderDays(null, { other: [2] }), { other: [2] });
});

test('extra reminder days: uses each course\'s own types', () => {
  const out = sanitizeExtraReminderDays('CS10', { postterm: [1], lab: [2] });
  assert.deepEqual(out.postterm, [1]);
  assert.equal('lab' in out, false);
});

test('extra reminder days: non-object input returns null', () => {
  assert.equal(sanitizeExtraReminderDays('CS61A', null), null);
  assert.equal(sanitizeExtraReminderDays('CS61A', [1, 2]), null);
  assert.equal(sanitizeExtraReminderDays('CS61A', 'project'), null);
});

test('main reminder off: keeps course types and other, lowercased, deduped, sorted', () => {
  assert.deepEqual(
    sanitizeMainReminderOff('CS61A', ['project', 'Other', 'project', ' lab ']),
    ['lab', 'other', 'project'],
  );
});

test('main reminder off: drops unknown types and non-strings', () => {
  assert.deepEqual(sanitizeMainReminderOff('CS61A', ['nope', 3, null, 'quiz']), ['quiz']);
  assert.deepEqual(sanitizeMainReminderOff('NOT_A_COURSE', ['project', 'other']), ['other']);
});

test('main reminder off: non-array input returns null', () => {
  assert.equal(sanitizeMainReminderOff('CS61A', 'project'), null);
  assert.equal(sanitizeMainReminderOff('CS61A', { project: true }), null);
  assert.deepEqual(sanitizeMainReminderOff('CS61A', []), []);
});

// --- per-course settings -----------------------------------------------------

const TWO_COURSES = { course_codes: ['CS61A', 'CS61C'], days_before_deadline: 3 };

test('per-course settings only when unsynced with two or more courses', () => {
  assert.equal(usesPerCourseSettings({ ...TWO_COURSES }), false);
  assert.equal(usesPerCourseSettings({ ...TWO_COURSES, sync_all_courses: true }), false);
  assert.equal(usesPerCourseSettings({ ...TWO_COURSES, sync_all_courses: false }), true);
  assert.equal(usesPerCourseSettings({ course_codes: ['CS61A'], sync_all_courses: false }), false);
});

test('studentSettingsFor overlays only setting fields, never the doc itself', () => {
  const student = { ...TWO_COURSES, email: 'a@b.edu', sync_all_courses: false, course_settings: {
    CS61C: { days_before_deadline: 1, email: 'evil@x.com' },
  } };
  const view = studentSettingsFor(student, 'cs61c');
  assert.equal(view.days_before_deadline, 1);
  assert.equal(view.email, 'a@b.edu');
  assert.equal(student.days_before_deadline, 3);
  assert.equal(studentSettingsFor(student, 'CS61A'), student, 'no entry: shared settings');
});

test('studentCoursePrefs uses a course\'s own settings when unsynced', () => {
  const student = { ...TWO_COURSES, category_prefs: { lab: false }, sync_all_courses: false,
    course_settings: { CS61C: { category_prefs: { lab: true, homework: false } } } };
  assert.deepEqual(studentCoursePrefs(student, 'CS61C').category_prefs, { lab: true, homework: false, project: true });
  assert.equal(studentCoursePrefs(student, 'CS61A').category_prefs.lab, false);
});

test('categoryIdsForCourses is the union, in first-seen order', () => {
  assert.deepEqual(categoryIdsForCourses(['CS61C', 'CS61A']), ['lab', 'homework', 'project', 'quiz']);
  assert.deepEqual(categoryIdsForCourses(['NOPE']), []);
});

test('sanitizeCategoryPrefs with several courses keeps every course\'s types', () => {
  assert.deepEqual(
    sanitizeCategoryPrefs(['CS61A', 'CS61C'], { lab: false, quiz: true, bogus: true }),
    { lab: false, homework: false, quiz: true, project: false },
  );
});

test('sanitizeCourseSettings keeps only the student\'s courses and bCourses', () => {
  const out = sanitizeCourseSettings(['CS61A', 'CS61C'], {
    CS61C: { days_before: 9, category_prefs: { quiz: true } },
    [BCOURSES_SETTINGS_KEY]: { days_before: -2, extra_reminder_days: { other: [1, 'x', 7] } },
    CS10: { days_before: 1 },
  }, 3);
  assert.deepEqual(Object.keys(out).sort(), ['BCOURSES', 'CS61C']);
  assert.equal(out.CS61C.days_before_deadline, 5);
  assert.deepEqual(out.CS61C.category_prefs, { lab: false, homework: false, project: false });
  assert.deepEqual(out.BCOURSES, { days_before_deadline: 0, extra_reminder_days: { other: [1] }, main_reminder_off: [] });
  assert.equal(sanitizeCourseSettings(['CS61A'], 'nope', 3), null);
});

test('surveys and vitamins have types, and an instructor can type in their own', () => {
  assert.equal(assignmentTypeFor('Vitamin 3'), 'vitamin');
  assert.equal(assignmentTypeFor('Mid-Semester Survey'), 'survey');
  assert.equal(assignmentTypeFor('Homework 5 Survey'), 'survey');
  assert.equal(assignmentTypeFor('Midterm Survey'), 'survey');
  assert.equal(assignmentTypeFor('Survey Project'), 'project');

  assert.equal(assignmentTypeFor('Homework 1', 'custom:  Reading   Response '), 'custom:Reading Response');
  assert.equal(assignmentTypeFor('RR 1', 'custom:quizzes'), 'quiz'); // one of the shared types after all
  assert.equal(assignmentTypeFor('RR 1', 'custom:Other'), 'other');
  assert.equal(assignmentTypeFor('Homework 1', 'custom: !! '), 'homework');
  assert.equal(customType('custom:Reading Response').id, 'custom-reading-response');
  assert.equal(customType(`custom:${'x'.repeat(80)}`).name.length, 30);
  assert.equal(customType('homework'), null);
});
