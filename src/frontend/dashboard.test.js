import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

// Runs the real public/index.html in a simulated browser (jsdom) with a fake
// signed-in student and fake /api responses, then clicks through the
// "Advanced options" grid and both Save buttons. Covers the dashboard side of
// extra reminder days, which the API tests can't see.

const PUBLIC = (name) => fileURLToPath(new URL(`../../public/${name}`, import.meta.url));

// Same header/footer injection src/server.js does; the page needs elements
// from both (e.g. #unsubscribe-link) or its script stops early.
// jsdom doesn't fetch external scripts, so the page's own helper script
// (course-progress.js) is inlined, as a browser would load it.
const PAGE_HTML = readFileSync(PUBLIC('index.html'), 'utf8')
  .replace('<!-- HEADER -->', readFileSync(PUBLIC('_header.html'), 'utf8'))
  .replace('<!-- FOOTER -->', readFileSync(PUBLIC('_footer.html'), 'utf8'));
const COURSE_PROGRESS_JS = readFileSync(PUBLIC('course-progress.js'), 'utf8');
const DUE_DATES_JS = readFileSync(PUBLIC('due-dates.js'), 'utf8');

const CS61A = {
  course_code: 'CS61A',
  display_name: 'CS 61A',
  categories: [
    { id: 'lab', label: 'Labs' }, { id: 'homework', label: 'Homework' },
    { id: 'quiz', label: 'Quizzes' },
    { id: 'project', label: 'Projects' },
  ],
  features: {},
};

/** What GET /api/reminders/get returns for the default test student. */
function studentData(overrides = {}) {
  return {
    preferred_first_name: 'Sam',
    email: 'student@berkeley.edu',
    email_pref: true,
    phone_pref: false,
    discord_pref: false,
    days_before_deadline: 3,
    on_roster: true,
    course_code: 'CS61A',
    course: CS61A,
    category_prefs: { lab: true, homework: false, quiz: true, project: true },
    extra_reminder_days: { other: [], lab: [], homework: [], quiz: [], project: [1] },
    canvas_connected: false,
    ...overrides,
  };
}

const fakeResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

/**
 * Load the dashboard. `getStatus` lets a test simulate the settings load failing.
 * `holdSaves` keeps save requests pending until `releaseSaves()` is called.
 * `instructorCourses` signs in an instructor with these courses instead of a student.
 */
