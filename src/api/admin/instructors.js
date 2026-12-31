// Admin endpoint for the instructor list: who may create courses (see account/instructorAccess.js).
//
//   GET                                            -> { instructors, requests, tas }
//   POST   ?action=add     { people: [{name,email}] } -> adds them, answers their requests and emails them
//   POST   ?action=decline { email }               -> drops a request
//   DELETE                 { email }               -> removes someone from the list
//
// Every change counts on the person's next request; nothing needs a redeploy.

import { getDb } from '../firestore.js';
import { requireAdmin } from './auth.js';
import { INSTRUCTOR_ALLOWLIST, INSTRUCTOR_REQUESTS, instructorEmails } from '../account/instructorAccess.js';
import { COURSE_STAFF } from '../instructor/staff.js';
import { normalizeEmail, readPeople } from '../../shared/people.js';
import { approvedEmail, sendAccessEmails } from '../../services/accessEmails.js';

const MAX_PEOPLE = 5000;
const BATCH_LIMIT = 400;

/** Everyone who is a TA, once each, with their courses. The courses' instructors add and remove them. */
async function courseTas(db, accounts) {
  const staff = (await db.collection(COURSE_STAFF).where('role', '==', 'ta').get()).docs.map(doc => doc.data());
  const courseIds = [...new Set(staff.map(entry => entry.course_doc))];
  const courses = new Map();
  for (let offset = 0; offset < courseIds.length; offset += 100) {
    const chunk = courseIds.slice(offset, offset + 100);
    const docs = await Promise.all(chunk.map(id => db.collection('instructor_courses').doc(id).get()));
    docs.forEach((doc, index) => { if (doc.exists) courses.set(chunk[index], doc.data()); });
  }
  const tas = new Map();
  for (const { email, name, course_doc: courseDoc, added_by: addedBy } of staff) {
    const course = courses.get(courseDoc);
    if (!course) continue;
    const account = accounts.get(email);
    if (!tas.has(email)) tas.set(email, { email, name: '', has_account: Boolean(account), courses: [] });
    const ta = tas.get(email);
    ta.name ||= name || account?.name || account?.preferred_first_name || '';
    ta.courses.push({ name: course.course_name || '', term: course.term || '', added_by: addedBy || '' });
  }
  for (const ta of tas.values()) ta.courses.sort((a, b) => a.name.localeCompare(b.name));
  return [...tas.values()].sort((a, b) => a.email.localeCompare(b.email));
}

async function overview(db) {
  const [listed, requests, profiles] = await Promise.all([
    db.collection(INSTRUCTOR_ALLOWLIST).get(),
    db.collection(INSTRUCTOR_REQUESTS).get(),
    db.collection('user_profiles').get(),
  ]);
  const accounts = new Map(profiles.docs.map(doc => [String(doc.data().email || '').toLowerCase(), doc.data()]));
  const instructors = new Map(listed.docs.map(doc => [doc.id, { ...doc.data(), email: doc.id }]));
  // The older list in the server's settings still counts, but can't be changed from here.
  for (const email of instructorEmails()) {
    instructors.set(email, { ...instructors.get(email), email, in_server_settings: true });
  }
  return {
    instructors: [...instructors.values()].map(person => {
      const account = accounts.get(person.email);
      return {
        email: person.email,
        name: person.name || account?.name || account?.preferred_first_name || '',
        added_at: person.added_at || null,
        added_by: person.added_by || null,
        in_server_settings: Boolean(person.in_server_settings),
        has_account: Boolean(account),
      };
    }).sort((a, b) => a.email.localeCompare(b.email)),
    requests: requests.docs.map(doc => ({ ...doc.data(), email: doc.id }))
      .sort((a, b) => String(a.requested_at).localeCompare(String(b.requested_at))),
    tas: await courseTas(db, accounts),
  };
}

// Core logic with an injectable db, like runStudyAction.
export async function runInstructorsAction(req, res, db = getDb(), sendEmails = sendAccessEmails) {
  try {
    if (req.method === 'GET') return res.status(200).json({ success: true, ...await overview(db) });

    if (req.method === 'POST' && req.query?.action === 'add') {
      const read = readPeople(req.body?.people);
      if (!read?.people.length) return res.status(400).json({ error: 'Enter at least one valid email address.' });
      if (read.people.length > MAX_PEOPLE) return res.status(400).json({ error: `Add at most ${MAX_PEOPLE} people at a time.` });
      const listed = new Map((await db.collection(INSTRUCTOR_ALLOWLIST).get()).docs.map(doc => [doc.id, doc.data()]));
      const now = new Date().toISOString();
      for (let offset = 0; offset < read.people.length; offset += BATCH_LIMIT / 2) {
        const batch = db.batch();
        for (const { email, name } of read.people.slice(offset, offset + BATCH_LIMIT / 2)) {
          const earlier = listed.get(email);
          batch.set(db.collection(INSTRUCTOR_ALLOWLIST).doc(email), {
            added_at: now,
            added_by: req.adminUser?.email || null,
            ...earlier,
            email,
            name: name || earlier?.name || '',
          });
          batch.delete(db.collection(INSTRUCTOR_REQUESTS).doc(email));
        }
        await batch.commit();
      }
      const added = read.people.filter(({ email }) => !listed.has(email));
      // Those in the server's settings could create courses already.
      const inSettings = new Set(instructorEmails());
      const emails = await sendEmails(added.filter(({ email }) => !inSettings.has(email)).map(({ email }) => approvedEmail(email)));
      return res.status(200).json({
        ...emails,
        success: true, added: added.length, already: read.people.length - added.length, invalid: read.invalid, ...await overview(db),
      });
    }

    const email = normalizeEmail(req.body?.email);
    if (!email) return res.status(400).json({ error: 'A valid email address is required.' });
    if (req.method === 'POST' && req.query?.action === 'decline') {
      await db.collection(INSTRUCTOR_REQUESTS).doc(email).delete();
      return res.status(200).json({ success: true, ...await overview(db) });
    }
    if (req.method === 'DELETE') {
      await db.collection(INSTRUCTOR_ALLOWLIST).doc(email).delete();
      return res.status(200).json({ success: true, ...await overview(db) });
    }
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (error) {
    console.error('Instructor list request failed:', error);
    return res.status(500).json({ error: 'Could not load or change the instructor list. Please try again.' });
  }
}

export default requireAdmin((req, res) => runInstructorsAction(req, res));
