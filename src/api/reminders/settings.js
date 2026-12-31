import { getDb } from '../firestore.js';
import { sendWelcomeEmail } from '../../services/welcomeEmail.js';
import { verifyUserAuth } from '../auth/verifyUser.js';
import { getStudyStatus } from '../study/studyStatus.js';
import { LOCKOUT_MESSAGE, WAITLIST_MESSAGE } from '../study/messages.js';
import {
  sanitizeCategoryPrefs,
  sanitizeExtraReminderDays,
  sanitizeMainReminderOff,
  sanitizeCourseSettings,
  getCourse,
  studentCourseCodes,
} from '../../shared/courses.js';
import { syncStudentCourseFromRoster } from '../students/syncCourse.js';

// deps is overridable only for tests — production always uses the real
// modules via the defaults below (same pattern as canvas/disconnect.js).
export default async function handler(req, res, deps = {}) {
  const verifyAuth = deps.verifyUserAuth || verifyUserAuth;
  const dbFactory = deps.getDb || getDb;
  const studyStatusFor = deps.getStudyStatus || getStudyStatus;
  const syncCourse = deps.syncStudentCourseFromRoster || syncStudentCourseFromRoster;
  const sendWelcome = deps.sendWelcomeEmail || sendWelcomeEmail;

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const authResult = await verifyAuth(req);
  if (!authResult.authorized) {
    return res.status(401).json({ error: authResult.error });
  }

  try {
    // Study-gating: non-consented students may not save settings at all.
    // Waitlisted/pending students DO save (their prefs activate when access opens),
    // but the response flags them so the UI can show the waitlist popup.
    const study = await studyStatusFor(dbFactory(), authResult.email);
    if (study.status === 'not_consented') {
      return res.status(403).json({ error: 'Not consented', code: 'NOT_CONSENTED', message: LOCKOUT_MESSAGE });
    }
    const waitlisted = study.status === 'waitlisted' || study.status === 'pending';

    let body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;

    const {
      channels = {},
      days_before,
      preferred_first_name,
      category_prefs,
      project_early_reminder,
      release_reminder,
      extra_reminder_days,
      main_reminder_off,
      sync_all_courses,
      course_settings,
    } = body;

    const loginEmail = authResult.email;

    const phoneNumber = channels.sms || null;
    const discordId = channels.discord || null;
    const wantsEmailChannel = !!channels.email;

    if (!loginEmail || typeof days_before !== 'number') {
      return res.status(400).json({ error: 'Invalid request data' });
    }

    const clampedDays = Math.max(0, Math.min(5, Math.round(days_before)));
    const preferredFirstName = preferred_first_name ? preferred_first_name.trim() : null;

    const db = dbFactory();
    const docRef = db.collection('students').doc(loginEmail);

    // Check if user already exists (to detect new vs returning user)
    const existingDoc = await docRef.get();
    const existingUser = existingDoc.exists ? existingDoc.data() : null;
    const alreadySentWelcome = existingUser?.welcome_email_sent === true;

    // Refresh course from roster before validating category prefs.
    const synced = await syncCourse(db, loginEmail, existingUser);
    const courseCode = synced.courseCode || existingUser?.course_code || null;
    const course = getCourse(courseCode);
    const courseCodes = Array.isArray(synced.courseCodes)
      ? synced.courseCodes
      : studentCourseCodes(existingUser || {});
    // A student in several courses has one shared settings set covering all of
    // them, so it's cleaned against every course's types and features. With one
    // course (or none) this is exactly the old single-course behavior.
    const multiCourse = courseCodes.length >= 2;
    const knownCourses = courseCodes.map((code) => getCourse(code)).filter(Boolean);
    const settingsScope = multiCourse ? courseCodes : courseCode;
    const featureOn = (name) => (multiCourse
      ? knownCourses.some((c) => c.features?.[name]?.enabled)
      : !!course?.features?.[name]?.enabled);

    const studentData = {
      email: loginEmail,
      phone_number: phoneNumber ? phoneNumber.trim() : null,
      discord_id: discordId ? discordId.trim() : null,
      days_before_deadline: clampedDays,
      phone_pref: !!phoneNumber,
      email_pref: wantsEmailChannel,
      discord_pref: !!discordId,
      preferred_first_name: preferredFirstName || null,
      updated_at: new Date().toISOString(),
    };

    const hasCourse = multiCourse ? knownCourses.length > 0 : !!course;
    if (category_prefs && typeof category_prefs === 'object' && hasCourse) {
      studentData.category_prefs = sanitizeCategoryPrefs(settingsScope, category_prefs);
      if (featureOn('project_early_reminder')) {
        studentData.project_early_reminder = !!project_early_reminder;
      }
      if (featureOn('release_reminder')) {
        studentData.release_reminder = !!release_reminder;
      }
    }

    // Extra reminder days ("Advanced options"). Not roster-gated: every student
    // has at least the "other" row for bCourses / uncategorized assignments.
    // Omitted from the request → leave whatever is stored untouched.
    if (extra_reminder_days !== undefined) {
      const cleanExtras = sanitizeExtraReminderDays(settingsScope, extra_reminder_days);
      if (cleanExtras === null) {
        return res.status(400).json({ error: 'extra_reminder_days must be an object' });
      }
      studentData.extra_reminder_days = cleanExtras;
    }

    // Types whose main (slider) reminder was unticked in the grid. Same
    // omitted → untouched rule as extra_reminder_days.
    if (main_reminder_off !== undefined) {
      const cleanOff = sanitizeMainReminderOff(settingsScope, main_reminder_off);
      if (cleanOff === null) {
        return res.status(400).json({ error: 'main_reminder_off must be an array' });
      }
      studentData.main_reminder_off = cleanOff;
    }

    // "Use the same settings for all my courses". Omitted → untouched.
    if (sync_all_courses !== undefined) {
      if (typeof sync_all_courses !== 'boolean') {
        return res.status(400).json({ error: 'sync_all_courses must be true or false' });
      }
      studentData.sync_all_courses = sync_all_courses;
    }

    // Each course's own settings (used while sync_all_courses is false). Only
    // the student's own courses and bCourses are kept. Each entry is written
    // whole, so set({merge: true}) replaces every field inside it. Courses the
    // request leaves out keep what's stored. Omitted → untouched.
    if (course_settings !== undefined) {
      const cleanCourseSettings = sanitizeCourseSettings(courseCodes, course_settings, clampedDays);
      if (cleanCourseSettings === null) {
        return res.status(400).json({ error: 'course_settings must be an object' });
      }
      if (Object.keys(cleanCourseSettings).length > 0) {
        studentData.course_settings = cleanCourseSettings;
      }
    }

    // Document ID = email — set(merge:true) acts as upsert
    await docRef.set(studentData, { merge: true });
    // The same name shows if they switch to their instructor role.
    if (authResult.uid) {
      await db.collection('user_profiles').doc(authResult.uid)
        .set({ preferred_first_name: preferredFirstName || null }, { merge: true });
    }
    const saved = (await docRef.get()).data();

    // Send welcome email on first settings save with email enabled.
    // Skip for waitlisted students — they get no notifications yet, so a
    // "you're all set" welcome would be misleading.
    if (wantsEmailChannel && !alreadySentWelcome && !waitlisted) {
      try {
        console.log(`[Settings] Sending welcome email to new user: ${loginEmail}`);

        const welcomeResult = await sendWelcome({
          email: loginEmail,
          preferred_name: preferredFirstName || 'there',
          channels: {
            email: { enabled: wantsEmailChannel },
            sms: { enabled: !!phoneNumber, value: phoneNumber },
            discord: { enabled: !!discordId, value: discordId }
          },
          days_before: clampedDays
        });

        if (welcomeResult.success) {
          console.log(`[Settings] Welcome email sent successfully to ${loginEmail}`);
          await docRef.update({ welcome_email_sent: true });
        } else {
          console.error(`[Settings] Failed to send welcome email: ${welcomeResult.error}`);
        }
      } catch (welcomeError) {
        // Log error but don't fail the settings save
        console.error(`[Settings] Welcome email error: ${welcomeError.message}`);
      }
    }

    return res.status(200).json({
      success: true,
      data: saved,
      waitlisted,
      message: waitlisted ? WAITLIST_MESSAGE : null,
    });

  } catch (error) {
    return res.status(500).json({ error: 'Internal server error', details: error.message });
  }
}
