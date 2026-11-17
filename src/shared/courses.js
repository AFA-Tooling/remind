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

/**
 * A valid type id: the one given (from the website reader or the instructor)
 * or, failing that, the first type whose words begin a word of the title
 * ("Problem Set 3" -> homework, "Midterm Exam" -> midterm), else "other".
 */
export function assignmentTypeFor(title, given) {
  const types = assignmentTypes();
  const wanted = String(given || '').trim().toLowerCase();
  if (types.some(type => type.id === wanted)) return wanted;
  const name = String(title || '').toLowerCase();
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

/**
 * Keep only category keys that belong to the course.
 */
export function sanitizeCategoryPrefs(courseCode, incoming) {
  const defaults = defaultCategoryPrefs(courseCode);
  const src = incoming && typeof incoming === 'object' ? incoming : {};
  const out = {};
  for (const id of Object.keys(defaults)) {
    out[id] = !!src[id];
  }
  return out;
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
