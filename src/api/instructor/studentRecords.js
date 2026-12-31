/**
 * Puts an instructor-created course into the records students already use, in
 * the same format as a hand-set-up course (deadlines.csv + upload scripts +
 * the Google Sheet roster):
 *
 *   deadlines/{CODE__Assignment_Name}          course_code, assignment_code, assignment_name, due, release, updated_at
 *   assignment_resources/{CODE__code__name}    course_code, assignment_code, assignment_name, resource_type, resource_name, link, position
 *   class_roster/{lowercase email}             name, email, course_codes (every course), course_code (one of them), updated_at
 *   assignment_submissions/{...}               assignment_name, name, sid, email, status, course_code, updated_at
 *   course_configs/{CODE}                      the course, shaped like a courses.json entry (types, rules, features)
 *
 * The student dashboard, the reminder job and the roster → students.course_codes
 * sync read these unchanged. Published items stay the instructor's working copy
 * in instructor_course_assignments; this module copies them out on every change.
 */

import {
  BCOURSES_SETTINGS_KEY,
  INSTRUCTOR_COURSES_COLLECTION,
  assignmentTypeFor,
  assignmentTypes,
  customType,
  getCourse,
  listCourseCodes,
  loadCourses,
  mergeCategoryPrefs,
  registerCourse,
  studentCourseCodes,
} from '../../shared/courses.js';
import { DEFAULT_TIME_ZONE as PROJECT_TZ, assignmentTimeZone, courseTimeZone, momentAt, wallClock } from '../../shared/timeZones.js';
import { dueDay, inCourseZone, withCourseRelease } from './combineSources.js';
import { MANUAL_STUDENTS, personDocId } from './staff.js';

const BATCH_LIMIT = 400;

/** Same doc ID as upload_deadlines_to_db.py and the admin deadlines API. */
export function deadlineDocId(courseCode, assignmentName) {
  return `${courseCode}__${assignmentName}`.replace(/[/ ]/g, '_');
}

/** Same doc ID as upload_resources_to_db.py. */
export function resourceDocId(courseCode, assignmentCode, resourceName) {
  return `${courseCode}__${assignmentCode}__${resourceName}`.replace(/[^\w]/g, '_');
}

/**
 * An assignment's due date in the deadlines format: naive Berkeley-local "YYYY-MM-DDTHH:MM:SS".
 * Times without a zone are in the assignment's or course's time zone. A day alone ("2026-09-01", how
 * instructors enter dates) is due at 23:59:59 there,
 * like the hand-written deadlines.csv. Null when it can't be read.
 */
export function toDeadlineDue(due, timeZone = PROJECT_TZ) {
  if (!due) return null;
  const text = String(due).trim();
  const local = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(:\d{2})?)?$/.exec(text);
  if (local) {
    const wallTime = local[2] ? `${local[1]}T${local[2]}${local[3] || ':00'}` : `${local[1]}T23:59:59`;
    return timeZone === PROJECT_TZ ? wallTime : wallClock(momentAt(wallTime, timeZone), PROJECT_TZ);
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : wallClock(parsed, PROJECT_TZ);
}

/** A release date's day on the course's calendar, or null. */
function releaseDayOf(assignment, course) {
  if (!assignment.release) return null;
  return inCourseZone({ timezone: assignmentTimeZone(assignment, course) }, () => dueDay(assignment.release));
}

/** A term's two-digit year. "2026-27" is its first year in fall, its second after that. */
function termYear(text, isFall) {
  const range = /(?<!\d)(\d{4})\s*[-–/]\s*(\d{4}|\d{2})(?!\d)/.exec(text);
  if (range) return range[isFall ? 1 : 2].slice(-2);
  return (/(?<!\d)\d{4}(?!\d)/.exec(text) || /(?<!\d)\d{2}(?!\d)/.exec(text))?.[0].slice(-2) || null;
}

// The last month of a season that starts in the calendar year it is named for.
const SEASON_ENDS = { WI: 3, SP: 5, SU: 8 };
const ONE_LETTER_SEASONS = { F: 'FA', S: 'SP', W: 'WI' };

/** The two-digit year of the season that is on now or comes next; other terms: this year. */
function comingYear(season, now) {
  const over = now.getMonth() + 1 > (SEASON_ENDS[season] || 12);
  return String(now.getFullYear() + (over ? 1 : 0)).slice(-2);
}