async function loadDashboard({ data = studentData(), getStatus = 200, holdSaves = false, instructorCourses = null } = {}) {
  const saves = [];
  const pending = [];
  // The page's own log lines stay off stdout, where Node 20's test runner can mistake them for results.
  const virtualConsole = new VirtualConsole();
  for (const kind of ['error', 'warn', 'jsdomError']) virtualConsole.on(kind, (...args) => console.error(...args));
  const dom = new JSDOM(PAGE_HTML, {
    url: 'http://localhost/index.html',
    virtualConsole,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      // Skip fetching /api/config; external scripts (Firebase SDK, auth.js) aren't loaded.
      window.FIREBASE_API_KEY = 'test';
      window.FIREBASE_AUTH_DOMAIN = 'test';
      window.confirm = () => true;
      window.HTMLElement.prototype.scrollIntoView = () => {};
      window.eval(DUE_DATES_JS);
      window.eval(COURSE_PROGRESS_JS); // the page's script needs CourseProgress

      const user = { email: 'student@berkeley.edu', getIdToken: async () => 'token' };
      window.auth = {
        user,
        _auth: {},
        getToken: async () => 'token',
        // The page asks the account's role (student or instructor) before
        // showing settings; nearly all of these tests are about the student view.
        getAccountRole: async () => (instructorCourses ? 'instructor' : 'student'),
        canBeInstructor: Boolean(instructorCourses),
        onAuthStateChange(cb) {
          cb(null, null, true); // like the real auth.js: "loading" first
          setTimeout(() => cb(user, { user }, false), 0);
          return () => {};
        },
        signOut: async () => {},
      };

      window.fetch = async (url, opts = {}) => {
        const path = new URL(url, 'http://localhost').pathname;
        if (path === '/api/reminders/get') {
          return getStatus === 200
            ? fakeResponse(200, { success: true, data: structuredClone(data) })
            : fakeResponse(getStatus, { error: 'boom' });
        }
        if (path === '/api/reminders/settings') {
          saves.push(JSON.parse(opts.body));
          if (holdSaves) {
            await new Promise((resolve) => pending.push(resolve));
          }
          return fakeResponse(200, { success: true, waitlisted: false });
        }
        if (path === '/api/instructor/courses') {
          return fakeResponse(200, { success: true, courses: instructorCourses || [] });
        }
        if (path === '/api/study/status') return fakeResponse(200, { status: 'autoremind' });
        return fakeResponse(200, { success: true, data: [] });
      };
    },
  });

  const { window } = dom;
  const doc = window.document;
  await waitFor(() => doc.getElementById('auth-guard') === null, 'dashboard to finish loading');

  const $ = (sel) => doc.querySelector(sel);
  const cell = (type, day) => $(`#extra-grid input[data-extra-type="${type}"][data-day="${day}"]`);
  const row = (type) => $(`#extra-grid tr[data-extra-type="${type}"]`);
  const rowTypes = () => [...doc.querySelectorAll('#extra-grid tbody tr')].map((tr) => tr.dataset.extraType);
  const setSlider = (v) => {
    const rng = $('#days-range');
    rng.value = String(v);
    rng.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  const flush = () => new Promise((r) => setTimeout(r, 20));
  const releaseSaves = () => pending.splice(0).forEach((resolve) => resolve());
  const messageShown = () => $('#message-modal')?.style.display === 'flex'
    || [...doc.querySelectorAll('.modal-overlay')].some((m) => m.style.display === 'flex'
      && m.id !== 'success-modal');

  return { window, doc, $, cell, row, rowTypes, setSlider, flush, saves, releaseSaves, messageShown,
    close: () => window.close() };
}

