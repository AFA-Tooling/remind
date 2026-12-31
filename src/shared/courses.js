/**
 * Per-course config loader (mirrors services/shared/courses.py).
 * Source of truth: services/shared/courses.json
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const COURSES_JSON = path.join(__dirname, '../../services/shared/courses.json');

let cached = null;

export function loadCoursesConfig() {
  if (!cached) {
    cached = JSON.parse(fs.readFileSync(COURSES_JSON, 'utf-8'));
  }
  return cached;
}

/** Reset cache — for tests only. */
export function _resetCoursesCache() {
  cached = null;
}

export function defaultCourseCode() {
  return loadCoursesConfig().default_course_code || 'CS61A';
}

export function listCourseCodes() {
  return Object.keys(loadCoursesConfig().courses || {}).sort();
}

// Courses instructors created in My Courses, saved in Firestore
// (course_configs/{code}) in the same shape as a courses.json entry.
export const INSTRUCTOR_COURSES_COLLECTION = 'course_configs';
const instructorCourses = new Map(); // code -> { course, loadedAt }
const INSTRUCTOR_COURSE_TTL_MS = 60 * 1000;

export function registerCourse(courseCode, course) {
  const code = String(courseCode || '').trim().toUpperCase();
  if (!code) return;
  if (course) instructorCourses.set(code, { course, loadedAt: Date.now() });
  else instructorCourses.delete(code);
}

/**
 * Makes an instructor-created course visible to getCourse() before it is used.
 * Courses in courses.json need nothing; others are read at most once a minute.
 */
export async function loadCourse(db, courseCode) {
  const code = String(courseCode || '').trim().toUpperCase();
  if (!code || loadCoursesConfig().courses?.[code]) return;
  const cached = instructorCourses.get(code);
  if (cached && Date.now() - cached.loadedAt < INSTRUCTOR_COURSE_TTL_MS) return;
  try {
    const snap = await db.collection(INSTRUCTOR_COURSES_COLLECTION).doc(code).get();
    registerCourse(code, snap.exists ? snap.data() : null);
  } catch (error) {
    console.error(`Could not load course ${code}:`, error);
  }
}

/** loadCourse for every course a student is in. */
export async function loadCourses(db, courseCodes) {
  await Promise.all([...new Set(courseCodes || [])].map(code => loadCourse(db, code)));
}

export function getCourse(courseCode) {
  const code = String(courseCode || '').trim().toUpperCase();
  if (!code) return null;
  return loadCoursesConfig().courses?.[code] || instructorCourses.get(code)?.course || null;
}

/** The assignment types instructor courses use (ids shared with CS61A, CS10, CS61C). */
export function assignmentTypes() {
  return loadCoursesConfig().assignment_types || [];
}

