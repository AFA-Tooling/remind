import { getDb } from '../firestore.js';
import { verifyUserAuth } from '../auth/verifyUser.js';
import { getStudyStatus } from '../study/studyStatus.js';
import { LOCKOUT_MESSAGE } from '../study/messages.js';
import { buildNewStudent, resolveCourseCode, resolveCourseCodes } from '../students/defaults.js';
import { resolveAccountRole } from '../account/role.js';
import { canUseInstructorRole } from '../account/instructorAccess.js';

// Creates a minimal student document on first login (idempotent — no-op if already
// exists, so a doc already created at consent time keeps its preferences).
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const authResult = await verifyUserAuth(req);
  if (!authResult.authorized) {
    return res.status(401).json({ error: authResult.error });
  }

  try {
    let body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const { display_name } = body || {};

    const loginEmail = authResult.email;
    if (!loginEmail) {
      return res.status(400).json({ error: 'user_email is required' });
    }

    const db = getDb();
    // Same check as GET /api/account/role: a saved role, or an existing students record.
    const instructorApproved = await canUseInstructorRole(db, authResult);
    if (await resolveAccountRole(db, authResult.uid, loginEmail, { instructorApproved }) !== 'student') {
      return res.status(403).json({ error: 'Student role required', code: 'STUDENT_ROLE_REQUIRED' });
    }

    // Study-gating: don't create a student doc for non-consented users.
    const study = await getStudyStatus(db, loginEmail);
    if (study.status === 'not_consented') {
      return res.status(403).json({ error: 'Not consented', code: 'NOT_CONSENTED', message: LOCKOUT_MESSAGE });
    }

    const docRef = db.collection('students').doc(loginEmail);
    const existing = await docRef.get();

    if (existing.exists) {
      // Keep courses fresh from roster for returning users.
      const { syncStudentCourseFromRoster } = await import('../students/syncCourse.js');
      const synced = await syncStudentCourseFromRoster(db, loginEmail, existing.data());
      return res.status(200).json({
        success: true,
        created: false,
        data: synced.data || existing.data(),
        course_synced: synced.patched,
      });
    }

    const rosterSnap = await db.collection('class_roster').doc(loginEmail.toLowerCase()).get();
    const rosterEntry = rosterSnap.exists ? rosterSnap.data() : null;
    if (rosterEntry) {
      // Instructor-created courses' types, for building the new student's defaults.
      const { loadCourses, studentCourseCodes } = await import('../../shared/courses.js');
      await loadCourses(db, studentCourseCodes(rosterEntry));
    }
    const newStudent = buildNewStudent({
      email: loginEmail,
      displayName: display_name,
      courseCode: resolveCourseCode(rosterEntry),
      courseCodes: resolveCourseCodes(rosterEntry),
      enrolledVia: 'signup',
    });

    // An instructor who switches to student keeps the name they already chose.
    const profile = await db.collection('user_profiles').doc(authResult.uid).get();
    const chosenName = profile.exists ? profile.data().preferred_first_name : null;
    if (chosenName) newStudent.preferred_first_name = chosenName;

    await docRef.set(newStudent);
    return res.status(201).json({ success: true, created: true, data: newStudent });

  } catch (error) {
    return res.status(500).json({ error: 'Internal server error', details: error.message });
  }
}
