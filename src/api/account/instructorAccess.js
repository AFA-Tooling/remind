// Who may be an instructor. The role is no longer self-selected: an instructor's
// email must be on the INSTRUCTOR_EMAILS allowlist (comma-separated, like
// ADMIN_EMAILS) and verified, so nobody can claim an approved address by making
// an unverified account for it.

export function instructorEmails() {
  return (process.env.INSTRUCTOR_EMAILS || '')
    .split(',')
    .map(email => email.trim().toLowerCase())
    .filter(Boolean);
}

/** Whether this signed-in user (from verifyUserAuth) may use the instructor role. */
export function isApprovedInstructor(auth) {
  const email = String(auth?.email || '').trim().toLowerCase();
  return Boolean(email && auth?.email_verified === true && instructorEmails().includes(email));
}

/**
 * Null if the user may use the instructor screens right now: approved, and their
 * saved role is instructor. Otherwise the reason, for a 403.
 */
export async function instructorAccessError(db, auth) {
  if (!isApprovedInstructor(auth)) return 'Instructor access has not been approved for this account.';
  const profile = await db.collection('user_profiles').doc(auth.uid).get();
  if (!profile.exists || profile.data()?.role !== 'instructor') return 'Instructor role required';
  return null;
}
