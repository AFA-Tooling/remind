// Who may be an instructor. The role is never self-selected: a person's verified
// email must be on the instructor list, or on the staff of someone else's course.
//
//   instructor_allowlist/{email}   people who may create courses; admins edit it on
//                                  /admin.html, and a change counts right away
//   INSTRUCTOR_EMAILS              the older list in the server's settings, still honored
//   instructor_requests/{email}    people waiting for an admin to add them
//   instructor_course_staff/...    TAs (see instructor/staff.js); they get the
//                                  instructor screens, but only for those courses.
//                                  Co-instructors must be on the list themselves
//
// Emails must be verified, so nobody can claim an approved address by making an
// unverified account for it.

import { normalizeEmail } from '../../shared/people.js';
import { staffedCourses } from '../instructor/staff.js';

export const INSTRUCTOR_ALLOWLIST = 'instructor_allowlist';
export const INSTRUCTOR_REQUESTS = 'instructor_requests';

export function instructorEmails() {
  return (process.env.INSTRUCTOR_EMAILS || '')
    .split(',')
    .map(email => email.trim().toLowerCase())
    .filter(Boolean);
}

/** Whether this (lowercase) email is on the instructor list. */
export async function isOnInstructorList(db, email) {
  return instructorEmails().includes(email) || (await db.collection(INSTRUCTOR_ALLOWLIST).doc(email).get()).exists;
}

/** Whether this signed-in user (from verifyUserAuth) is on the instructor list, so may create courses. */
export async function isApprovedInstructor(db, auth) {
  const email = normalizeEmail(auth?.email);
  if (!email || auth.email_verified !== true) return false;
  return isOnInstructorList(db, email);
}

/** { approved, staffOf }. Like a course's creator, a co-instructor has access only while on the list. */
async function approvalAndStaff(db, auth) {
  const [approved, staffOf] = await Promise.all([isApprovedInstructor(db, auth), staffedCourses(db, auth)]);
  return { approved, staffOf: approved ? staffOf : staffOf.filter(({ role }) => role !== 'co_instructor') };
}

/** Whether they may use the instructor role: on the list, or a course's TA. */
export async function canUseInstructorRole(db, auth) {
  const { approved, staffOf } = await approvalAndStaff(db, auth);
  return approved || staffOf.length > 0;
}

/**
 * What the user may do on the instructor screens right now, checked on every request:
 * { approved, staffOf } (staffOf: the courses of others they are on the staff of),
 * or { error } with the reason, for a 403.
 */
export async function instructorAccess(db, auth) {
  const { approved, staffOf } = await approvalAndStaff(db, auth);
  if (!approved && !staffOf.length) return { error: 'Instructor access has not been approved for this account.' };
  const profile = await db.collection('user_profiles').doc(auth.uid).get();
  if (!profile.exists || profile.data()?.role !== 'instructor') return { error: 'Instructor role required' };
  return { approved, staffOf };
}
