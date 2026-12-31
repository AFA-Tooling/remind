import { getDb } from '../firestore.js';
import { verifyUserAuth } from '../auth/verifyUser.js';
import { instructorAccess, isOnInstructorList } from '../account/instructorAccess.js';
import { courseAccess, findOwnedCourse } from './courses.js';
import { COURSE_STAFF, MANUAL_STUDENTS, STAFF_ROLES, courseStaff, manualStudents, personDocId, runsCourse, waitingRoster } from './staff.js';
import { addToCourseRoster, courseRosterDocs, ensureCourseCode, removeFromCourseRoster } from './studentRecords.js';
import { cleanName, normalizeEmail, readPeople } from '../../shared/people.js';
import { courseEmail, sendAccessEmails } from '../../services/accessEmails.js';

const MAX_PEOPLE = 3000;
const BATCH_LIMIT = 400;

async function saveAll(db, collection, records) {
  for (let offset = 0; offset < records.length; offset += BATCH_LIMIT) {
    const batch = db.batch();
    for (const [id, record] of records.slice(offset, offset + BATCH_LIMIT)) {
      batch.set(db.collection(collection).doc(id), record);
    }
    await batch.commit();
  }
}

/** Which of these docs exist: Map of id -> data. */
async function existingDocs(db, collection, ids) {
  const found = new Map();
  const wanted = [...new Set(ids)];
  for (let offset = 0; offset < wanted.length; offset += 100) {
    const chunk = wanted.slice(offset, offset + 100);
    const snaps = await Promise.all(chunk.map(id => db.collection(collection).doc(id).get()));
    snaps.forEach((snap, index) => { if (snap.exists) found.set(chunk[index], snap.data()); });
  }
  return found;
}

const byName = (a, b) => (a.name || a.email).localeCompare(b.name || b.email, undefined, { sensitivity: 'base' });

async function staffList(db, course, courseDocId, viewerEmail) {
  const [added, ownerProfile] = await Promise.all([
    courseStaff(db, courseDocId),
    db.collection('user_profiles').doc(course.owner_uid).get(),
  ]);
  const owner = ownerProfile.exists ? ownerProfile.data() : {};
  const members = await Promise.all(added.map(async member => {
    const profiles = await db.collection('user_profiles').where('email', '==', member.email).get();
    const profile = profiles.docs[0]?.data();
    return {
      email: member.email,
      name: member.name || profile?.name || profile?.preferred_first_name || '',
      role: member.role,
      role_name: STAFF_ROLES[member.role] || 'Instructor',
      has_account: Boolean(profile),
    };
  }));
  return [
    {
      email: owner.email || '',
      name: owner.name || owner.preferred_first_name || '',
      role: 'owner',
      role_name: 'Instructor',
      has_account: true,
    },
    ...members.sort(byName),
  ].map(member => ({ ...member, is_you: Boolean(member.email) && member.email.toLowerCase() === viewerEmail }));
}

/** Who the course's roster lists: [{ key, name, email }]. Before publishing, that is what Gradescope listed. */
async function rosterStudents(courseDoc, waiting, db) {
  const course = courseDoc.data();
  if (course.status !== 'finalized') {
    return (waiting?.students || []).map(({ name, email }) => ({ key: normalizeEmail(email) || email, name, email }));
  }
  const docs = course.course_code ? await courseRosterDocs(db, course.course_code) : [];
  return docs.map(doc => ({ key: doc.id, name: doc.data().name, email: doc.data().email }));
}

/**
 * Everyone on the course's roster and everyone added by hand. Only what staff need is
 * sent: never phone numbers, reminder settings or research study groups.
 */
async function studentList(db, courseDoc, waiting) {
  const [roster, byHand] = await Promise.all([
    rosterStudents(courseDoc, waiting, db),
    manualStudents(db, courseDoc.id),
  ]);
  const students = new Map(roster.map(({ key, name, email }) =>
    [key, { email: email || key, name: name || '', added_by_hand: false }]));
  for (const { email, name, on_gradescope: onGradescope } of byHand) {
    if (onGradescope && students.has(email)) continue;
    students.set(email, { email, name: name || students.get(email)?.name || '', added_by_hand: true });
  }
  // Accounts are kept under the login email, which is lowercase; older ones may not be.
  const accounts = await existingDocs(db, 'students', [...students].flatMap(([key, { email }]) => [key, email]));
  return [...students].map(([key, student]) => ({
    ...student, has_account: accounts.has(key) || accounts.has(student.email),
  })).sort(byName);
}

/**
 * The people of one course.
 *   GET    ?course_id=                                      staff and students
 *   POST   { course_id, kind: 'staff', role, people }       add co-instructors (who must be on the instructor list) or TAs; not as a TA
 *   POST   { course_id, kind: 'student', people }           add students by hand
 *   DELETE { course_id, kind, email }                       remove one of them
 * people: [{ name, email }]. Adding someone never makes an account. New staff get an email
 * about it, as does a TA who becomes an instructor; students don't.
 */