async function waitFor(cond, what, timeoutMs = 3000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

// --- grid rendering ---------------------------------------------------------

test('grid shows one row per course type plus Other / bCourses', async (t) => {
  const d = await loadDashboard();
  t.after(d.close);
  assert.deepEqual(d.rowTypes(), ['lab', 'homework', 'quiz', 'project', 'other']);
  assert.equal(d.doc.querySelectorAll('#extra-grid thead th[data-day]').length, 6);
});

const isLocked = (input) => input.closest('td').classList.contains('is-locked');

test('slider day is ticked and highlighted in every row', async (t) => {
  const d = await loadDashboard();
  t.after(d.close);
  for (const type of d.rowTypes()) {
    assert.equal(d.cell(type, 3).checked, true, `${type} day 3 ticked`);
    assert.ok(isLocked(d.cell(type, 3)), `${type} day 3 highlighted`);
  }
  assert.equal(d.cell('lab', 3).disabled, false, 'slider-day cell can be clicked');
  assert.equal(d.cell('homework', 3).disabled, true, 'but not in a row whose type is off');
});

// --- unticking the main (slider) reminder per type ---------------------------

test('unticking a highlighted cell turns off only that row', async (t) => {
  const d = await loadDashboard();
  t.after(d.close);
  d.cell('project', 3).click();
  assert.equal(d.cell('project', 3).checked, false);
  assert.equal(d.cell('lab', 3).checked, true, 'other rows keep their main reminder');
  d.$('#main-cta-btn').click();
  await waitFor(() => d.saves.length === 1, 'save request');
  assert.deepEqual(d.saves[0].main_reminder_off, ['project']);
  assert.equal(d.saves[0].days_before, 3, 'slider value unchanged');
  assert.ok(!d.saves[0].extra_reminder_days.project.includes(3), 'not stored as an extra');
});

test('ticking it again turns the main reminder back on', async (t) => {
  const d = await loadDashboard();
  t.after(d.close);
  d.cell('project', 3).click();
  d.cell('project', 3).click();
  assert.equal(d.cell('project', 3).checked, true);
  d.$('#main-cta-btn').click();
  await waitFor(() => d.saves.length === 1, 'save request');
  assert.deepEqual(d.saves[0].main_reminder_off, []);
});

test('saved main_reminder_off loads unticked, and follows the slider', async (t) => {
  const d = await loadDashboard({ data: studentData({ main_reminder_off: ['lab'] }) });
  t.after(d.close);
  assert.equal(d.cell('lab', 3).checked, false);
  assert.equal(d.cell('project', 3).checked, true);
  d.setSlider(5);
  assert.equal(d.cell('lab', 5).checked, false, 'still off in the new highlighted column');
  assert.equal(d.cell('lab', 3).checked, false, 'old column is a plain unticked extra');
  assert.equal(d.cell('project', 5).checked, true);
});

test('saved extras load ticked and editable', async (t) => {
  const d = await loadDashboard();
  t.after(d.close);
  assert.equal(d.cell('project', 1).checked, true);
  assert.equal(d.cell('project', 1).disabled, false);
  assert.equal(d.cell('lab', 1).checked, false);
});

test('type switched off under "Send reminders for" has a greyed, disabled row', async (t) => {
  const d = await loadDashboard();
  t.after(d.close);
  assert.ok(d.row('homework').classList.contains('is-off'));
  assert.equal(d.cell('homework', 1).disabled, true);
  assert.ok(!d.row('other').classList.contains('is-off'), 'Other is never switched off');
});

test('turning a type on/off under "Send reminders for" updates its row', async (t) => {
  const d = await loadDashboard();
  t.after(d.close);
  d.$('#cat-homework').click();
  assert.ok(!d.row('homework').classList.contains('is-off'));
  assert.equal(d.cell('homework', 1).disabled, false);
  d.$('#cat-lab').click();
  assert.ok(d.row('lab').classList.contains('is-off'));
  assert.equal(d.cell('lab', 1).disabled, true);
});

test('student not on a roster only sees the Other / bCourses row', async (t) => {
  const d = await loadDashboard({ data: studentData({
    on_roster: false, course: null, course_code: null, extra_reminder_days: { other: [2] },
  }) });
  t.after(d.close);
  assert.deepEqual(d.rowTypes(), ['other']);
  assert.equal(d.cell('other', 2).checked, true);
});

// --- slider interaction -----------------------------------------------------

test('moving the slider moves the locked column; ticked extras survive', async (t) => {
  const d = await loadDashboard();
  t.after(d.close);
  d.setSlider(1);
  assert.ok(isLocked(d.cell('project', 1)), 'project day 1 now the highlighted main reminder');
  assert.equal(d.cell('lab', 3).checked, false, 'old slider day no longer ticked');
  assert.equal(d.cell('lab', 3).disabled, false);
  d.setSlider(3);
  assert.equal(d.cell('project', 1).checked, true, 'extra still ticked after slider moves away');
  assert.ok(!isLocked(d.cell('project', 1)));
});

test('typing in the number box also moves the locked column', async (t) => {
  const d = await loadDashboard();
  t.after(d.close);
  const num = d.$('#days');
  num.value = '5';
  num.dispatchEvent(new d.window.Event('input', { bubbles: true }));
  assert.ok(isLocked(d.cell('lab', 5)));
  assert.ok(!isLocked(d.cell('lab', 3)));
});

// --- saving -----------------------------------------------------------------

test('Save Settings sends ticked extras, without the locked slider day', async (t) => {
  const d = await loadDashboard();
  t.after(d.close);
  d.cell('quiz', 0).click();
  d.cell('lab', 5).click();
  d.$('#main-cta-btn').click();
  await waitFor(() => d.saves.length === 1, 'save request');
  const sent = d.saves[0];
  assert.equal(sent.days_before, 3);
  assert.deepEqual(sent.extra_reminder_days.quiz, [0]);
  assert.deepEqual(sent.extra_reminder_days.lab, [5]);
  assert.deepEqual(sent.extra_reminder_days.project, [1]);
  for (const days of Object.values(sent.extra_reminder_days)) {
    assert.ok(!days.includes(3), 'slider day is never stored as an extra');
  }
});

test('unticking a saved extra sends it as cleared', async (t) => {
  const d = await loadDashboard();
  t.after(d.close);
  d.cell('project', 1).click();
  d.$('#main-cta-btn').click();
  await waitFor(() => d.saves.length === 1, 'save request');
  assert.deepEqual(d.saves[0].extra_reminder_days.project, []);
});

test('in-grid Save sends exactly what Save Settings sends', async (t) => {
  const d = await loadDashboard();
  t.after(d.close);
  d.cell('lab', 2).click();
  d.$('#extra-save-btn').click();
  await waitFor(() => d.saves.length === 1, 'in-grid save');
  await d.flush();
  d.$('#main-cta-btn').click();
  await waitFor(() => d.saves.length === 2, 'main save');
  assert.deepEqual(d.saves[0], d.saves[1]);
  assert.deepEqual(d.saves[0].extra_reminder_days.lab, [2]);
});

test('in-grid Save lives inside Advanced options, so it folds away with it', async (t) => {
  const d = await loadDashboard();
  t.after(d.close);
  assert.equal(d.$('#extra-save-btn').closest('details'), d.$('#extra-reminders'));
  assert.equal(d.$('#extra-reminders').open, false, 'Advanced options starts folded');
  assert.ok(d.$('#main-cta-btn'), 'main Save Settings button still exists');
});

test('while saving, both buttons are disabled and a second click does not double-save', async (t) => {
  const d = await loadDashboard({ holdSaves: true });
  t.after(d.close);
  const main = d.$('#main-cta-btn');
  const inGrid = d.$('#extra-save-btn');
  inGrid.click();
  await waitFor(() => d.saves.length === 1, 'save request');
  assert.equal(inGrid.disabled, true);
  assert.equal(main.disabled, true);
  assert.equal(inGrid.textContent, 'Saving...');
  main.click();
  await d.flush();
  assert.equal(d.saves.length, 1, 'no second save while the first is in flight');
  d.releaseSaves();
  await waitFor(() => !inGrid.disabled, 'buttons to re-enable');
  assert.equal(main.disabled, false);
  assert.equal(inGrid.textContent, 'Save');
  assert.equal(main.textContent, 'Save Settings');
});

test('successful save shows the success popup', async (t) => {
  const d = await loadDashboard();
  t.after(d.close);
  d.$('#extra-save-btn').click();
  await waitFor(() => d.$('#success-modal').style.display === 'flex', 'success popup');
});

// --- safety: never wipe extras by accident ----------------------------------

test('if settings fail to load, saving does not send (and so cannot wipe) extras', async (t) => {
  const d = await loadDashboard({ getStatus: 500 });
  t.after(d.close);
  // Failed load leaves the blank form, so the student has to pick a channel.
  if (!d.$('#ch-email').checked) d.$('#ch-email').click();
  d.$('#main-cta-btn').click();
  await waitFor(() => d.saves.length === 1, 'save request');
  assert.equal('extra_reminder_days' in d.saves[0], false);
});

test('...but if the student ticks the grid after a failed load, their ticks are sent', async (t) => {
  const d = await loadDashboard({ getStatus: 500 });
  t.after(d.close);
  if (!d.$('#ch-email').checked) d.$('#ch-email').click();
  d.cell('other', 2).click();
  d.$('#main-cta-btn').click();
  await waitFor(() => d.saves.length === 1, 'save request');
  assert.deepEqual(d.saves[0].extra_reminder_days, { other: [2] });
});

// --- regressions: old save rules still apply to both buttons -----------------

for (const btn of ['#main-cta-btn', '#extra-save-btn']) {
  test(`${btn}: no channel selected → warning, nothing saved`, async (t) => {
    const d = await loadDashboard();
    t.after(d.close);
    d.$('#ch-email').click(); // untick the only channel
    d.$(btn).click();
    await d.flush();
    assert.equal(d.saves.length, 0);
    assert.ok(d.messageShown(), 'a warning popup is shown');
  });

  test(`${btn}: SMS with a bad phone number → warning, nothing saved`, async (t) => {
    const d = await loadDashboard();
    t.after(d.close);
    d.$('#ch-sms').click();
    d.$('#sms-field').value = '123';
    d.$(btn).click();
    await d.flush();
    assert.equal(d.saves.length, 0);
    assert.ok(d.messageShown());
  });
}

// --- students in several courses: course buttons + "same settings" box -------

const CS61C = {
  course_code: 'CS61C',
  display_name: 'CS 61C',
  categories: [
    { id: 'lab', label: 'Labs' }, { id: 'homework', label: 'Homework' },
    { id: 'project', label: 'Projects' },
  ],
  features: { release_reminder: { enabled: true, ui_label: 'Notify me when a new assignment is released' } },
};

/** A student in CS 61A and CS 61C, as GET /api/reminders/get returns them. */
function multiData(overrides = {}) {
  return studentData({
    course_codes: ['CS61A', 'CS61C'],
    courses: [CS61A, CS61C],
    sync_all_courses: true,
    course_settings: {},
    ...overrides,
  });
}

const tabLabels = (d) => [...d.doc.querySelectorAll('#settings-course-tabs .course-tab')]
  .map((b) => b.textContent.trim());
const activeTab = (d) => d.$('#settings-course-tabs .course-tab.active')?.textContent.trim();
const clickTab = (d, label) => [...d.doc.querySelectorAll('#settings-course-tabs .course-tab')]
  .find((b) => b.textContent.trim() === label).click();
const visible = (el) => !!el && el.style.display !== 'none';
const untickSync = (d) => d.$('#sync-all-courses').click();
async function saveAndGet(d) {
  const before = d.saves.length;
  d.$('#main-cta-btn').click();
  await waitFor(() => d.saves.length === before + 1, 'save request');
  return d.saves[d.saves.length - 1];
}

test('one course: no course buttons or "same settings" box, payload as before', async (t) => {
  const d = await loadDashboard();
  t.after(d.close);
  assert.equal(visible(d.$('#settings-courses')), false);
  const sent = await saveAndGet(d);
  assert.equal('sync_all_courses' in sent, false);
  assert.equal('course_settings' in sent, false);
});

test('several courses: box shown and ticked, one panel with every course\'s types', async (t) => {
  const d = await loadDashboard({ data: multiData() });
  t.after(d.close);
  assert.equal(visible(d.$('#settings-courses')), true);
  assert.equal(d.$('#sync-all-courses').checked, true);
  assert.equal(visible(d.$('#settings-course-tabs')), false, 'no course buttons while synced');
  assert.match(d.$('#settings-scope-note').textContent, /CS 61A and CS 61C/);
  assert.deepEqual(d.rowTypes(), ['lab', 'homework', 'quiz', 'project', 'other']);
  assert.equal(d.$('#course-categories-title').textContent, 'Assignment Types (all courses)');
  // 61C's release option shows, naming 61C since 61A doesn't have it.
  assert.match(d.$('#course-feature-list').textContent, /released \(CS 61C\)/);
});

test('synced save sends the shared settings and sync_all_courses true, nothing per course', async (t) => {
  const d = await loadDashboard({ data: multiData() });
  t.after(d.close);
  d.cell('quiz', 0).click();
  const sent = await saveAndGet(d);
  assert.equal(sent.sync_all_courses, true);
  assert.equal('course_settings' in sent, false);
  assert.deepEqual(sent.extra_reminder_days.quiz, [0]);
  assert.deepEqual(Object.keys(sent.category_prefs), ['lab', 'homework', 'quiz', 'project']);
});

test('unticking the box shows a button per course (plus bCourses when connected)', async (t) => {
  const d = await loadDashboard({ data: multiData({ canvas_connected: true }) });
  t.after(d.close);
  untickSync(d);
  assert.equal(visible(d.$('#settings-course-tabs')), true);
  assert.deepEqual(tabLabels(d), ['CS 61A', 'CS 61C', 'bCourses']);
  assert.equal(activeTab(d), 'CS 61A');
  assert.match(d.$('#settings-scope-note').textContent, /CS 61A only/);
  assert.deepEqual(d.rowTypes(), ['lab', 'homework', 'quiz', 'project'], '61A\'s own types only');
});

test('each course button shows that course\'s types; bCourses shows only its row', async (t) => {
  const d = await loadDashboard({ data: multiData({ canvas_connected: true }) });
  t.after(d.close);
  untickSync(d);
  clickTab(d, 'CS 61C');
  assert.equal(activeTab(d), 'CS 61C');
  assert.deepEqual(d.rowTypes(), ['lab', 'homework', 'project']);
  assert.equal(d.$('#course-categories-title').textContent, 'CS 61C Assignment Types');
  clickTab(d, 'bCourses');
  assert.deepEqual(d.rowTypes(), ['other']);
  assert.equal(visible(d.$('#course-categories-section')), false);
});

test('per-course panels start from the shared settings', async (t) => {
  const d = await loadDashboard({ data: multiData() });
  t.after(d.close);
  untickSync(d);
  assert.equal(d.$('#days').value, '3');
  assert.equal(d.$('#cat-homework').checked, false, 'shared homework-off carries over');
  assert.equal(d.cell('project', 1).checked, true, 'shared project extra carries over');
  clickTab(d, 'CS 61C');
  assert.equal(d.$('#cat-homework').checked, false);
  assert.equal(d.cell('project', 1).checked, true);
});

test('changes stay with their course, and switching back shows them again', async (t) => {
  const d = await loadDashboard({ data: multiData() });
  t.after(d.close);
  untickSync(d);
  d.setSlider(1);                 // 61A: 1 day
  d.$('#cat-homework').click();   // 61A: homework on
  clickTab(d, 'CS 61C');
  assert.equal(d.$('#days').value, '3', '61C keeps the shared 3 days');
  assert.equal(d.$('#cat-homework').checked, false, '61C homework still off');
  d.cell('lab', 5).click();       // 61C: extra 5-day lab reminder
  clickTab(d, 'CS 61A');
  assert.equal(d.$('#days').value, '1');
  assert.equal(d.$('#cat-homework').checked, true);
  assert.equal(d.cell('lab', 5).checked, false, '61C\'s extra is not on 61A');
});

test('per-course save sends each course\'s settings and leaves the shared ones alone', async (t) => {
  const d = await loadDashboard({ data: multiData({ canvas_connected: true }) });
  t.after(d.close);
  untickSync(d);
  d.setSlider(1);
  d.cell('project', 3).click();   // 61A: extra 3-day project reminder
  clickTab(d, 'CS 61C');
  d.cell('project', 3).click();   // 61C: main (3-day) project reminder off
  clickTab(d, 'bCourses');
  d.setSlider(0);
  const sent = await saveAndGet(d);
  assert.equal(sent.sync_all_courses, false);
  assert.equal(sent.days_before, 3, 'shared slider unchanged');
  assert.deepEqual(sent.main_reminder_off, [], 'shared settings unchanged');
  assert.deepEqual(Object.keys(sent.course_settings), ['CS61A', 'CS61C', 'BCOURSES']);
  const a = sent.course_settings.CS61A;
  const c = sent.course_settings.CS61C;
  const b = sent.course_settings.BCOURSES;
  assert.equal(a.days_before, 1);
  assert.deepEqual(a.extra_reminder_days.project, [3, 1]);
  assert.deepEqual(a.main_reminder_off, []);
  assert.equal(c.days_before, 3);
  assert.deepEqual(c.main_reminder_off, ['project']);
  assert.equal(b.days_before, 0);
  assert.deepEqual(Object.keys(b.extra_reminder_days), ['other']);
});

test('saved per-course settings load with the box unticked', async (t) => {
  const d = await loadDashboard({ data: multiData({
    sync_all_courses: false,
    course_settings: {
      CS61A: { days_before_deadline: 2, category_prefs: { lab: false, homework: true, quiz: true, project: true },
        extra_reminder_days: { lab: [], homework: [], quiz: [4], project: [] }, main_reminder_off: [] },
      CS61C: { days_before_deadline: 5, category_prefs: { lab: true, homework: true, project: true },
        extra_reminder_days: { lab: [], homework: [], project: [] }, main_reminder_off: ['lab'],
        release_reminder: false },
    },
  }) });
  t.after(d.close);
  assert.equal(d.$('#sync-all-courses').checked, false);
  assert.equal(activeTab(d), 'CS 61A');
  assert.equal(d.$('#days').value, '2');
  assert.equal(d.$('#cat-lab').checked, false);
  assert.equal(d.cell('quiz', 4).checked, true);
  clickTab(d, 'CS 61C');
  assert.equal(d.$('#days').value, '5');
  assert.equal(d.cell('lab', 5).checked, false, 'main lab reminder off for 61C');
  assert.equal(d.$('#release-reminder').checked, false);
});

test('ticking the box again goes back to the shared settings', async (t) => {
  const d = await loadDashboard({ data: multiData() });
  t.after(d.close);
  untickSync(d);
  d.setSlider(0);
  d.$('#sync-all-courses').click();
  assert.equal(visible(d.$('#settings-course-tabs')), false);
  assert.equal(d.$('#days').value, '3', 'shared slider shown again');
  assert.deepEqual(d.rowTypes(), ['lab', 'homework', 'quiz', 'project', 'other']);
  const sent = await saveAndGet(d);
  assert.equal(sent.sync_all_courses, true);
  assert.equal(sent.days_before, 3);
  // Per-course settings are still sent (and kept), so unticking again restores them.
  assert.equal(sent.course_settings.CS61A.days_before, 0);
});

test('course names are escaped in the buttons', async (t) => {
  const evil = { ...CS61C, course_code: 'CS61C', display_name: '<img src=x onerror=alert(1)>' };
  const d = await loadDashboard({ data: multiData({ courses: [CS61A, evil] }) });
  t.after(d.close);
  untickSync(d);
  assert.equal(d.doc.querySelector('#settings-course-tabs img'), null);
  assert.ok(tabLabels(d).includes('<img src=x onerror=alert(1)>'));
});

// --- instructor-created courses with an "other" type -------------------------

const CS70 = {
  course_code: 'CS70-FA26',
  display_name: 'CS 70',
  categories: [{ id: 'homework', label: 'Homework' }, { id: 'other', label: 'Other' }],
  features: {},
};

test('a course with its own "other" type gets one Other / bCourses row, never greyed', async (t) => {
  const d = await loadDashboard({ data: studentData({
    course_code: 'CS70-FA26', course: CS70, courses: [CS70], course_codes: ['CS70-FA26'],
    category_prefs: { homework: true, other: false },
  }) });
  t.after(d.close);
  assert.deepEqual(d.rowTypes(), ['homework', 'other']);
  assert.equal(d.$('#cat-other').checked, false);
  assert.equal(d.row('other').classList.contains('is-off'), false, 'bCourses reminders can still be set');
});

test('separate settings keep an instructor course\'s "other" reminders on', async (t) => {
  const d = await loadDashboard({ data: multiData({
    courses: [CS61A, CS70], course_codes: ['CS61A', 'CS70-FA26'],
    category_prefs: { lab: true, homework: true, quiz: true, project: true, other: true },
  }) });
  t.after(d.close);
  assert.deepEqual(d.rowTypes(), ['lab', 'homework', 'quiz', 'project', 'other']);
  untickSync(d); // shows CS 61A; CS 70's panel is never opened
  const sent = await saveAndGet(d);
  assert.deepEqual(sent.course_settings['CS70-FA26'].category_prefs, { homework: true, other: true });
});

test('an instructor\'s course says Review only while something is waiting for review', async (t) => {
  const course = (id, extra) => ({ course_id: id, course_name: id, status: 'finalized', pending_assignments: [], new_assignments: [], ...extra });
  const d = await loadDashboard({ instructorCourses: [
    course('Published'),
    course('Nothing Found', { status: 'pending_review' }),
    course('Imported', { status: 'pending_review', pending_assignments: [{}] }),
    course('Synced', { new_assignments: [{}] }),
  ] });
  t.after(d.close);
  const links = () => [...d.doc.querySelectorAll('#instructor-course-links a')].map((a) => a.textContent);
  await waitFor(() => links().length, 'the courses');
  assert.deepEqual(links(), ['Published', 'Nothing Found', 'ImportedReview', 'SyncedReview']);
});