// "lab" matches "Lab 4", "Labs" and "lab4", never "Labor Day".
function typeWordPattern(word) {
  const escaped = String(word).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z])${escaped}(s|es)?($|[^a-z])`);
}

// "Final Report" and "Final Group Presentation" are not the final exam.
const NOT_THE_FINAL = /\bfinal\b(?=\s+(?:(?!exam)\w+\s+)?(?:project|report|presentation|paper|essay|proposal|draft|reflection|poster|demo|portfolio|write-?up|artifact|submission|video|slide)s?\b)/g;

// "Midterm Survey" and "Homework 5 Survey" are surveys, whatever else they name.
const ENDS_IN_SURVEY = /\bsurveys?(?:\s+#?\d+)?\s*$/;

// A type an instructor typed in is stored on the assignment as "custom:Reading Response".
const CUSTOM_TYPE = /^custom:/i;
const MAX_TYPE_NAME_LENGTH = 30;

/**
 * A type an instructor typed in, as { value, id, name, label }: "value" is what the
 * assignment stores, "id" the key of the students' settings (the same for "Reading
 * Response" and "reading  response"). Null for anything else.
 */
export function customType(given) {
  if (!CUSTOM_TYPE.test(String(given || ''))) return null;
  const typed = String(given).replace(CUSTOM_TYPE, '').normalize('NFC').replace(/[\p{C}\s]+/gu, ' ').trim();
  const name = [...typed].slice(0, MAX_TYPE_NAME_LENGTH).join('').trim();
  const slug = name.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
  return slug ? { value: `custom:${name}`, id: `custom-${slug}`, name, label: name } : null;
}

/** The shared type a typed-in name already means ("quizzes" -> quiz), if any. */
function sharedTypeNamed(name) {
  const wanted = name.toLowerCase();
  return assignmentTypes().find(({ id, name: own, label, keywords }) =>
    [id, own, label, ...(keywords || [])].some(word => word.toLowerCase() === wanted));
}

/**
 * A valid type: the one given (from the website reader or the instructor, who may
 * have typed their own) or, failing that, the first type whose words begin a word of
 * the title ("Problem Set 3" -> homework, "Midterm Exam" -> midterm), else "other".
 */
export function assignmentTypeFor(title, given) {
  const types = assignmentTypes();
  const custom = customType(given);
  if (custom) return sharedTypeNamed(custom.name)?.id || custom.value;
  const wanted = String(given || '').trim().toLowerCase();
  if (types.some(type => type.id === wanted)) return wanted;
  const name = String(title || '').toLowerCase().replace(NOT_THE_FINAL, ' ');
  if (ENDS_IN_SURVEY.test(name)) return 'survey';
  for (const type of types) {
    if ((type.keywords || []).some(word => typeWordPattern(word).test(name))) {
      return type.id;
    }
  }
  return 'other';
}

export function defaultCategoryPrefs(courseCode) {
  const course = getCourse(courseCode) || getCourse(defaultCourseCode()) || {};
  const prefs = {};
  for (const cat of course.categories || []) {
    const id = String(cat.id || '').trim().toLowerCase();
    if (id) prefs[id] = true;
  }
  return prefs;
}

/**
 * Merge saved prefs onto the course's category set.
 * Unknown keys from an old course are dropped; new categories default to on.
 */
export function mergeCategoryPrefs(courseCode, existingPrefs) {
  const defaults = defaultCategoryPrefs(courseCode);
  const saved = existingPrefs && typeof existingPrefs === 'object' ? existingPrefs : {};
  const merged = {};
  for (const id of Object.keys(defaults)) {
    merged[id] = saved[id] !== false;
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Reading a student's courses and their reminder settings.
//
// Student docs are moving from one course per student to several:
//
//   old shape:  course_code: "CS61A"
//   new shape:  course_codes: ["CS61A", "CS61C"]   (course_code is still kept,
//                                                  set to one of the courses)
//
// Reminder settings: the top-level fields of the doc (days_before_deadline,
// category_prefs, extra_reminder_days, main_reminder_off, project_early_reminder,
// release_reminder) are the student's "all courses" settings. A student in two
// or more courses can untick "Use the same settings for all my courses"
// (sync_all_courses: false); each course then uses its own entry in
// course_settings, keyed by course code, plus BCOURSES_SETTINGS_KEY for bCourses
// assignments. A course without an entry falls back to the top-level settings.
// See studentSettingsFor().
//
// Production holds the old shape until every student has synced, so readers go
// through these helpers, which accept both. Mirrors services/shared/courses.py -
// keep the two in sync.
// ---------------------------------------------------------------------------

function normalizeCode(code) {
  return String(code || '').trim().toUpperCase();
}

/**
 * Every course the student is enrolled in, normalized and de-duplicated.
 * The new `course_codes` list wins whenever it exists, even if empty, so a
 * stale legacy `course_code` can't re-enroll a student removed from every
 * course. Without the list, falls back to the legacy single `course_code`.
 */
export function studentCourseCodes(student) {
  const s = student || {};
  const codes = Array.isArray(s.course_codes) ? s.course_codes : [s.course_code];
  const result = [];
  for (const code of codes) {
    const normalized = normalizeCode(code);
    if (normalized && !result.includes(normalized)) result.push(normalized);
  }
  return result;
}

// Key in course_settings for bCourses (Canvas) assignments. Not a course code,
// so it can never collide with a real one.
export const BCOURSES_SETTINGS_KEY = 'BCOURSES';

// Fields a course_settings entry can override.
export const COURSE_SETTING_FIELDS = [
  'days_before_deadline',
  'category_prefs',
  'extra_reminder_days',
  'main_reminder_off',
  'project_early_reminder',
  'release_reminder',
];

/**
 * True when the student keeps separate settings for each course: only an
 * explicit sync_all_courses false, and only with two or more courses (the
 * settings page shows per-course settings only then).
 */
export function usesPerCourseSettings(student) {
  const s = student || {};
  return s.sync_all_courses === false && studentCourseCodes(s).length >= 2;
}

/**
 * The student doc as the reminder job sees it for one course (or for
 * BCOURSES_SETTINGS_KEY): with per-course settings on and a saved entry for
 * that key, the entry's fields replace the top-level ones. Otherwise the
 * student doc as is.
 */
export function studentSettingsFor(student, key) {
  const s = student || {};
  if (!usesPerCourseSettings(s)) return s;
  const all = s.course_settings;
  if (!all || typeof all !== 'object') return s;
  const entry = all[normalizeCode(key)];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return s;
  const view = { ...s };
  for (const field of COURSE_SETTING_FIELDS) {
    if (field in entry) view[field] = entry[field];
  }
  return view;
}

/**
 * The student's reminder settings, applied to one of their courses: that
 * course's own settings when the student keeps separate ones, otherwise the
 * shared ones. Category prefs are reshaped onto this course's categories (off
 * stays off where the category exists, anything unmentioned is on).
 */
export function studentCoursePrefs(student, courseCode) {
  const s = studentSettingsFor(student, courseCode);
  return {
    category_prefs: mergeCategoryPrefs(normalizeCode(courseCode), s.category_prefs),
    project_early_reminder: s.project_early_reminder === true,
    release_reminder: s.release_reminder !== false,
  };
}

/**
 * Category ids across several courses, in first-seen order, no duplicates.
 * Unknown courses add nothing.
 */
export function categoryIdsForCourses(courseCodes) {
  const ids = [];
  for (const code of courseCodes || []) {
    for (const cat of getCourse(code)?.categories || []) {
      const id = String(cat.id || '').trim().toLowerCase();
      if (id && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

/**
 * Keep only category keys that belong to the course. Given a list of course
 * codes, keeps the keys of any of those courses (the shared settings of a
 * student in several courses).
 */
export function sanitizeCategoryPrefs(courseCode, incoming) {
  const defaults = Array.isArray(courseCode)
    ? Object.fromEntries(categoryIdsForCourses(courseCode).map((id) => [id, true]))
    : defaultCategoryPrefs(courseCode);
  const src = incoming && typeof incoming === 'object' ? incoming : {};
  const out = {};
  for (const id of Object.keys(defaults)) {
    out[id] = !!src[id];
  }
  return out;
}

// Extra reminder days from the dashboard's "Advanced options" grid. The slider
// (days_before_deadline) is the main reminder; these only add days on top of it.
// Mirrors EXTRA_REMINDER_DAYS_FIELD / OTHER_REMINDER_KEY / MAX_REMINDER_DAYS in
// services/gradesync_input/db_fetch.py — keep the two in sync.
export const OTHER_REMINDER_KEY = 'other';
export const MAX_REMINDER_DAYS = 5;

/**
 * Clean an incoming extra_reminder_days object before saving.
 *
 * Keeps only the course's own category ids plus "other" (bCourses / uncategorized),
 * and only whole days in 0..MAX_REMINDER_DAYS, de-duplicated and sorted
 * high-to-low. Students with no known course get only the "other" row. Every
 * allowed row is present in the result, as [] when it has no extras.
 *
 * The slider day is deliberately NOT removed: extras are stored independently of
 * the slider, so a ticked extra survives the slider moving onto it and back off.
 * The daily job collapses an extra that equals the slider day into one reminder.
 *
 * Returns null when the input isn't a plain object, so callers can skip the write.
 */
function reminderRowIds(courseCode) {
  // A list of course codes means the union of their rows.
  const codes = Array.isArray(courseCode) ? courseCode : [courseCode];
  const allowed = new Set([OTHER_REMINDER_KEY]);
  for (const id of categoryIdsForCourses(codes)) allowed.add(id);
  return allowed;
}

export function sanitizeExtraReminderDays(courseCode, incoming) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return null;
  }
  const allowed = reminderRowIds(courseCode);

  const out = {};
  for (const id of allowed) {
    const days = Array.isArray(incoming[id]) ? incoming[id] : [];
    const clean = [...new Set(
      days.filter((d) => Number.isInteger(d) && d >= 0 && d <= MAX_REMINDER_DAYS),
    )].sort((a, b) => b - a);
    // Every allowed row is written, empty or not: settings.js saves with
    // set({merge: true}), which merges nested maps key-by-key, so a row left
    // out here would keep its old stored value instead of being cleared.
    out[id] = clean;
  }
  return out;
}

/**
 * Clean an incoming main_reminder_off list before saving: the assignment types
 * whose main (slider) reminder the student unticked in the Advanced options
 * grid, e.g. ["project"]. Keeps only the course's own category ids plus
 * "other", de-duplicated and sorted. Returns null when the input isn't an
 * array, so callers can skip the write.
 */
export function sanitizeMainReminderOff(courseCode, incoming) {
  if (!Array.isArray(incoming)) return null;
  const allowed = reminderRowIds(courseCode);
  return [...new Set(
    incoming
      .filter((id) => typeof id === 'string')
      .map((id) => id.trim().toLowerCase())
      .filter((id) => allowed.has(id)),
  )].sort();
}

export function publicCourseConfig(courseCode) {
  const course = getCourse(courseCode);
  if (!course) return null;
  const features = course.features || {};
  const projectEarly = features.project_early_reminder || {};
  const release = features.release_reminder || {};
  return {
    course_code: String(courseCode || '').trim().toUpperCase(),
    display_name: course.display_name || courseCode,
    categories: (course.categories || [])
      .filter((c) => c.id)
      .map((c) => ({
        id: c.id,
        label: c.label || c.name || c.id,
      })),
    features: {
      project_early_reminder: {
        enabled: !!projectEarly.enabled,
        ui_label:
          projectEarly.ui_label ||
          'Remind me a day earlier for projects',
      },
      release_reminder: {
        enabled: !!release.enabled,
        ui_label:
          release.ui_label || 'Notify me when a new assignment is released',
      },
    },
  };
}

/**
 * Clean one course_settings entry: `key` is one of the student's course codes
 * or BCOURSES_SETTINGS_KEY. Same rules as the matching top-level fields, scoped
 * to that course's categories and features. bCourses has no categories or
 * features, only its days and the "other" row. A missing days value falls back
 * to `fallbackDays`.
 */
export function sanitizeCourseSettingsEntry(key, incoming, fallbackDays) {
  const src = incoming && typeof incoming === 'object' && !Array.isArray(incoming) ? incoming : {};
  const code = normalizeCode(key);
  const rawDays = typeof src.days_before === 'number' ? src.days_before : src.days_before_deadline;
  const days = typeof rawDays === 'number' && Number.isFinite(rawDays)
    ? Math.max(0, Math.min(MAX_REMINDER_DAYS, Math.round(rawDays)))
    : fallbackDays;
  const out = { days_before_deadline: days };
  if (code === BCOURSES_SETTINGS_KEY) {
    const extras = Array.isArray(src.extra_reminder_days?.[OTHER_REMINDER_KEY])
      ? src.extra_reminder_days[OTHER_REMINDER_KEY] : [];
    out.extra_reminder_days = sanitizeExtraReminderDays(null, { [OTHER_REMINDER_KEY]: extras });
    out.main_reminder_off = sanitizeMainReminderOff(null, Array.isArray(src.main_reminder_off)
      ? src.main_reminder_off : []);
    return out;
  }
  const course = getCourse(code);
  if (!course) return null;
  out.category_prefs = sanitizeCategoryPrefs(code, src.category_prefs);
  out.extra_reminder_days = sanitizeExtraReminderDays(code, src.extra_reminder_days || {}) || {};
  out.main_reminder_off = sanitizeMainReminderOff(code, Array.isArray(src.main_reminder_off)
    ? src.main_reminder_off : []);
  const features = course.features || {};
  if (features.project_early_reminder?.enabled) {
    out.project_early_reminder = src.project_early_reminder === true;
  }
  if (features.release_reminder?.enabled) {
    out.release_reminder = src.release_reminder !== false;
  }
  return out;
}

/**
 * Clean an incoming course_settings object: keeps only the student's own
 * courses (and bCourses), each cleaned by sanitizeCourseSettingsEntry.
 * Returns null when the input isn't a plain object.
 */
export function sanitizeCourseSettings(courseCodes, incoming, fallbackDays) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return null;
  const allowed = [...studentCourseCodes({ course_codes: courseCodes || [] }), BCOURSES_SETTINGS_KEY];
  const out = {};
  for (const [rawKey, value] of Object.entries(incoming)) {
    const key = normalizeCode(rawKey);
    if (!allowed.includes(key)) continue;
    const clean = sanitizeCourseSettingsEntry(key, value, fallbackDays);
    if (clean) out[key] = clean;
  }
  return out;
}
