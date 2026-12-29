/**
 * Puts an instructor-created course into the records students already use, in
 * the same format as a hand-set-up course (deadlines.csv + upload scripts +
 * the Google Sheet roster):
 *
 *   deadlines/{CODE__Assignment_Name}          course_code, assignment_code, assignment_name, due, release, updated_at
 *   assignment_resources/{CODE__code__name}    course_code, assignment_code, assignment_name, resource_type, resource_name, link
 *   class_roster/{lowercase email}             name, email, course_codes (every course), course_code (one of them), updated_at
 *   assignment_submissions/{...}               assignment_name, name, sid, email, status, course_code, updated_at
 *   course_configs/{CODE}                      the course, shaped like a courses.json entry (types, rules, features)
 *
 * The student dashboard, the reminder job and the roster → students.course_code
 * sync read these unchanged. Published items stay the instructor's working copy
 * in instructor_course_assignments; this module copies them out on every change.
 */

import {
  INSTRUCTOR_COURSES_COLLECTION,
  assignmentTypeFor,
  assignmentTypes,
  getCourse,
  listCourseCodes,
  mergeCategoryPrefs,
  registerCourse,
  studentCourseCodes,
} from '../../shared/courses.js';

const BATCH_LIMIT = 400;
const PROJECT_TZ = 'America/Los_Angeles';

/** Same doc ID as upload_deadlines_to_db.py and the admin deadlines API. */
export function deadlineDocId(courseCode, assignmentName) {
  return `${courseCode}__${assignmentName}`.replace(/[/ ]/g, '_');
}

/** Same doc ID as upload_resources_to_db.py. */
export function resourceDocId(courseCode, assignmentCode, resourceName) {
  return `${courseCode}__${assignmentCode}__${resourceName}`.replace(/[^\w]/g, '_');
}

/**
 * A due value in the deadlines format: naive Berkeley-local "YYYY-MM-DDTHH:MM:SS".
 * A day alone ("2026-09-01", how instructors enter dates) is due at 23:59:59,
 * like the hand-written deadlines.csv. Null when it can't be read.
 */
