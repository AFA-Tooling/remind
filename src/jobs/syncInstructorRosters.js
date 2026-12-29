/**
 * Daily roster job for courses created in the instructor dashboard.
 *
 * For every published, unarchived course with a Gradescope ID, refreshes its
 * students (class_roster) and their submission statuses (assignment_submissions)
 * from Gradescope, using the same code as the dashboard's Sync buttons. New
 * students join the course; dropped students leave it; submitted work stops
 * getting reminders. Assignments are never touched: professors sync those
 * themselves and approve what is new.
 *
 * Courses set up with Google Sheets (CS61A, CS10, CS61C) are not dashboard
 * courses and are left alone.
 *
 * Usage:
 *   node src/jobs/syncInstructorRosters.js           # dry run: list the courses only
 *   node src/jobs/syncInstructorRosters.js --apply   # sync them (reads Gradescope, writes Firestore)
 *
 * Run it shortly before the daily reminder job. One course failing (for
 * example, the shared account isn't a TA there) never stops the others; the
 * job exits with code 1 if any course failed, so the scheduler shows it.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

/** The dashboard courses the daily job refreshes. */
export async function coursesToSync(db) {
  const snapshot = await db.collection('instructor_courses').where('status', '==', 'finalized').get();
  return snapshot.docs.filter(doc => {
    const course = doc.data();
    return course.gradescope_course_id && !course.archived;
  });
}

/**
 * Refreshes every course's roster and submissions, one course at a time.
 * Returns { synced: [...], failed: [...] }.
 */
export async function syncAllRosters(db, { apply = false, importRoster, log = console.log } = {}) {
  const { refreshCourseRoster } = await import('../api/instructor/courses.js');
  const courses = await coursesToSync(db);
  log(`${courses.length} dashboard course${courses.length === 1 ? '' : 's'} to refresh${apply ? '' : ' (dry run: nothing is read or written)'}`);
  const synced = [];
  const failed = [];
  for (const doc of courses) {
    const course = doc.data();
    const label = `${course.course_code || '(no code yet)'} "${course.course_name}" (Gradescope ${course.gradescope_course_id})`;
    if (!apply) {
      log(`  would refresh ${label}`);
      continue;
    }
    try {
      const summary = await refreshCourseRoster(db, doc, importRoster);
      synced.push({ course_id: course.course_id, ...summary });
      log(`  ✓ ${label}: ${summary.students} students (${summary.with_accounts} with AutoRemind accounts, `
        + `${summary.added} added, ${summary.removed} removed), ${summary.submissions} submission statuses`);
    } catch (error) {
      failed.push({ course_id: course.course_id, error: String(error?.message || error) });
      log(`  ✗ ${label}: ${String(error?.message || error).split('\n')[0]}`);
    }
  }
  if (apply) log(`Done: ${synced.length} refreshed, ${failed.length} failed.`);
  return { synced, failed };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const envPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../.env.local');
  if (fs.existsSync(envPath)) {
    const dotenv = await import('dotenv');
    dotenv.config({ path: envPath });
  }
  const { getDb } = await import('../api/firestore.js');
  const { failed } = await syncAllRosters(getDb(), { apply });
  process.exit(failed.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error('Daily roster job failed:', error);
    process.exit(1);
  });
}
