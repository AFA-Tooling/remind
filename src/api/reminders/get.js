import { getDb } from '../firestore.js';
import { verifyUserAuth } from '../auth/verifyUser.js';
import {
    publicCourseConfig,
    sanitizeExtraReminderDays,
    sanitizeMainReminderOff,
    sanitizeCourseSettingsEntry,
    categoryIdsForCourses,
    studentCourseCodes,
    BCOURSES_SETTINGS_KEY,
} from '../../shared/courses.js';
import {
  syncStudentCourseFromRoster,
  prefsForResponse,
} from '../students/syncCourse.js';

// deps is overridable only for tests — production always uses the real
// modules via the defaults below (same pattern as canvas/disconnect.js).
export default async function handler(req, res, deps = {}) {
    const verifyAuth = deps.verifyUserAuth || verifyUserAuth;
    const dbFactory = deps.getDb || getDb;
    const syncCourse = deps.syncStudentCourseFromRoster || syncStudentCourseFromRoster;

    if (req.method !== 'GET') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const authResult = await verifyAuth(req);
    if (!authResult.authorized) {
        return res.status(401).json({ error: authResult.error });
    }

    try {
        const loginEmail = authResult.email;

        const db = dbFactory();
        // Documents in 'students' collection are keyed by email
        const docSnap = await db.collection('students').doc(loginEmail).get();

        if (!docSnap.exists) {
            return res.status(404).json({ error: 'User not found' });
        }

        // Roster is authoritative: refresh course_code before returning prefs.
        const synced = await syncCourse(db, loginEmail, docSnap.data());
        const data = synced.data;

        const courseCode = synced.courseCode || data.course_code || null;
        const course = publicCourseConfig(courseCode);
        const courseCodes = Array.isArray(synced.courseCodes)
            ? synced.courseCodes
            : studentCourseCodes(data);
        const courses = courseCodes.map((code) => publicCourseConfig(code)).filter(Boolean);
        // With several courses, the shared ("all courses") settings cover every
        // course's types; with one course this is the old single-course shape.
        const multiCourse = courses.length >= 2;
        const settingsScope = multiCourse ? courses.map((c) => c.course_code) : courseCode;
        const savedPrefs = data.category_prefs && typeof data.category_prefs === 'object'
            ? data.category_prefs : {};
        const categoryPrefs = multiCourse
            ? Object.fromEntries(categoryIdsForCourses(settingsScope)
                .map((id) => [id, savedPrefs[id] !== false]))
            : prefsForResponse(courseCode, data.category_prefs);
        // Same cleanup as on save, so the grid always gets one row per type
        // (as [] when nothing is ticked), even if nothing has been saved yet.
        const extraReminderDays =
            sanitizeExtraReminderDays(settingsScope, data.extra_reminder_days || {}) ||
            sanitizeExtraReminderDays(settingsScope, {});

        // Each course's own saved settings (only meaningful for students in
        // several courses). Courses with nothing saved are left out; the page
        // starts them from the shared settings.
        const courseSettings = {};
        if (multiCourse && data.course_settings && typeof data.course_settings === 'object') {
            for (const key of [...settingsScope, BCOURSES_SETTINGS_KEY]) {
                const stored = data.course_settings[key];
                if (!stored || typeof stored !== 'object') continue;
                const clean = sanitizeCourseSettingsEntry(key, stored, data.days_before_deadline || 0);
                if (clean) courseSettings[key] = clean;
            }
        }

        return res.status(200).json({
            success: true,
            data: {
                preferred_first_name: data.preferred_first_name || null,
                phone_number: data.phone_number || null,
                discord_id: data.discord_id || null,
                days_before_deadline: data.days_before_deadline || 0,
                email_pref: data.email_pref || false,
                phone_pref: data.phone_pref || false,
                discord_pref: data.discord_pref || false,
                email: data.email,
                canvas_connected: data.canvas_connected || false,
                canvas_domain: data.canvas_domain || null,
                on_roster: synced.onRoster,
                course_code: courseCode,
                course,
                category_prefs: categoryPrefs,
                extra_reminder_days: extraReminderDays,
                main_reminder_off: sanitizeMainReminderOff(settingsScope, data.main_reminder_off || []),
                project_early_reminder: data.project_early_reminder === true,
                // Opt-out: release-day notifications are on unless explicitly disabled.
                release_reminder: data.release_reminder !== false,
                course_synced: synced.patched,
                // Every course the student is in, for the course buttons.
                course_codes: courses.map((c) => c.course_code),
                courses,
                sync_all_courses: data.sync_all_courses !== false,
                course_settings: courseSettings,
            }
        });

    } catch (error) {
        return res.status(500).json({ error: 'Internal server error', details: error.message });
    }
}