export function toDeadlineDue(due) {
  if (!due) return null;
  const text = String(due).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return `${text}T23:59:59`;
  // Already naive local ("2026-09-01T23:59:59" or "2026-09-01 23:59:59").
  const naive = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?$/.exec(text);
  if (naive) return `${naive[1]}T${naive[2]}${naive[3] || ':00'}`;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: PROJECT_TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(parsed).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

/** "Fall 2026" -> "FA26", "Spring '27" -> "SP27"; null when the term names no season and year. */
export function termCode(term) {
  const match = /\b(fall|spring|summer|winter|fa|sp|su|wi)[a-z]*\.?\s*'?(\d{4}|\d{2})\b/i.exec(String(term || ''));
  if (!match) return null;
  return `${match[1].slice(0, 2).toUpperCase()}${match[2].slice(-2)}`;
}

/** "CS 70: Discrete Math" → "CS70"; anything else → its letters and digits. */
export function courseCodeBase(courseName) {
  const name = String(courseName || '').trim();
  const match = /^([A-Za-z]{1,10})\s*[-\s]?\s*([A-Za-z]?\d{1,4}[A-Za-z]{0,3})\b/.exec(name);
  const base = match
    ? `${match[1]}${match[2]}`
    : name.replace(/[^A-Za-z0-9]/g, '').slice(0, 12);
  return base.toUpperCase() || 'COURSE';
}

// One document per course code ever given to an instructor course. Creating it is
// the claim: Firestore's create() fails if it already exists, so two courses can
// never get the same code, even when both are published at the same moment.
// Claims are kept after a course is deleted, so a code is never handed out twice.
export const COURSE_CODE_CLAIMS = 'course_codes';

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
 * Whether a code is taken: a courses.json course, any record that carries it, or
 * a claim by another course. A claim by `ownDocId` itself doesn't count.
 */
export async function codeInUse(db, code, ownDocId = null) {
  if (listCourseCodes().includes(code)) return true;
  const claim = await db.collection(COURSE_CODE_CLAIMS).doc(code).get();
  if (claim.exists && claim.data()?.instructor_course_doc !== ownDocId) return true;
  const checks = await Promise.all([
    db.collection(INSTRUCTOR_COURSES_COLLECTION).doc(code).get().then(snap => snap.exists),
    ...['deadlines', 'class_roster', 'students', 'assignment_submissions', 'instructor_courses'].map(name =>
      db.collection(name).where('course_code', '==', code).limit(1).get().then(snap => !snap.empty)),
  ]);
  return checks.some(Boolean);
}

function alreadyExists(error) {
  return error?.code === 6 || error?.code === 'already-exists' || /ALREADY_EXISTS/i.test(String(error?.message || ''));
}

/** Claims the code for this course; true if it is now (or already was) this course's. */
export async function claimCode(db, code, courseDocId) {
  const ref = db.collection(COURSE_CODE_CLAIMS).doc(code);
  try {
    await ref.create({ instructor_course_doc: courseDocId, claimed_at: new Date().toISOString() });
    return true;
  } catch (error) {
    if (!alreadyExists(error)) throw error;
    // The same course published twice at once: both calls settle on one code.
    const claim = await ref.get();
    return claim.exists && claim.data()?.instructor_course_doc === courseDocId;
  }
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

/** "CS 61A" + "Fall 2026" -> "CS61A-FA26", then "CS61A-FA26-2", ...; without a term, "CS61A". */
function* codeCandidates(courseName, term) {
  const season = termCode(term);
  const base = season ? `${courseCodeBase(courseName).slice(0, 12)}-${season}` : courseCodeBase(courseName).slice(0, 16);
  for (let n = 1; n <= 500; n += 1) yield n === 1 ? base : `${base}-${n}`;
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
export function studentRecordsFor(courseCode, assignments, now = new Date().toISOString()) {
  const deadlines = new Map();
  const resources = new Map();
  const names = new Map(); // assignment_id -> the deadline name students see
  const usedNames = new Set();
  const sorted = [...assignments].sort((a, b) =>
    String(a.due || '').localeCompare(String(b.due || '')) ||
    String(a.assignment_id).localeCompare(String(b.assignment_id)));
  for (const assignment of sorted) {
    const due = toDeadlineDue(assignment.due);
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
      release: toDeadlineDue(assignment.release) || null,
      updated_at: now,
    });
    for (const resource of Array.isArray(assignment.resources) ? assignment.resources : []) {
      if (!resource?.link || !resource?.resource_name) continue;
      resources.set(resourceDocId(courseCode, name, resource.resource_name), {
        course_code: courseCode,
        assignment_code: name,
        assignment_name: name,
        resource_type: resource.resource_type || 'Link',
        resource_name: resource.resource_name,
        link: resource.link,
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

/**
 * Gradescope assignment ID -> deadline name, for published items not yet past due
 * (reminders only go out for those). A combined item answers for every Gradescope
 * assignment it stands for ("Project 4" for its Rust and Python versions).
 */
export function submissionTargets(courseCode, assignments, now = new Date()) {
  const { names } = studentRecordsFor(courseCode, assignments);
  const today = todayInBerkeley(now);
  const targets = new Map();
  for (const assignment of assignments) {
    const name = names.get(String(assignment.assignment_id));
    const due = toDeadlineDue(assignment.due);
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
 * The course as a courses.json entry: the types its items use (from the shared
 * list, so ids match CS61A/CS10/CS61C) and an exact-name rule per type, so the
 * reminder job and the dashboard type every item the way the instructor saw it.
 */
export function courseConfigFor(course, courseCode, assignments, now = new Date().toISOString()) {
  const { names } = studentRecordsFor(courseCode, assignments);
  const namesByType = new Map();
  for (const assignment of assignments) {
    const name = names.get(String(assignment.assignment_id));
    if (!name) continue;
    const type = assignmentTypeFor(assignment.assignment_name, assignment.category);
    if (!namesByType.has(type)) namesByType.set(type, new Set());
    namesByType.get(type).add(name.toLowerCase());
  }
  const categories = assignmentTypes()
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
    // Instructor courses have no release dates yet, so no release reminders.
    features: {},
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
  const assignments = await publishedAssignments(db, course);
  const { deadlines, resources } = studentRecordsFor(courseCode, assignments);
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
  const byEmail = new Map();
  for (const student of students) {
    const email = String(student?.email || '').trim();
    if (!email.includes('@')) continue;
    byEmail.set(email.toLowerCase(), { name: String(student.name || '').trim(), email });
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
      const { name, email } = byEmail.get(chunk[index]);
      const record = decideRosterEntry(existing, code, name, email, now);
      operations.push(batch => batch.set(refs[index], record, { merge: true }));
    });
    withAccounts += accounts.filter(snap => snap.exists).length;
  }

  // This course's current roster docs, in either shape.
  const [byList, byLegacy] = await Promise.all([
    db.collection('class_roster').where('course_codes', 'array-contains', code).get(),
    db.collection('class_roster').where('course_code', '==', code).get(),
  ]);
  const current = new Map();
  for (const doc of [...byList.docs, ...byLegacy.docs]) current.set(doc.id, doc);
  let removed = 0;
  for (const [docId, doc] of current) {
    if (byEmail.has(docId)) continue;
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
    const studentPatch = studentSnap.exists ? decideCourseCodeClear(studentSnap.data(), code, now) : null;
    if (studentPatch) {
      const ref = studentRef;
      operations.push(batch => batch.set(ref, studentPatch, { merge: true }));
    }
  }
  await commitInBatches(db, operations);
  return { students: byEmail.size, with_accounts: withAccounts, added, removed, emails: new Set(byEmail.keys()) };
}