export default async function handler(req, res, deps = {}) {
  if (!['GET', 'POST', 'DELETE'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' });
  const auth = await (deps.verifyUserAuth || verifyUserAuth)(req);
  if (!auth.authorized) return res.status(401).json({ error: auth.error });
  if (!auth.uid) return res.status(401).json({ error: 'Authenticated user ID is missing' });

  try {
    const db = (deps.getDb || getDb)();
    const access = await instructorAccess(db, auth);
    if (access.error) return res.status(403).json({ error: access.error });

    const input = req.method === 'GET' ? req.query : req.body;
    const courseId = String(input?.course_id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(courseId)) return res.status(400).json({ error: 'A valid course ID is required.' });
    const found = await courseAccess(db, auth, access, courseId);
    const courseDoc = found && await findOwnedCourse(db, found.ownerUid, courseId);
    if (!courseDoc) return res.status(404).json({ error: 'Course not found.' });
    const course = courseDoc.data();
    const viewerEmail = normalizeEmail(auth.email);
    const canManageStaff = runsCourse(found.role);
    const published = course.status === 'finalized';
    const waiting = published ? null : await waitingRoster(db, courseDoc);

    const reply = async (extra = {}) => {
      const [staff, students] = await Promise.all([
        staffList(db, course, courseDoc.id, viewerEmail),
        studentList(db, courseDoc, waiting),
      ]);
      return res.status(200).json({
        success: true,
        staff,
        students,
        can_manage_staff: canManageStaff,
        published,
        roster_synced_at: (published ? course.roster_synced_at : waiting?.synced_at) || null,
        ...extra,
      });
    };
    if (req.method === 'GET') return await reply();

    const { kind } = input;
    if (kind !== 'staff' && kind !== 'student') return res.status(400).json({ error: 'Choose staff or students.' });
    if (kind === 'staff' && !canManageStaff) {
      return res.status(403).json({ error: 'Only this course’s instructors can change its staff.' });
    }
    const collection = kind === 'staff' ? COURSE_STAFF : MANUAL_STUDENTS;

    if (req.method === 'DELETE') {
      const email = normalizeEmail(input.email);
      const ref = email && db.collection(collection).doc(personDocId(courseDoc.id, email));
      const person = ref && await ref.get();
      if (kind === 'staff' && email === viewerEmail) {
        return res.status(400).json({ error: 'You can’t remove yourself. Ask another instructor of this course.' });
      }
      if (!person?.exists) return res.status(404).json({ error: 'That person was not added by hand.' });
      await ref.delete();
      // Someone Gradescope lists too stays on the roster until Gradescope drops them.
      if (kind === 'student' && published && !person.data().on_gradescope) {
        await removeFromCourseRoster(db, await ensureCourseCode(db, courseDoc), [email]);
      }
      return await reply();
    }

    const read = readPeople(input.people);
    if (!read?.people.length) return res.status(400).json({ error: 'Enter at least one valid email address.' });
    if (read.people.length > MAX_PEOPLE) return res.status(400).json({ error: `Add at most ${MAX_PEOPLE} people at a time.` });
    if (kind === 'staff' && !Object.hasOwn(STAFF_ROLES, input.role)) return res.status(400).json({ error: 'Choose a role.' });

    const already = new Map((await (kind === 'staff' ? courseStaff : manualStudents)(db, courseDoc.id))
      .map(person => [person.email, person]));
    // The creator is on the staff already, nobody changes their own role, and a student
    // the roster lists needs no adding.
    const ownerEmail = async () => normalizeEmail((await db.collection('user_profiles').doc(course.owner_uid).get()).data()?.email);
    const skip = new Set(kind === 'staff'
      ? [viewerEmail, await ownerEmail()]
      : (await rosterStudents(courseDoc, waiting, db)).map(({ key }) => key).filter(key => !already.has(key)));
    let people = read.people.filter(person => !skip.has(person.email));
    // A co-instructor runs the course like its creator, so must be an approved instructor too.
    const notOnList = [];
    if (kind === 'staff' && input.role === 'co_instructor') {
      const listed = await Promise.all(people.map(({ email }) => isOnInstructorList(db, email)));
      notOnList.push(...people.filter((_, index) => !listed[index]).map(({ email }) => email));
      people = people.filter((_, index) => listed[index]);
      if (notOnList.length && !people.length) {
        return res.status(400).json({
          error: `${notOnList.join(', ')} ${notOnList.length === 1 ? 'isn’t' : 'aren’t'} approved as ${notOnList.length === 1 ? 'an instructor' : 'instructors'} on AutoRemind yet. They can sign in and request access, or you can add them as a TA.`,
        });
      }
    }
    const now = new Date().toISOString();
    const records = people.map(({ email, name }) => {
      const earlier = already.get(email);
      return [personDocId(courseDoc.id, email), {
        added_by: viewerEmail,
        added_at: now,
        ...earlier,
        course_doc: courseDoc.id,
        course_id: courseId,
        owner_uid: found.ownerUid,
        email,
        name: name || earlier?.name || '',
        ...(kind === 'staff' ? { role: input.role } : {}),
      }];
    });
    await saveAll(db, collection, records);
    if (kind === 'student' && published && records.length) {
      await addToCourseRoster(db, await ensureCourseCode(db, courseDoc), records.map(([, record]) => record));
    }
    const added = people.filter(({ email }) => !already.has(email)).length;
    const toEmail = kind === 'staff' ? people.filter(({ email }) => {
      const earlier = already.get(email)?.role;
      return !earlier || (earlier === 'ta' && input.role === 'co_instructor');
    }) : [];
    const emails = await (deps.sendAccessEmails || sendAccessEmails)(toEmail.map(({ email }) => courseEmail({
      to: email, role: input.role, courseName: course.course_name, term: course.term,
      addedBy: { name: cleanName(auth.name), email: viewerEmail },
    })));
    return await reply({
      ...emails,
      added, already: read.people.length - notOnList.length - added, ...(notOnList.length ? { not_on_list: notOnList } : {}),
    });
  } catch (error) {
    console.error('Course people request failed:', error);
    return res.status(500).json({ error: 'Could not load or change the people in this course. Please try again.' });
  }
}
