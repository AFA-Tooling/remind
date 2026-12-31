// The people on a course besides the instructor who created it, kept apart from the course:
//
//   instructor_course_staff/{course doc}__{email}      co-instructors and TAs, with name, role, who added them
//   instructor_course_students/{course doc}__{email}   students added by hand, whom a Gradescope sync must keep
//   instructor_course_waiting_rosters/{course doc}     Gradescope's students of a course not published yet: shown
//                                                      to its staff, enrolled only by publishing
//
// The course and its assignments stay stored under its creator's uid. Staff work on
// them through that uid once their own access has been checked.

import { normalizeEmail } from '../../shared/people.js';

export const COURSE_STAFF = 'instructor_course_staff';
export const MANUAL_STUDENTS = 'instructor_course_students';
export const WAITING_ROSTERS = 'instructor_course_waiting_rosters';

/** The roles someone can be given in a course. */
// People see an added instructor as just "Instructor"; the key tells them from the creator.
export const STAFF_ROLES = { co_instructor: 'Instructor', ta: 'TA' };

/**
 * Whether a role may archive or delete the course and change its staff. A co-instructor,
 * who must be on the instructor list, may do all its creator can; a TA may do none of these.
 */
export const runsCourse = role => role === 'owner' || role === 'co_instructor';

export const personDocId = (courseDocId, email) => `${courseDocId}__${email}`;

/** The courses of others this user is on the staff of. Only a verified email counts. */
export async function staffedCourses(db, auth) {
  const email = normalizeEmail(auth?.email);
  if (!email || auth.email_verified !== true) return [];
  const snapshot = await db.collection(COURSE_STAFF).where('email', '==', email).get();
  return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
}

async function peopleOf(db, collection, courseDocId) {
  const snapshot = await db.collection(collection).where('course_doc', '==', courseDocId).get();
  return snapshot.docs.map(doc => doc.data());
}

export const courseStaff = (db, courseDocId) => peopleOf(db, COURSE_STAFF, courseDocId);
export const manualStudents = (db, courseDocId) => peopleOf(db, MANUAL_STUDENTS, courseDocId);

/** What Gradescope listed at the last sync of a course not published yet: { students, synced_at }, or null. */
export async function waitingRoster(db, courseDoc) {
  const snapshot = await db.collection(WAITING_ROSTERS).doc(courseDoc.id).get();
  const roster = snapshot.exists ? snapshot.data() : null;
  // One read from another Gradescope course, before the ID was changed, no longer counts.
  return roster && roster.gradescope_course_id === courseDoc.data().gradescope_course_id ? roster : null;
}

/** The staff, hand-added student and waiting roster records of a course, to delete along with it. */
export async function coursePeopleDocs(db, courseDocId) {
  const snapshots = await Promise.all([COURSE_STAFF, MANUAL_STUDENTS, WAITING_ROSTERS].map(collection =>
    db.collection(collection).where('course_doc', '==', courseDocId).get()));
  return snapshots.flatMap(snapshot => snapshot.docs);
}