/**
 * A short code for a term, however it is typed: "Fall 2026", "f26" and "fall" (in 2026) ->
 * "FA26", "Winter Quarter 2027" -> "WI27", "Autumn '26" -> "AU26". Terms that aren't
 * seasons use their first letters ("Michaelmas 2026" -> "MI26"). Null for an empty term.
 */
export function termCode(term, now = new Date()) {
  const text = String(term || '');
  if (!/[a-z0-9]/i.test(text)) return null;
  const named = /\b(fall|autumn|spring|summer|winter)|\b(fa|au|sp|su|wi)(?=[^a-z0-9]*\d)/i.exec(text)?.[0]
    .slice(0, 2).toUpperCase();
  const letters = (/[a-z]+/i.exec(text.replace(/\b(semester|quarter|term|session|the)\b/gi, ' '))?.[0] || '')
    .slice(0, 2).toUpperCase();
  const season = named || ONE_LETTER_SEASONS[letters] || letters;
  return `${season}${termYear(text, season === 'FA' || season === 'AU') || comingYear(season, now)}`;
}

// Words that say nothing about which course it is.
const FILLER_WORDS = /^(?:intro(?:duction|ductory)?|an?|the|to|of|for|in|on|and|with)$/i;

/** "CS 70: Discrete Math" → "CS70"; anything else → the words that fit: "Intro to Biology" → "BIOLOGY". */
export function courseCodeBase(courseName) {
  const name = String(courseName || '').trim();
  const match = /^([A-Za-z]{1,10})\s*[-\s]?\s*([A-Za-z]?\d{1,4}[A-Za-z]{0,3})\b/.exec(name);
  const words = name.replace(/['’]/g, '').match(/[A-Za-z0-9]+/g) || [];
  const telling = words.filter(word => !FILLER_WORDS.test(word));
  let base = match ? `${match[1]}${match[2]}` : '';
  for (const word of match ? [] : telling.length ? telling : words) {
    if (base && base.length + word.length > 12) break;
    base += word.slice(0, 12);
  }
  if (/^\d/.test(base)) base = `COURSE${base}`.slice(0, 12); // a code starts with a letter
  return base.toUpperCase() || 'COURSE';
}

// One document per course code ever given to an instructor course. Creating it is
// the claim: Firestore's create() fails if it already exists, so two courses can
// never get the same code, even when both are published at the same moment.
// Deleting the course frees its code, unless some record still carries it (see codeInUse).
export const COURSE_CODE_CLAIMS = 'course_codes';
// A claim is made moments before its course is saved, so one this old without a course is a leftover.
const CLAIM_WITHOUT_COURSE_MS = 60 * 60 * 1000;

/** Whether a claim's course is gone: deleted when claims were still kept, or never saved. */
async function isLeftoverClaim(db, claim) {
  const { instructor_course_doc: courseDocId, claimed_at: claimedAt } = claim.data() || {};
  if (!courseDocId || !(Date.now() - Date.parse(claimedAt) > CLAIM_WITHOUT_COURSE_MS)) return false;
  return !(await db.collection('instructor_courses').doc(courseDocId).get()).exists;
}

/** Frees a deleted course's code, but only if that course holds the claim. */
export async function releaseCode(db, code, courseDocId) {
  if (!code) return;
  const ref = db.collection(COURSE_CODE_CLAIMS).doc(code);
  const claim = await ref.get();
  if (claim.exists && claim.data()?.instructor_course_doc === courseDocId) await ref.delete();
}

/**
 * A course code as instructors may type it: letters, digits and hyphens, starting
 * with a letter, 2 to 20 characters. Spaces are dropped and letters capitalized
 * ("cs 70" -> "CS70"). Null if it can't be one.
 */
export function normalizeCourseCode(input) {
  const code = String(input || '').trim().toUpperCase().replace(/\s+/g, '');
  return /^[A-Z][A-Z0-9-]{1,19}$/.test(code) && !code.endsWith('-') && !code.includes('--') ? code : null;
}

/**
 * Whether a code is taken: a courses.json course, the key bCourses settings are
 * saved under, any record that carries it, or a claim by another course. A claim by `ownDocId` itself doesn't count.
 */
export async function codeInUse(db, code, ownDocId = null) {
  if (code === BCOURSES_SETTINGS_KEY || listCourseCodes().includes(code)) return true;
  const claim = await db.collection(COURSE_CODE_CLAIMS).doc(code).get();
  if (claim.exists && claim.data()?.instructor_course_doc !== ownDocId && !await isLeftoverClaim(db, claim)) return true;
  const checks = await Promise.all([
    db.collection(INSTRUCTOR_COURSES_COLLECTION).doc(code).get().then(snap => snap.exists),
    ...['deadlines', 'class_roster', 'students', 'assignment_submissions', 'instructor_courses'].map(name =>
      db.collection(name).where('course_code', '==', code).limit(1).get().then(snap => !snap.empty)),
    // A student's other courses are only in the list.
    ...['class_roster', 'students'].map(name =>
      db.collection(name).where('course_codes', 'array-contains', code).limit(1).get().then(snap => !snap.empty)),
  ]);
  return checks.some(Boolean);
}

function alreadyExists(error) {
  return error?.code === 6 || error?.code === 'already-exists' || /ALREADY_EXISTS/i.test(String(error?.message || ''));
}

/** Claims the code for this course; true if it is now (or already was) this course's. */
export async function claimCode(db, code, courseDocId) {
  const ref = db.collection(COURSE_CODE_CLAIMS).doc(code);
  const create = () => ref.create({ instructor_course_doc: courseDocId, claimed_at: new Date().toISOString() })
    .then(() => true, error => {
      if (alreadyExists(error)) return false;
      throw error;
    });
  if (await create()) return true;
  // The same course published twice at once: both calls settle on one code.
  const claim = await ref.get();
  if (claim.exists && claim.data()?.instructor_course_doc === courseDocId) return true;
  if (!claim.exists || !await isLeftoverClaim(db, claim)) return false;
  try {
    // Only the claim just read is removed, never one another course made since.
    await ref.delete(claim.updateTime ? { lastUpdateTime: claim.updateTime } : undefined);
  } catch (error) {
    console.error(`Could not free the course code ${code}:`, error);
    return false;
  }
  return create();
}

// One document per Gradescope course ID connected to an instructor course, made
// the same way as course_codes claims: create() fails if the doc exists, so two
// courses saved at the same moment can't both take the ID. Unlike a course code,
// the claim is released when its course is deleted or switches to another ID.
export const GRADESCOPE_ID_CLAIMS = 'gradescope_course_ids';

/** Claims the Gradescope ID for this course; true if it is now (or already was) this course's. */
export async function claimGradescopeId(db, gradescopeCourseId, courseDocId) {
  const ref = db.collection(GRADESCOPE_ID_CLAIMS).doc(String(gradescopeCourseId));
  try {
    await ref.create({ instructor_course_doc: courseDocId, claimed_at: new Date().toISOString() });
    return true;
  } catch (error) {
    if (!alreadyExists(error)) throw error;
    const claim = await ref.get();
    return claim.exists && claim.data()?.instructor_course_doc === courseDocId;
  }
}

/** Frees the Gradescope ID, but only if this course holds the claim. */
export async function releaseGradescopeId(db, gradescopeCourseId, courseDocId) {
  if (!gradescopeCourseId) return;
  const ref = db.collection(GRADESCOPE_ID_CLAIMS).doc(String(gradescopeCourseId));
  const claim = await ref.get();
  if (claim.exists && claim.data()?.instructor_course_doc === courseDocId) await ref.delete();
}

/**
 * The course's course_code, picked once and stored on the course. A code is
 * never one from courses.json, never one any record already carries, and never
 * one another instructor course has claimed, so courses can't mix.
 */
export async function ensureCourseCode(db, courseDoc) {
  const stored = (await db.collection('instructor_courses').doc(courseDoc.id).get()).data() || courseDoc.data();
  if (stored.course_code) return stored.course_code;
  const code = await claimSuggestedCode(db, stored.course_name, courseDoc.id, stored.term);
  await db.collection('instructor_courses').doc(courseDoc.id).set({ course_code: code }, { merge: true });
  return code;
}

function* numbered(base) {
  for (let n = 1; n <= 500; n += 1) yield n === 1 ? base : `${base}-${n}`;
}

/** "CS 61A" + "Fall 2026" -> "CS61A-FA26", then "CS61A-FA26-2", ...; without a term, "CS61A". */
function codeCandidates(courseName, term) {
  const season = termCode(term);
  const base = season ? `${courseCodeBase(courseName).slice(0, 12)}-${season}` : courseCodeBase(courseName).slice(0, 16);
  return numbered(base);
}

/** The free code closest to a taken one: "CS61C" -> "CS61C-FA26", and "CS61C-FA26" -> "CS61C-FA26-2". */
export async function freeCodeLike(db, code, term = '') {
  const season = termCode(term);
  const base = season && !code.includes('-') ? `${code.slice(0, 12)}-${season}` : code.slice(0, 16).replace(/-+$/, '');
  for (const candidate of numbered(base)) {
    if (candidate !== code && !await codeInUse(db, candidate)) return candidate;
  }
  throw new Error('Could not pick a course code');
}

/** The first free code for a course name ("CS 70" -> "CS70", else "CS70-2", ...), not claimed. */
export async function suggestCourseCode(db, courseName, term = '') {
  for (const code of codeCandidates(courseName, term)) {
    if (!await codeInUse(db, code)) return code;
  }
  throw new Error('Could not pick a course code');
}

/** Claims the first free code for a course name and returns it. */
export async function claimSuggestedCode(db, courseName, courseDocId, term = '') {
  for (const code of codeCandidates(courseName, term)) {
    if (await codeInUse(db, code, courseDocId)) continue;
    if (await claimCode(db, code, courseDocId)) return code;
  }
  throw new Error('Could not pick a course code');
}

async function commitInBatches(db, operations) {
  for (let offset = 0; offset < operations.length; offset += BATCH_LIMIT) {
    const batch = db.batch();
    for (const operation of operations.slice(offset, offset + BATCH_LIMIT)) operation(batch);
    await batch.commit();
  }
}

/** Writes `wanted` (doc id → data) for this course and deletes the course's other docs. */
async function replaceCourseDocs(db, collectionName, courseCode, wanted) {
  const existing = await db.collection(collectionName).where('course_code', '==', courseCode).get();
  const operations = [];
  for (const [docId, data] of wanted) {
    operations.push(batch => batch.set(db.collection(collectionName).doc(docId), data));
  }
  for (const doc of existing.docs) {
    if (!wanted.has(doc.id)) operations.push(batch => batch.delete(doc.ref));
  }
  await commitInBatches(db, operations);
}

/** deadlines and assignment_resources docs for a course's published items. */
export function studentRecordsFor(courseCode, assignments, course = null, now = new Date().toISOString()) {
  const deadlines = new Map();
  const resources = new Map();
  const names = new Map(); // assignment_id -> the deadline name students see
  const usedNames = new Set();
  const sorted = [...assignments].sort((a, b) =>
    String(a.due || '').localeCompare(String(b.due || '')) ||
    String(a.assignment_id).localeCompare(String(b.assignment_id)));
  for (const assignment of sorted) {
    const timeZone = assignmentTimeZone(assignment, course);
    const due = toDeadlineDue(assignment.due, timeZone);
    let name = String(assignment.assignment_name || '').trim();
    if (!due || !name) continue;
    // Two items with one name would share a deadline doc; keep both.
    if (usedNames.has(name.toLowerCase())) {
      let n = 2;
      while (usedNames.has(`${name} (${n})`.toLowerCase())) n += 1;
      name = `${name} (${n})`;
    }
    usedNames.add(name.toLowerCase());
    names.set(String(assignment.assignment_id), name);
    deadlines.set(deadlineDocId(courseCode, name), {
      course_code: courseCode,
      assignment_code: name,
      assignment_name: name,
      due,
      release: timeZone === PROJECT_TZ
        ? toDeadlineDue(assignment.release)
        : toDeadlineDue(releaseDayOf(assignment, course)),
      // Shown to students in, and labeled with, this zone. Absent when both the
      // assignment and its course are simply in Berkeley's.
      ...([timeZone, courseTimeZone(course)].every(zone => zone === PROJECT_TZ) ? {} : { time_zone: timeZone }),
      // The day students are told it is out (see releaseNotice).
      release_notice: assignment.release_notice || null,
      updated_at: now,
    });
    for (const [position, resource] of (Array.isArray(assignment.resources) ? assignment.resources : []).entries()) {
      if (!resource?.link || !resource?.resource_name) continue;
      // Saved under its name: a lecture's slides and video can share one, and both are kept.
      let docId = resourceDocId(courseCode, name, resource.resource_name);
      for (let n = 2; resources.has(docId); n += 1) docId = resourceDocId(courseCode, name, `${resource.resource_name} ${n}`);
      resources.set(docId, {
        course_code: courseCode,
        assignment_code: name,
        assignment_name: name,
        resource_type: resource.resource_type || 'Link',
        resource_name: resource.resource_name,
        link: resource.link,
        position, // the database returns them by name, "Lecture 10" before "Lecture 9"
      });
    }
  }
  return { deadlines, resources, names };
}

function todayInBerkeley(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: PROJECT_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

// The daily reminder job runs at 9 AM Berkeley time (deploy_job.sh).
const REMINDER_JOB_HOUR = 9;
// An assignment approved longer than this after its release is old news.
const LATE_NOTICE_DAYS = 7;

function addDays(day, count) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

/**
 * The day ("YYYY-MM-DD") the reminder job tells students an item is out, or null.
 * Normally its release day. An item approved after that is announced once, by the next
 * run; one already announced (or about to be) keeps its day, so nobody is told twice.
 */
export function releaseNotice(assignment, now = new Date(), course = null) {
  const sent = assignment.release_notice || null;
  const today = todayInBerkeley(now);
  const hour = Number(new Intl.DateTimeFormat('en-US', {
    timeZone: PROJECT_TZ, hour: 'numeric', hourCycle: 'h23',
  }).format(now));
  const nextRun = hour < REMINDER_JOB_HOUR ? today : addDays(today, 1);
  const alreadySent = sent && sent < nextRun ? sent : null;
  const releaseDay = releaseDayOf(assignment, course);
  if (!releaseDay) return alreadySent;
  if (releaseDay >= nextRun) return releaseDay;
  if (alreadySent) return alreadySent;
  return releaseDay >= addDays(today, -LATE_NOTICE_DAYS) ? nextRun : releaseDay;
}

/** The published items with the release dates the course uses and their notice days, saving the days that changed. */
async function withReleaseNotices(db, course) {
  const snapshot = await db.collection('instructor_course_assignments')
    .where('owner_uid', '==', course.owner_uid)
    .get();
  return Promise.all(snapshot.docs.filter(doc => doc.data().course_id === course.course_id).map(async doc => {
    const item = withCourseRelease(doc.data(), course);
    const notice = releaseNotice(item, new Date(), course);
    if (notice === (item.release_notice || null)) return item;
    await db.collection('instructor_course_assignments').doc(doc.id).set({ release_notice: notice }, { merge: true });
    return { ...item, release_notice: notice };
  }));
}

/**
 * Gradescope assignment ID -> deadline name, for published items not yet past due
 * (reminders only go out for those). A combined item answers for every Gradescope
 * assignment it stands for ("Project 4" for its Rust and Python versions).
 */
export function submissionTargets(courseCode, assignments, course = null, now = new Date()) {
  const { names } = studentRecordsFor(courseCode, assignments, course);
  const today = todayInBerkeley(now);
  const targets = new Map();
  for (const assignment of assignments) {
    const name = names.get(String(assignment.assignment_id));
    const due = toDeadlineDue(assignment.due, assignmentTimeZone(assignment, course));
    if (!name || !due || due.slice(0, 10) < today) continue;
    const ids = [assignment.assignment_id, ...(Array.isArray(assignment.source_ids) ? assignment.source_ids : [])];
    for (const id of ids.map(String)) {
      if (/^\d{1,20}$/.test(id)) targets.set(id, name);
    }
  }
  return targets;
}

/** The published items of a course, from the instructor's working copy. */
export async function publishedAssignments(db, course) {
  const snapshot = await db.collection('instructor_course_assignments')
    .where('owner_uid', '==', course.owner_uid)
    .get();
  return snapshot.docs.map(doc => doc.data()).filter(item => item.course_id === course.course_id);
}

/**
 * Writes Gradescope submission statuses to assignment_submissions, as GradeSync
 * does for the sheet-run courses: the reminder job skips a student's reminder
 * once the status is anything but "Missing". Only students on this course's
 * roster are written (the job matches by email and assignment name, so a student
 * of another course must never get this course's records).
 */
export async function syncCourseSubmissions(db, courseCode, submissions, targets, rosterEmails, now = new Date().toISOString()) {
  const records = new Map();
  for (const submission of submissions) {
    const name = targets.get(String(submission?.assignment_id));
    const email = String(submission?.email || '').trim();
    if (!name || !rosterEmails.has(email.toLowerCase())) continue;
    const docId = `${courseCode}__${name}__${email.toLowerCase()}`.replace(/[/ ]/g, '_');
    const status = String(submission.status || '').trim() || 'Missing';
    const current = records.get(docId);
    // A combined item is submitted once any of its Gradescope assignments is.
    if (current && current.status.toLowerCase() !== 'missing') continue;
    records.set(docId, {
      assignment_name: name,
      name: String(submission.name || '').trim() || email,
      sid: submission.sid || null,
      email,
      status,
      course_code: courseCode,
      updated_at: now,
    });
  }
  await commitInBatches(db, [...records].map(([docId, record]) =>
    batch => batch.set(db.collection('assignment_submissions').doc(docId), record, { merge: true })));
  return records.size;
}

// Students' "other" settings row (extra_reminder_days.other, main_reminder_off)
// is for bCourses assignments. A course's own "Other" type gets a different key
// so the two never share settings. Shown to students as "Other".
export const COURSE_OTHER_CATEGORY = { id: 'misc', name: 'Misc', label: 'Other' };

/** A course category for an assignment type, plus the type it came from. */
function courseCategoryFor(type) {
  const category = type.id === 'other' ? { ...COURSE_OTHER_CATEGORY } : { ...type };
  return { ...category, type_id: type.id };
}

/**
 * The reminder options the course offers its students. Both are off until the
 * instructor turns them on (course form), and each is offered only when it can do
 * something: early reminders need a project, release reminders a release date.
 */
function reminderFeatures(course, assignments, namesByType) {
  return {
    project_early_reminder: {
      enabled: course.project_early_reminder === true && namesByType.has('project'),
      category: 'project',
      exclude_contains: ['checkpoint'],
      ui_label: 'Remind me a day earlier for projects',
    },
    release_reminder: {
      enabled: course.release_reminder === true && assignments.some(item => toDeadlineDue(item.release)),
      ui_label: 'Notify me when a new assignment is released',
    },
  };
}

/**
 * The course as a courses.json entry: the types its items use (from the shared
 * list, so ids match CS61A/CS10/CS61C, or typed in by the instructor) and an exact-name rule per type, so the
 * reminder job and the dashboard type every item the way the instructor saw it.
 */
export function courseConfigFor(course, courseCode, assignments, now = new Date().toISOString()) {
  const { names } = studentRecordsFor(courseCode, assignments, course);
  const namesByType = new Map();
  const customTypes = new Map();
  for (const assignment of assignments) {
    const name = names.get(String(assignment.assignment_id));
    if (!name) continue;
    const given = assignmentTypeFor(assignment.assignment_name, assignment.category);
    const custom = customType(given);
    const type = custom?.id || given;
    if (custom && !customTypes.has(type)) customTypes.set(type, custom);
    if (!namesByType.has(type)) namesByType.set(type, new Set());
    namesByType.get(type).add(name.toLowerCase());
  }
  // The instructor's own types come after the shared ones, and "Other" stays last.
  const shared = assignmentTypes();
  const categories = [...shared.filter(type => type.id !== 'other'), ...customTypes.values(), ...shared.filter(type => type.id === 'other')]
    .filter(type => namesByType.has(type.id))
    .map(({ id, name, label }) => courseCategoryFor({ id, name, label }));
  return {
    display_name: course.course_name || courseCode,
    gradescope_course_id: course.gradescope_course_id || null,
    categories,
    matchers: categories.map(category => ({
      category: category.id,
      match: 'exact',
      patterns: [...namesByType.get(category.type_id)].sort(),
    })),
    non_assignment_tabs: [],
    ingest_unmatched: 'skip',
    reminder_unmatched: categories[0]?.id || COURSE_OTHER_CATEGORY.id,
    features: reminderFeatures(course, assignments, namesByType),
    source: 'instructor',
    owner_uid: course.owner_uid,
    instructor_course_id: course.course_id,
    term: course.term || '',
    updated_at: now,
  };
}

/**
 * Makes the course's deadlines and assignment_resources match its published
 * items. Run after anything changes what is published. Returns the course code.
 */
export async function publishCourseToStudents(db, courseDoc) {
  const course = courseDoc.data();
  const courseCode = await ensureCourseCode(db, courseDoc);
  const assignments = await withReleaseNotices(db, course);
  const { deadlines, resources } = studentRecordsFor(courseCode, assignments, course);
  const config = courseConfigFor(course, courseCode, assignments);
  await db.collection(INSTRUCTOR_COURSES_COLLECTION).doc(courseCode).set(config);
  registerCourse(courseCode, config);
  await replaceCourseDocs(db, 'deadlines', courseCode, deadlines);
  await replaceCourseDocs(db, 'assignment_resources', courseCode, resources);
  return courseCode;
}

/** Removes everything a deleted course put in the student records. */
export async function removeCourseFromStudents(db, courseCode) {
  if (!courseCode || listCourseCodes().includes(courseCode)) return;
  for (const name of ['deadlines', 'assignment_resources', 'assignment_submissions']) {
    await replaceCourseDocs(db, name, courseCode, new Map());
  }
  // Roster entries can list other courses too: drop only this one.
  await syncCourseRoster(db, courseCode, []);
  await db.collection(INSTRUCTOR_COURSES_COLLECTION).doc(courseCode).delete();
  registerCourse(courseCode, null);
}

// Same rules as decide_roster_entry / decide_roster_prune / decide_course_code_clear
// in services/gradesync_input/sync_student_courses.py (the Google Sheet roster
// sync): keep the two in sync.

/** Keep the legacy course_code if it's still one of the courses, else the first. */
function pickLegacyCode(current, codes) {
  const normalized = String(current || '').trim().toUpperCase();
  return codes.includes(normalized) ? normalized : (codes[0] || '');
}

/** Fields for a roster doc whose student is on courseCode's roster. */
export function decideRosterEntry(existing, courseCode, name, email, now) {
  const codes = studentCourseCodes(existing || {});
  const code = String(courseCode).trim().toUpperCase();
  if (!codes.includes(code)) codes.push(code);
  return { name, email, course_codes: codes, course_code: pickLegacyCode(existing?.course_code, codes), updated_at: now };
}

/**
 * A roster doc's student is no longer on courseCode's roster: ['keep'] if they
 * weren't in it, ['delete'] if it was their only course, or ['update', patch].
 */
export function decideRosterPrune(existing, courseCode, now) {
  const code = String(courseCode).trim().toUpperCase();
  const codes = studentCourseCodes(existing || {});
  if (!codes.includes(code)) return ['keep'];
  const remaining = codes.filter(c => c !== code);
  if (!remaining.length) return ['delete'];
  return ['update', { course_codes: remaining, course_code: pickLegacyCode(existing?.course_code, remaining), updated_at: now }];
}

/** A student doc's fields once courseCode is removed from it, or null. */
export function decideCourseCodeClear(student, courseCode, now) {
  if (!student || student.course_code_pinned) return null;
  const code = String(courseCode).trim().toUpperCase();
  const codes = studentCourseCodes(student);
  if (!codes.includes(code)) return null;
  const remaining = codes.filter(c => c !== code);
  const patch = { course_codes: remaining };
  const legacy = pickLegacyCode(student.course_code, remaining);
  if (String(student.course_code || '').trim() !== legacy) {
    patch.course_code = legacy;
    if (legacy && getCourse(legacy)) patch.category_prefs = mergeCategoryPrefs(legacy, student.category_prefs);
  }
  patch.updated_at = now;
  return patch;
}

/**
 * Writes the course's roster to class_roster, like the Google Sheet roster sync.
 * One doc per student across all courses: this course is added to each listed
 * student's course_codes (a student can be in several courses), and removed
 * from students no longer on this roster, whose doc is deleted only when no
 * course is left. Their students doc drops the course too, so they stop
 * getting its reminders.
 *
 * Returns how many students are on the roster, how many have an AutoRemind
 * account (only they get reminders), and the counts added and removed.
 */
export async function syncCourseRoster(db, courseCode, students, now = new Date().toISOString()) {
  const code = String(courseCode || '').trim().toUpperCase();
  const { operations, byEmail, added, withAccounts } = await rosterAdditions(db, code, students, now);
  // This course's current roster docs that it no longer lists.
  const dropped = (await courseRosterDocs(db, code)).filter(doc => !byEmail.has(doc.id));
  const { operations: removals, removed } = await rosterRemovals(db, code, dropped, now);
  await commitInBatches(db, [...operations, ...removals]);
  return { students: byEmail.size, with_accounts: withAccounts, added, removed, emails: new Set(byEmail.keys()) };
}

/** Adds students to a course's roster and leaves everyone already on it. */
export async function addToCourseRoster(db, courseCode, students, now = new Date().toISOString()) {
  const { operations } = await rosterAdditions(db, String(courseCode).trim().toUpperCase(), students, now);
  await commitInBatches(db, operations);
}

/** Takes these students (lowercase emails) off a course's roster and leaves everyone else. */
export async function removeFromCourseRoster(db, courseCode, emails, now = new Date().toISOString()) {
  const code = String(courseCode).trim().toUpperCase();
  const docs = await Promise.all(emails.map(async email => {
    const ref = db.collection('class_roster').doc(email);
    const snap = await ref.get();
    return snap.exists ? { id: email, ref, data: () => snap.data() } : null;
  }));
  const { operations } = await rosterRemovals(db, code, docs.filter(Boolean), now);
  await commitInBatches(db, operations);
}

/** A course's class_roster docs, in either shape. */
export async function courseRosterDocs(db, courseCode) {
  const code = String(courseCode).trim().toUpperCase();
  const [byList, byLegacy] = await Promise.all([
    db.collection('class_roster').where('course_codes', 'array-contains', code).get(),
    db.collection('class_roster').where('course_code', '==', code).get(),
  ]);
  const current = new Map();
  for (const doc of [...byList.docs, ...byLegacy.docs]) current.set(doc.id, doc);
  return [...current.values()];
}

const rosterKey = person => String(person?.email || '').trim().toLowerCase();

/** Gradescope's students plus those added by hand, whom Gradescope may not list. */
export function withManualStudents(students, byHand) {
  const listed = new Set(students.map(rosterKey));
  return [...students, ...byHand.filter(student => !listed.has(student.email))];
}

/** Notes which hand-added students Gradescope lists too: the People window says where each came from. */
export async function markOnGradescope(db, courseDocId, byHand, gradescopeStudents) {
  const listed = new Set(gradescopeStudents.map(rosterKey));
  const changed = byHand.filter(student => Boolean(student.on_gradescope) !== listed.has(student.email));
  await commitInBatches(db, changed.map(({ email }) => batch => batch.set(
    db.collection(MANUAL_STUDENTS).doc(personDocId(courseDocId, email)), { on_gradescope: listed.has(email) }, { merge: true },
  )));
}

/** The writes that put students on a course's roster, and how many are new or have accounts. */
async function rosterAdditions(db, code, students, now) {
  const byEmail = new Map();
  for (const student of students) {
    const email = String(student?.email || '').trim();
    if (!email.includes('@')) continue;
    byEmail.set(email.toLowerCase(), { name: String(student.name || '').trim(), email, byHand: Boolean(student.course_doc) });
  }
  const operations = [];
  let added = 0;
  let withAccounts = 0;
  const keys = [...byEmail.keys()];
  for (let offset = 0; offset < keys.length; offset += 100) {
    const chunk = keys.slice(offset, offset + 100);
    const refs = chunk.map(key => db.collection('class_roster').doc(key));
    const [snaps, accounts] = await Promise.all([
      Promise.all(refs.map(ref => ref.get())),
      // Student docs are keyed by login email; check it as given and lowercased.
      Promise.all(chunk.map(async (key) => {
        const given = byEmail.get(key).email;
        const snap = await db.collection('students').doc(given).get();
        return snap.exists || given === key ? snap : db.collection('students').doc(key).get();
      })),
    ]);
    snaps.forEach((snap, index) => {
      const existing = snap.exists ? snap.data() : null;
      if (!studentCourseCodes(existing || {}).includes(code)) added += 1;
      const { name, email, byHand } = byEmail.get(chunk[index]);
      // All of a student's courses share this record: a name typed by hand never replaces one it has.
      const record = decideRosterEntry(
        existing, code, (byHand && existing?.name) || name, (byHand && existing?.email) || email, now,
      );
      operations.push(batch => batch.set(refs[index], record, { merge: true }));
    });
    withAccounts += accounts.filter(snap => snap.exists).length;
  }
  return { operations, byEmail, added, withAccounts };
}

/** The writes that take a course off these roster docs and off their students' accounts. */
async function rosterRemovals(db, code, docs, now) {
  const operations = [];
  let removed = 0;
  for (const doc of docs) {
    const docId = doc.id;
    const [action, patch] = decideRosterPrune(doc.data(), code, now);
    if (action === 'keep') continue;
    removed += 1;
    operations.push(batch => (action === 'delete' ? batch.delete(doc.ref) : batch.set(doc.ref, patch, { merge: true })));
    // Student docs are keyed by login email: try the roster's email as given, then lowercased.
    const given = String(doc.data()?.email || '').trim();
    let studentRef = db.collection('students').doc(given || docId);
    let studentSnap = await studentRef.get();
    if (!studentSnap.exists && given && given !== docId) {
      studentRef = db.collection('students').doc(docId);
      studentSnap = await studentRef.get();
    }
    // The student's other courses' types, for the one that becomes their course_code.
    if (studentSnap.exists) await loadCourses(db, studentCourseCodes(studentSnap.data()).filter(other => other !== code));
    const studentPatch = studentSnap.exists ? decideCourseCodeClear(studentSnap.data(), code, now) : null;
    if (studentPatch) {
      const ref = studentRef;
      operations.push(batch => batch.set(ref, studentPatch, { merge: true }));
    }
  }
  return { operations, removed };
}
