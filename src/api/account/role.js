import { getDb } from '../firestore.js';
import { verifyUserAuth } from '../auth/verifyUser.js';
import { INSTRUCTOR_REQUESTS, canUseInstructorRole, isApprovedInstructor } from './instructorAccess.js';
import { cleanName, normalizeEmail } from '../../shared/people.js';

const VALID_ROLES = new Set(['student', 'instructor']);

function alreadyExists(error) {
  return error?.code === 6 || error?.code === 'already-exists' || /ALREADY_EXISTS/i.test(String(error?.message || ''));
}

/**
 * The user's account role: the one saved in user_profiles, or, for a user who
 * has none yet, 'student' if they already have a students record. Roles came
 * after students, so people who signed up before then have a students record
 * and no profile; they are students and never see the role picker. That role
 * is saved the first time, so this only falls back once per person.
 * Null when the user has neither (a new user, who picks a role).
 *
 * A saved 'instructor' role counts only when instructorApproved is true (the user is
 * on the instructor list or on a course's staff). Otherwise it is ignored but left in place, so the
 * user is treated as a student (or picks again) and gets their instructor role
 * back if they are approved later.
 */
export async function resolveAccountRole(db, uid, email, { instructorApproved = false } = {}) {
  const profileRef = db.collection('user_profiles').doc(uid);
  const snapshot = await profileRef.get();
  const saved = snapshot.exists ? snapshot.data().role || null : null;
  const unapprovedInstructor = saved === 'instructor' && !instructorApproved;
  if (saved && !unapprovedInstructor) return saved;

  const loginEmail = String(email || '').trim();
  if (!loginEmail) return null;
  const candidates = [...new Set([loginEmail, loginEmail.toLowerCase()])];
  const studentSnaps = await Promise.all(candidates.map(id => db.collection('students').doc(id).get()));
  if (!studentSnaps.some(snap => snap.exists)) return null;
  if (unapprovedInstructor) return 'student';

  const now = new Date().toISOString();
  const profile = { email: loginEmail, role: 'student', created_at: now, updated_at: now };
  try {
    if (snapshot.exists) {
      // A profile without a role: fill in the role, keep the rest.
      await profileRef.set({ role: 'student', updated_at: now }, { merge: true });
    } else {
      // create(), so a role the user picks at the same moment is never overwritten.
      await profileRef.create(profile);
    }
  } catch (error) {
    if (!alreadyExists(error)) throw error;
    const current = await profileRef.get();
    return (current.exists && current.data().role) || 'student';
  }
  return 'student';
}

/** Keeps the name on an instructor's sign-in account, which staff and instructor lists show. Never a student's. */
async function saveAccountName(profileRef, name) {
  const snapshot = await profileRef.get();
  if (!name || !snapshot.exists || snapshot.data().name === name) return;
  await profileRef.set({ name }, { merge: true });
}

/** GET, PUT: the account's role. POST { note }: asks an admin for instructor access. */
export default async function handler(req, res, deps = {}) {
  if (!['GET', 'PUT', 'POST'].includes(req.method)) {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const verify = deps.verifyUserAuth || verifyUserAuth;
  const dbFactory = deps.getDb || getDb;
  const auth = await verify(req);
  if (!auth.authorized) {
    return res.status(401).json({ error: auth.error });
  }
  if (!auth.uid) {
    return res.status(401).json({ error: 'Authenticated user ID is missing' });
  }

  const db = dbFactory();
  const profileRef = db.collection('user_profiles').doc(auth.uid);

  if (req.method === 'GET') {
    try {
      const canBeInstructor = await canUseInstructorRole(db, auth);
      const role = await resolveAccountRole(db, auth.uid, auth.email, { instructorApproved: canBeInstructor });
      if (role === 'instructor') {
        await saveAccountName(profileRef, cleanName(auth.name))
          .catch(error => console.error('Saving the account name failed:', error));
      }
      return res.status(200).json({ success: true, role, can_be_instructor: canBeInstructor });
    } catch (error) {
      console.error('Account role lookup failed:', error);
      return res.status(500).json({ error: 'Internal server error' });
    }
  }

  let body;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body;
  } catch {
    return res.status(400).json({ error: 'Request body must be valid JSON' });
  }

  if (req.method === 'POST') {
    const email = normalizeEmail(auth.email);
    if (!email || auth.email_verified !== true) {
      return res.status(403).json({ error: 'Verify your email address first, then request access.' });
    }
    try {
      if (await isApprovedInstructor(db, auth)) return res.status(200).json({ success: true, approved: true });
      const requestRef = db.collection(INSTRUCTOR_REQUESTS).doc(email);
      const earlier = await requestRef.get();
      await requestRef.set({
        email,
        name: cleanName(auth.name),
        note: typeof body?.note === 'string' ? body.note.replace(/\s+/g, ' ').trim().slice(0, 200) : '',
        requested_at: earlier.exists ? earlier.data().requested_at : new Date().toISOString(),
      });
      return res.status(200).json({ success: true, requested: true });
    } catch (error) {
      console.error('Instructor access request failed:', error);
      return res.status(500).json({ error: 'Could not send your request. Please try again.' });
    }
  }

  if (req.method === 'PUT') {
    const role = body?.role;
    if (!VALID_ROLES.has(role)) {
      return res.status(400).json({ error: 'role must be student or instructor' });
    }

    try {
      if (role === 'instructor' && !await canUseInstructorRole(db, auth)) {
        const email = normalizeEmail(auth.email);
        const request = email ? await db.collection(INSTRUCTOR_REQUESTS).doc(email).get() : null;
        return res.status(403).json({
          error: 'This account isn’t on the instructor list yet.',
          code: 'INSTRUCTOR_NOT_APPROVED',
          requested: Boolean(request?.exists),
        });
      }
      const snapshot = await profileRef.get();
      const now = new Date().toISOString();
      await profileRef.set({
        email: auth.email || null,
        role,
        ...(role === 'instructor' && cleanName(auth.name) ? { name: cleanName(auth.name) } : {}),
        created_at: snapshot.exists ? snapshot.data().created_at || now : now,
        updated_at: now,
      }, { merge: true });
      return res.status(200).json({ success: true, role });
    } catch (error) {
      console.error('Account role update failed:', error);
      return res.status(500).json({ error: 'Internal server error' });
    }
  }
}
