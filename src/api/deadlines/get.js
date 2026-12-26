import { getDb } from '../firestore.js';
import { verifyUserAuth } from '../auth/verifyUser.js';
import { studentCourseCodes } from '../../shared/courses.js';

/**
 * Enrollment (and which courses' deadlines to show) comes from the student's
 * own courses — course_codes, or the legacy single course_code for students
 * who haven't synced yet (studentCourseCodes reads both), the same fields the
 * daily reminder job uses. A student in several courses sees every one of
 * their courses' deadlines, matching the reminders they get. Previously this
 * checked assignment_submissions for /any/ row and then returned every
 * deadline in the whole collection with no course filter at all, so every
 * student saw every course's assignments mixed together.
 *
 * Takes `db` rather than calling getDb() itself so it's testable against a
 * fake Firestore without touching the real one.
 */
export async function getStudentDeadlines(db, userEmail) {
  const studentDoc = await db.collection('students').doc(userEmail).get();
  const student = studentDoc.exists ? studentDoc.data() : null;
  const codes = student ? studentCourseCodes(student) : [];
  // Deadlines store the code as written; keep the legacy value as-is too in
  // case it isn't upper case.
  const legacy = String(student?.course_code || '').trim();
  if (legacy && codes.includes(legacy.toUpperCase()) && !codes.includes(legacy)) codes.push(legacy);

  if (!codes.length) {
    return { enrolled: false, data: [] };
  }

  const snapshots = await Promise.all(codes.map(code =>
    db.collection('deadlines').where('course_code', '==', code).get()));
  const seen = new Set();
  const deadlines = [];
  for (const snapshot of snapshots) {
    for (const doc of snapshot.docs) {
      if (seen.has(doc.id)) continue;
      seen.add(doc.id);
      deadlines.push({ id: doc.id, ...doc.data() });
    }
  }

  deadlines.sort((a, b) => {
    const da = a.due ? new Date(a.due) : new Date(0);
    const db_ = b.due ? new Date(b.due) : new Date(0);
    return da - db_;
  });

  return { enrolled: true, data: deadlines };
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const authResult = await verifyUserAuth(req);
  if (!authResult.authorized) {
    return res.status(401).json({ error: authResult.error });
  }

  try {
    const result = await getStudentDeadlines(getDb(), authResult.email);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    return res.status(500).json({ error: 'Internal server error', details: error.message });
  }
}
