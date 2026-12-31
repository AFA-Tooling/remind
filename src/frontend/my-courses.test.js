import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

// Runs the real public/my-courses.html in jsdom as a signed-in instructor with fake
// /api responses: assignment types, due times and the course's reminder switches.

const read = name => readFileSync(fileURLToPath(new URL(`../../public/${name}`, import.meta.url)), 'utf8');
const PAGE_HTML = read('my-courses.html')
  .replace('<link rel="stylesheet" href="style.css">', () => `<style>${read('style.css')}</style>`)
  .replace('<!-- HEADER -->', read('_header.html'))
  .replace('<!-- FOOTER -->', read('_footer.html'));
const COURSE_PROGRESS_JS = read('course-progress.js');
const DUE_DATES_JS = read('due-dates.js');
const PEOPLE_LIST_JS = read('people-list.js');
const COURSE_PEOPLE_JS = read('course-people.js');
const COURSE_ANNOUNCEMENT_JS = read('course-announcement.js');

const TYPES = [{ id: 'homework', name: 'Homework' }, { id: 'project', name: 'Project' }, { id: 'other', name: 'Other' }];
const item = (id, name, due, category, extra = {}) => ({
  assignment_id: id, course_id: 'c1', assignment_name: name, due, category,
  source: 'gradescope', html_url: '', resources: [], review_reasons: [], ...extra,
});
const course = (overrides = {}) => ({
  course_id: 'c1', course_name: 'CS 12', course_code: 'CS12-FA26', term: 'Fall 2026', status: 'finalized', archived: false,
  assignments: [
    item('1', 'Project 1', '2026-10-21T00:00:00Z', 'project'), // 5:00 PM on the 20th in Berkeley
    item('2', 'Homework 1', '2026-09-08', 'homework'),
  ],
  pending_assignments: [], new_assignments: [], ...overrides,
});

async function waitFor(condition, what) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > 3000) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function loadPage(t, courseData = course(), { failSaves = false, saving = null, people = null, canCreate = true, roster } = {}) {
  const sent = [];
  const reply = (status, body) => ({
    ok: status < 300, status, headers: { get: () => 'application/json' },
    json: async () => body, text: async () => JSON.stringify(body),
  });
  // The page's own log lines stay off stdout, where Node 20's test runner can mistake them for results.
  const virtualConsole = new VirtualConsole();
  for (const kind of ['error', 'warn', 'jsdomError']) virtualConsole.on(kind, (...args) => console.error(...args));
  const { window } = new JSDOM(PAGE_HTML, {
    url: 'http://localhost/my-courses?course_id=c1',
    virtualConsole,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(w) {
      w.FIREBASE_API_KEY = 'test';
      w.FIREBASE_AUTH_DOMAIN = 'test';
      w.HTMLElement.prototype.scrollIntoView = () => {};
      w.eval(COURSE_PROGRESS_JS);
      w.eval(DUE_DATES_JS);
      w.eval(PEOPLE_LIST_JS);
      w.eval(COURSE_PEOPLE_JS);
      w.eval(COURSE_ANNOUNCEMENT_JS);
      const user = { email: 'prof@berkeley.edu', getIdToken: async () => 'token' };
      w.auth = {
        user, _auth: {}, canBeInstructor: true,
        getToken: async () => 'token',
        getAccountRole: async () => 'instructor',
        onAuthStateChange(cb) { cb(null, null, true); setTimeout(() => cb(user, { user }, false), 0); return () => {}; },
        signOut: async () => {},
      };
      w.fetch = async (url, options = {}) => {
        if (people && new URL(url, 'http://localhost').pathname === '/api/instructor/people') return reply(200, people(options));
        if (new URL(url, 'http://localhost').pathname !== '/api/instructor/courses') return reply(200, { success: true, data: [] });
        if (!options.method || options.method === 'GET') {
          return reply(200, { success: true, courses: [structuredClone(courseData)], can_create_courses: canCreate, assignment_types: TYPES });
        }
        sent.push(JSON.parse(options.body));
        await saving;
        return failSaves ? reply(500, { error: 'boom' }) : reply(200, { success: true, course: courseData, roster });
      };
    },
  });
  t.after(() => window.close());
  const $ = selector => window.document.querySelector(selector);
  await waitFor(() => $('#instructor-course-detail .instructor-course-sync-status'), 'the course to load');
  const pick = (menu, value) => {
    menu.value = value;
    menu.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  return { window, $, sent, pick, menu: id => $(`[data-assignment-type="${id}"]`) };
}

const duesOn = page => [...page.window.document.querySelectorAll('.instructor-assignment-due')]
  .map(el => el.textContent.replace(/\s/g, ' '));
// A course whose items are still being reviewed; those rows have the type menu.
const inReview = () => course({ status: 'pending_review', pending_assignments: course().assignments, assignments: [] });

test('published assignments show the name and the due time in Berkeley, not the type or versions', async t => {
  const page = await loadPage(t, course({
    assignments: course().assignments.map(a => ({ ...a, merged_versions: [{ assignment_name: 'HW', due: a.due }, { assignment_name: 'HW', due: a.due }] })),
  }));
  assert.deepEqual(duesOn(page), ['Sep 8, 2026 · 11:59 PM', 'Oct 20, 2026 · 5:00 PM']);
  assert.equal(page.$('[data-assignment-type]'), null);
  assert.doesNotMatch(page.$('#instructor-course-detail').textContent, /Version/);
});

test('due dates are shown and typed in the course’s time zone', async t => {
  const page = await loadPage(t, course({ timezone: 'America/New_York' }));
  assert.deepEqual(duesOn(page), ['Sep 8, 2026 · 11:59 PM EDT', 'Oct 20, 2026 · 8:00 PM EDT']);
  page.$('[data-edit-assignment="1"]').click();
  assert.equal(page.$('#instructor-assignment-modal-zone').value, 'America/New_York');
  assert.equal(page.$('#instructor-assignment-modal-time').value, '20:00');
  page.$('#instructor-assignment-modal-time').value = '21:30';
  page.$('#instructor-assignment-modal-save').click();
  await waitFor(() => page.sent.length === 1, 'the edit to save');
  assert.equal(page.sent[0].due, '2026-10-20T21:30');
  assert.equal(page.sent[0].timezone, '', 'the course’s own zone is not saved on the assignment');
});

test('a release date can be fixed, and is left alone when it was not changed', async t => {
  const released = course();
  released.assignments[0].release = '2026-10-01T16:00:00Z';
  const page = await loadPage(t, released);
  page.$('[data-edit-assignment="1"]').click();
  assert.equal(page.$('#instructor-assignment-modal-release').value, '2026-10-01');
  page.$('#instructor-assignment-modal-save').click();
  await waitFor(() => page.sent.length === 1, 'the edit to save');
  assert.equal('release' in page.sent[0], false);
  await waitFor(() => !page.$('#instructor-assignment-modal').classList.contains('active'), 'the window to close');
  page.$('[data-edit-assignment="1"]').click();
  page.$('#instructor-assignment-modal-release').value = '2026-10-03';
  page.$('#instructor-assignment-modal-save').click();
  await waitFor(() => page.sent.length === 2, 'the second edit to save');
  assert.equal(page.sent[1].release, '2026-10-03');
});

test('changing a type saves only the type', async t => {
  const page = await loadPage(t, inReview());
  page.pick(page.menu('1'), 'homework');
  await waitFor(() => page.sent.length === 1, 'the type to save');
  assert.deepEqual(page.sent[0], {
    action: 'update_assignment_type', course_id: 'c1', assignment_id: '1', category: 'homework', in_review: true,
  });
});

test('a type that could not be saved goes back to what it was', async t => {
  const page = await loadPage(t, inReview(), { failSaves: true });
  page.pick(page.menu('1'), 'homework');
  await waitFor(() => page.sent.length === 1 && !page.menu('1').disabled, 'the save to fail');
  assert.equal(page.menu('1').value, 'project');
});

test('items in review have a type menu too, flagged date conflicts stay visible', async t => {
  const page = await loadPage(t, course({
    status: 'pending_review', assignments: [],
    pending_assignments: [item('9', 'Homework 9', '2026-10-08', 'homework', {
      review_reasons: ['Versions are due on different days. Gradescope’s due date is used. Use Edit to change it.'],
    })],
  }));
  assert.equal(page.$('.instructor-assignment-review-reason').textContent, 'Due Dates Differ · Using Gradescope’s');
  assert.match(page.$('.instructor-assignment-review-reason').dataset.hint, /different days/);
  assert.equal(page.$('[data-review-assignment="9"]').checked, true, 'it has a due date');
  page.pick(page.menu('9'), 'other');
  await waitFor(() => page.sent.length === 1, 'the type to save');
  assert.equal(page.sent[0].in_review, true);
});

// "Homework 6" can stand for the homework and its quiz: separate deadlines, all wanted.
test('every version with a due date can be added, not only one', async t => {
  const page = await loadPage(t, course({
    status: 'pending_review', assignments: [],
    pending_assignments: [item('6', 'Homework 6', null, 'homework', {
      review_reasons: ['Versions are due on different days. Use Edit to choose the due date.'],
      merged_versions: [
        { assignment_name: 'Homework 6 Gradescope Raft Quiz', due: '2026-11-30', source: 'website' },
        { assignment_name: 'Homework 6', due: '2026-12-11', source: 'website' },
        { assignment_name: 'Homework 6 Bonus', due: '2026-12-12', source: 'website' },
      ],
    })],
  }));
  assert.equal(page.$('.instructor-assignment-review-reason').textContent, 'Due Dates Differ');
  assert.match(page.$('.instructor-assignment-review-reason').dataset.hint, /Check every version to add/);
  page.$('[data-toggle-merged="6"]').click();
  for (const index of [0, 1, 2]) page.$(`[data-review-assignment="6#v${index}"]`).click();
  page.$('[data-finalize-course]').click();
  await waitFor(() => page.sent.length === 1, 'the course to publish');
  assert.deepEqual(page.sent[0].approved_assignment_ids, ['6#v0', '6#v1', '6#v2']);
});

test('a row in review shows one short note, with every explanation on hover', async t => {
  const page = await loadPage(t, course({
    status: 'pending_review', assignments: [],
    pending_assignments: [
      item('7', 'Homework 7', '2026-10-30', 'homework', { review_reasons: [
        'Versions are due on different days. Gradescope’s due date is used. Use Edit to change it.',
        'Same name as “HW 7”, already in this course',
      ] }),
      item('8', 'Homework 8', null, 'homework'),
    ],
  }));
  const notes = [...page.window.document.querySelectorAll('.instructor-assignment-review-reason')];
  assert.deepEqual(notes.map(note => note.textContent), ['Due Dates Differ · Using Gradescope’s · Already in Course'], 'no second “No Due Date” note');
  assert.match(notes[0].dataset.hint, /different days[^]*“HW 7”/);
  assert.match(notes[0].getAttribute('aria-label'), /different days/, 'read aloud too');
  assert.equal(page.$('[data-review-assignment="7"]').checked, false, 'it would be in the course twice');
  const undated = page.$('.instructor-assignment-due.hint');
  assert.equal(undated.textContent, 'No Due Date');
  assert.match(undated.dataset.hint, /Use Edit to add one/);
});

test('deleting a course shows a spinner until it is done, then the confirmation', async t => {
  let finish;
  const page = await loadPage(t, course(), { saving: new Promise(resolve => { finish = resolve; }) });
  const [modal, submit, cancel] = ['modal', 'submit', 'cancel'].map(name => page.$(`#instructor-course-confirm-${name}`));
  page.$('[data-delete-course]').click();
  submit.click();
  await waitFor(() => page.sent.length === 1, 'the delete to be sent');
  assert.ok(modal.classList.contains('active') && submit.classList.contains('is-busy') && submit.disabled);
  assert.equal(submit.textContent, 'Deleting…');
  // It can't be dismissed or sent twice, and the course isn't gone before it is deleted.
  cancel.click(); submit.click();
  page.window.document.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.ok(modal.classList.contains('active'));
  assert.equal(page.sent.length, 1);
  assert.ok(page.$('#instructor-course-detail .instructor-assignment-row'));
  assert.notEqual(page.$('#message-modal').style.display, 'flex');

  finish();
  await waitFor(() => page.$('#message-modal').style.display === 'flex', 'the confirmation');
  assert.equal(page.$('#msg-title').textContent, 'Course Deleted');
  assert.ok(!modal.classList.contains('active') && !submit.disabled && !submit.classList.contains('is-busy'));
  assert.equal(page.$('#instructor-course-detail .instructor-assignment-row'), null);
});

test('a course that could not be deleted stays', async t => {
  const page = await loadPage(t, course(), { failSaves: true });
  page.$('[data-delete-course]').click();
  page.$('#instructor-course-confirm-submit').click();
  await waitFor(() => page.$('#message-modal').style.display === 'flex', 'the message');
  assert.equal(page.$('#msg-title').textContent, 'Course Not Deleted');
  assert.ok(page.$('#instructor-course-detail .instructor-assignment-row'));
});

test('a missing release date says what it means for students', async t => {
  const dated = (id, name, category, extra) => item(id, name, '2026-10-08', category, extra);
  const assignments = [dated('1', 'Homework 1', 'homework', { release: '2026-10-01' }), dated('2', 'Homework 2', 'homework'), dated('3', 'Quiz 1', 'quiz')];
  const page = await loadPage(t, course({ release_reminder: true, assignments }));
  const notesOn = shown => Object.fromEntries([...shown.window.document.querySelectorAll('#instructor-course-detail .instructor-assignment-row')]
    .map(row => [row.querySelector('.instructor-assignment-resource-trigger').textContent, row.querySelector('.instructor-assignment-release')])
    .map(([name, note]) => [name, [note.textContent, note.dataset.hint]]));
  const notes = notesOn(page);
  assert.deepEqual(notes['Homework 1'], ['Release Date: Oct 1, 2026', undefined]);
  assert.equal(notes['Homework 2'][0], 'No Release Date');
  assert.match(notes['Homework 2'][1], /won’t be told when this assignment comes out.*due date reminders are still sent.*Edit/);
  assert.deepEqual(notes['Quiz 1'], ['No Release Date', 'Exams and quizzes usually don’t have one. Use Edit to add a release date.']);

  const note = page.$('#instructor-assignment-modal-no-release');
  page.$('[data-edit-assignment="1"]').click();
  assert.equal(note.hidden, true);
  const input = page.$('#instructor-assignment-modal-release');
  input.value = '';
  input.dispatchEvent(new page.window.Event('input', { bubbles: true }));
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, 'If Blank: No New Assignment Reminder');

  // A course that doesn't announce new assignments says it too, but has nothing to warn about.
  const quiet = await loadPage(t, course({ release_reminder: false, assignments }));
  assert.equal(notesOn(quiet)['Homework 2'][0], 'No Release Date');
  assert.match(notesOn(quiet)['Homework 2'][1], /Reminders are off for this course, so students aren’t affected/);
  quiet.$('[data-edit-assignment="2"]').click();
  assert.equal(quiet.$('#instructor-assignment-modal-no-release').hidden, true);
});

test('only items without a due date are under Missing Due Dates', async t => {
  const list = [
    item('1', 'Homework 1', '2026-09-08', 'homework'),
    item('2', 'Homework 2', '2026-09-15', 'homework', { review_reasons: ['This due date isn’t certain. Check it on the course website, then use Edit to confirm it.'] }),
    item('3', 'Homework 3', '2026-09-22', 'homework', { review_reasons: ['Versions are due on different days. Gradescope’s due date is used. Use Edit to change it.'] }),
    item('4', 'Homework 4', null, 'homework'),
  ];
  for (const [data, box] of [
    [{ status: 'pending_review', assignments: [], pending_assignments: list }, 'reviewAssignment'],
    [{ new_assignments: list }, 'syncedAssignment'],
  ]) {
    const page = await loadPage(t, course(data));
    const sections = {};
    let title;
    for (const element of page.$('.instructor-new-assignment-review').querySelectorAll('.instructor-review-section-title, input[type="checkbox"]')) {
      if (element.type !== 'checkbox') sections[title = element.textContent] = [];
      else sections[title].push([element.dataset[box], element.checked]);
    }
    assert.deepEqual(sections, {
      'Ready for Review (3)': [['1', true], ['2', true], ['3', true]],
      'Missing Due Dates (1)': [['4', false]],
    });
  }
});

test('editing only the name keeps the due time', async t => {
  const page = await loadPage(t);
  page.$('[data-edit-assignment="1"]').click();
  assert.equal(page.$('#instructor-assignment-modal-due').value, '2026-10-20');
  assert.equal(page.$('#instructor-assignment-modal-time').value, '17:00');
  page.$('#instructor-assignment-modal-name').value = 'Project One';
  page.$('#instructor-assignment-modal-save').click();
  await waitFor(() => page.sent.length === 1, 'the edit to save');
  assert.equal(page.sent[0].assignment_name, 'Project One');
  assert.equal(page.sent[0].due, '2026-10-20T17:00');
});

// style.css hides .channel-field until a page shows it.
test('every field in the edit window is visible, the type menu included', async t => {
  const page = await loadPage(t);
  page.$('[data-edit-assignment="1"]').click();
  for (const field of ['name', 'type', 'release', 'due', 'time']) {
    const input = page.$(`#instructor-assignment-modal-${field}`);
    assert.equal(page.window.getComputedStyle(input).display, 'block', field);
  }
  assert.equal(page.$('#instructor-assignment-modal-type').value, 'project');
});

test('Edit Course shows the reminder switches as saved and sends them', async t => {
  const page = await loadPage(t, course({
    release_reminder: true, release_source: 'gradescope', gradescope_course_id: '4321', course_website_url: 'https://cs.example.edu/',
  }));
  page.$('[data-edit-course="c1"]').click();
  assert.equal(page.$('#course-release-reminder').checked, true);
  assert.equal(page.$('#course-release-source-field').hidden, false);
  assert.equal(page.$('#course-release-source').value, 'gradescope');
  assert.equal(page.$('#course-project-early-reminder').checked, false);
  page.$('#course-project-early-reminder').click();
  page.$('#submit-course-import-btn').click();
  await waitFor(() => page.sent.length === 1, 'the course to save');
  assert.equal(page.sent[0].release_reminder, true);
  assert.equal(page.sent[0].release_source, 'gradescope');
  assert.equal(page.sent[0].project_early_reminder, true);
});

test('one assignment can have its own time zone, and rows show release dates', async t => {
  const mixed = course();
  mixed.assignments[0].release = '2026-10-01';
  mixed.assignments[1].timezone = 'America/New_York';
  const page = await loadPage(t, mixed);
  assert.deepEqual(duesOn(page), ['Sep 8, 2026 · 11:59 PM EDT', 'Oct 20, 2026 · 5:00 PM']);
  const releases = [...page.window.document.querySelectorAll('.instructor-assignment-release')].map(el => el.textContent);
  assert.deepEqual(releases, ['No Release Date', 'Release Date: Oct 1, 2026']);
  page.$('[data-edit-assignment="1"]').click();
  const zone = page.$('#instructor-assignment-modal-zone');
  assert.equal(zone.value, 'America/Los_Angeles');
  assert.notEqual(page.window.getComputedStyle(zone).display, 'none');
  zone.value = 'America/Chicago';
  page.$('#instructor-assignment-modal-save').click();
  await waitFor(() => page.sent.length === 1, 'the edit to save');
  assert.deepEqual([page.sent[0].due, page.sent[0].timezone], ['2026-10-20T17:00', 'America/Chicago']);
});

test('required fields have a red star and optional ones do not', async t => {
  const page = await loadPage(t);
  const starred = [...page.window.document.querySelectorAll('.required-star')]
    .map(star => star.closest('label').getAttribute('for')).sort();
  const required = [...page.window.document.querySelectorAll('input[required], select[required]')].map(input => input.id).sort();
  assert.deepEqual(starred, required);
  assert.doesNotMatch(page.window.document.body.textContent, /\(Optional\)/);
});

test('a new course needs a name, a term and a code', async t => {
  const page = await loadPage(t);
  const [name, term, code] = ['name-input', 'term-input', 'code-input'].map(id => page.$(`#course-${id}`));
  [name, term, code].forEach(input => { input.value = ''; });
  const save = () => { page.$('#submit-course-import-btn').click(); return page.$('#gradescope-import-status').textContent; };
  assert.equal(save(), 'Enter a course name.');
  name.value = 'CS 12';
  assert.equal(save(), 'Enter a term.');
  assert.ok(term.classList.contains('course-field-missing'));
  term.value = 'Fall 2026';
  assert.equal(save(), 'Enter a course code.');
  assert.equal(page.sent.length, 0);

  // The reminder switches are part of creating a course too, both off to start with.
  // Where release dates come from is asked only once new assignment reminders are on.
  code.value = 'CS12-FA26';
  assert.ok(!page.$('#course-release-reminder').checked && !page.$('#course-project-early-reminder').checked);
  const source = page.$('#course-release-source-field');
  assert.equal(source.hidden, true);
  page.$('#course-release-reminder').click();
  assert.equal(source.hidden, false);
  save();
  await waitFor(() => page.sent.length === 1, 'the course to be created');
  assert.deepEqual(
    [page.sent[0].course_code, page.sent[0].term, page.sent[0].release_reminder, page.sent[0].project_early_reminder],
    ['CS12-FA26', 'Fall 2026', true, false],
  );
  assert.equal('release_source' in page.sent[0], false, 'no source was entered, so none is chosen');
});

test('the release date source follows the sources filled in until the instructor picks one', async t => {
  const page = await loadPage(t);
  page.$('#create-course-icon-btn').click();
  const menu = page.$('#course-release-source');
  const type = (id, value) => {
    page.$(id).value = value;
    page.$(id).dispatchEvent(new page.window.Event('input', { bubbles: true }));
  };
  const choices = () => [...menu.options].filter(option => option.value && !option.disabled).map(option => option.value);
  assert.deepEqual([menu.disabled, menu.value, choices()], [true, '', []], 'nothing to pick before a source is added');
  type('#gradescope-course-id', '4321');
  assert.deepEqual([menu.disabled, menu.value, choices()], [false, 'gradescope', ['gradescope']]);
  type('#course-website-url', 'https://cs.example.edu/');
  assert.equal(menu.value, 'website');
  page.pick(menu, 'gradescope');
  type('#course-website-url', 'https://cs.example.edu/fa26/');
  assert.equal(menu.value, 'gradescope');
  assert.match(page.$('#course-release-source-help').textContent, /on Gradescope/);
  assert.equal(page.$('#course-release-missing').textContent, 'No Release Date: No New Assignment Reminder');
  assert.match(page.$('#course-release-missing').dataset.hint, /due date reminders are still sent/);
  type('#gradescope-course-id', ' ');
  assert.deepEqual([menu.value, choices()], ['website', ['website']], 'a removed source can’t stay picked');
});

const suggested = { date: '2026-09-01', text: 'Tue 9/1 | "HW 1" <b>Released</b>' };

test('in review, a suggested release date needs no answer and Edit can change or remove it', async t => {
  const data = inReview();
  data.pending_assignments = data.pending_assignments.map(a => ({ ...a, release_suggestion: suggested }));
  const page = await loadPage(t, data);
  const note = page.$('.instructor-assignment-release');
  assert.equal(note.textContent, 'Suggested Release: Sep 1, 2026');
  assert.match(note.dataset.hint, /Suggested by AI.*<b>Released<\/b>[^]*Used when you add this assignment/);
  assert.equal(page.$('[data-release-suggestion]'), null, 'no Use or Dismiss');

  const save = async release => {
    page.$('[data-edit-assignment="2"]').click();
    const input = page.$('#instructor-assignment-modal-release');
    assert.equal(input.value, '2026-09-01');
    input.value = release;
    page.$('#instructor-assignment-modal-save').click();
    const before = page.sent.length;
    await waitFor(() => page.sent.length > before, 'the edit to save');
    await waitFor(() => !page.$('#instructor-assignment-modal-save').disabled, 'the save to finish');
    return page.sent.at(-1);
  };
  assert.equal((await save('')).release, '', 'cleared');
  assert.equal('release' in await save('2026-09-01'), false, 'left as suggested');
});

test('on a published assignment, a suggested release date waits for Use or Dismiss', async t => {
  const data = course();
  data.assignments = data.assignments.map(a => ({ ...a, release_suggestion: suggested }));
  const page = await loadPage(t, data);
  const button = (id, accept) => page.$(`[data-release-suggestion="${id}"][data-accept="${accept}"]`);
  const dates = id => button(id, true)?.closest('.instructor-assignment-dates');
  const [first, second] = [dates('1').parentElement, dates('2').parentElement];
  button('2', true).click();
  await waitFor(() => /Release Date: Sep 1, 2026/.test(second.textContent), 'the date to be used');
  assert.deepEqual(page.sent[0], {
    action: 'answer_release_suggestion', course_id: 'c1', assignment_id: '2', release: '2026-09-01', accept: true, in_review: false,
  });
  button('1', false).click();
  await waitFor(() => /No Release Date/.test(first.textContent) && !/Suggested/.test(first.textContent), 'the suggestion to go away');
  assert.equal(page.sent[1].accept, false);
});

test('a suggestion that could not be saved stays a suggestion', async t => {
  const data = course();
  data.assignments[0].release_suggestion = { date: '2026-10-01', text: 'x' };
  const page = await loadPage(t, data, { failSaves: true });
  page.$('[data-accept="true"]').click();
  await waitFor(() => page.sent.length === 1 && !page.$('[data-accept="true"]').disabled, 'the save to fail');
  assert.match(page.$('[data-accept="true"]').closest('.instructor-assignment-dates').textContent, /Suggested Release: Oct 1, 2026/);
  assert.equal(page.sent[0].in_review, false);
});

// A note on some dates would make the others look already checked.
test('a due date from the website carries no doubts about it, also not those saved by an earlier sync', async t => {
  for (const reason of [
    'This due date isn’t certain. Check it on the course website, then use Edit to confirm it.',
    'Worked out from the course website: “Monday labs are due the following Thursday.”',
    'The assignment’s own page says “Tuesday, September 8th”, but September 8 is a Monday this year.',
    'The assignment’s own page says “Tuesday, September 8th”. By the site’s general rule it would be due 9/3.',
  ]) {
    const data = inReview();
    data.pending_assignments[1].review_reasons = [reason];
    const page = await loadPage(t, data);
    assert.equal(page.$('[data-review-assignment="2"]').checked, true);
    assert.equal(page.$('.instructor-assignment-review-reason'), null, reason);
  }
});

test('each review section warns in its own words, right under its heading, that the AI can be wrong', async t => {
  const noticesOn = async data => [...(await loadPage(t, course(data))).window.document.querySelectorAll('.instructor-review-notice')]
    .map(notice => [notice.previousElementSibling.matches('h3, h4') && notice.previousElementSibling.textContent.trim().replace(/ \(\d+\)$/, ''), notice.textContent.trim()]);
  const website = item('1', 'Lab 1', '2026-09-08', 'other', { source: 'website' });
  const undated = item('2', 'Lab 2', null, 'other', { source: 'website' });
  const gradescope = item('3', 'Lab 3', '2026-09-09', 'other');
  const both = { ...gradescope, merged_versions: [{ assignment_name: 'Lab 3', source: 'gradescope' }, { assignment_name: 'Lab 3', source: 'website' }] };
  const review = pending_assignments => ({ status: 'pending_review', assignments: [], pending_assignments });
  const ready = before => ['Ready for Review', `AI web scraping isn’t always accurate. Check the details of every assignment before ${before}.`];
  const missing = ['Missing Due Dates', 'AI may have missed these. Check the course website, then use Edit to add them.'];
  const noneMissing = ['Missing Due Dates', 'AI web scraping isn’t always accurate. Check every due date, even when none are missing.'];
  assert.deepEqual(await noticesOn(review([gradescope, website, undated])), [ready('publishing'), missing]);
  assert.deepEqual(await noticesOn({ new_assignments: [website, undated] }), [ready('adding it'), missing]);
  assert.deepEqual(await noticesOn(review([both])), [ready('publishing'), noneMissing]);
  // A section with 0 in it warns too.
  assert.deepEqual(await noticesOn({ new_assignments: [website] }), [ready('adding it'), noneMissing]);
  assert.deepEqual(await noticesOn(review([undated])), [ready('publishing'), missing]);
  assert.deepEqual(await noticesOn(review([gradescope, undated])), [ready('publishing'), missing]);
  const suggested_resources = [{ resource_type: 'Video', resource_name: 'Lecture 1', link: 'https://youtu.be/1' }];
  assert.deepEqual(await noticesOn({ assignments: [{ ...website, suggested_resources }] }), [['New Resources Found', 'AI web scraping isn’t always accurate. Check every link before adding it.']]);
  // Nothing was read by AI here.
  assert.deepEqual(await noticesOn(review([gradescope, item('4', 'Lab 4', null, 'other')])), []);
  assert.deepEqual(await noticesOn({}), []);
});

test('a row links to the page its dates were found on, with the words found there', async t => {
  const at = (page, url, text) => ({ page, url: `https://cs.edu/${url}`, text });
  const row = at('Syllabus', 'syllabus/', 'Quest 1 | Release: FRI 9/25 | Due: SUN 9/27 <b>');
  const lab = { source: 'website', due_source: at('Assignment Page', 'lab2/', 'Thursday, September 3rd'), release_source: at('Home Page', '', 'Mon 8/31 | Lab 2') };
  const page = await loadPage(t, course({ status: 'pending_review', assignments: [], pending_assignments: [
    item('1', 'Quest 1', '2026-09-27', 'other', { source: 'website', due_source: row, release_source: row }),
    item('2', 'Lab 2', '2026-09-03', 'other', { merged_versions: [
      { assignment_name: 'Lab 2: Blocks', due: '2026-09-03', source: 'gradescope' }, { assignment_name: 'Lab 2', due: '2026-09-03', ...lab },
    ] }),
    item('3', 'Lab 3', null, 'other', { source: 'website' }),
  ] }));
  const sources = name => [...[...page.window.document.querySelectorAll('.instructor-assignment-row')]
    .find(element => element.querySelector('.instructor-assignment-resource-trigger').textContent === name)
    .querySelectorAll('.instructor-assignment-source > *')].map(pill => [pill.textContent, pill.getAttribute('href'), pill.dataset.hint]);
  assert.deepEqual(sources('Quest 1'), [['Syllabus', 'https://cs.edu/syllabus/', `Due and Release Date (Syllabus): “${row.text}”`]]);
  assert.deepEqual(sources('Lab 2'), [
    ['Gradescope', null, undefined],
    ['Assignment Page', 'https://cs.edu/lab2/', 'Due Date (Assignment Page): “Thursday, September 3rd”\nRelease Date (Home Page): “Mon 8/31 | Lab 2”'],
  ]);
  assert.deepEqual(sources('Lab 3'), [['Course Website', null, undefined]], 'nothing to link to');
  assert.equal(page.$('.instructor-date-source').target, '_blank');
});

const READING = { resource_type: 'Reading', resource_name: 'Ch 1: Cells', link: 'https://bio.example.edu/ch1' };
const VIDEO = { resource_type: 'Video', resource_name: 'Lecture 1: Cells', link: 'https://youtu.be/cells' };

test('a row says how many resources it has, and opens them', async t => {
  const assignments = [item('1', 'Project 1', '2026-10-21', 'project', { resources: [READING, VIDEO] }), item('2', 'Homework 1', '2026-09-08', 'homework')];
  for (const courseData of [course({ assignments }), course({ status: 'pending_review', pending_assignments: assignments, assignments: [] })]) {
    const page = await loadPage(t, courseData);
    const counts = [...page.window.document.querySelectorAll('.instructor-resource-count')];
    assert.deepEqual(counts.map(count => count.textContent), ['2 Resources']);
    counts[0].click();
    assert.ok(page.$('#instructor-resource-modal').classList.contains('active'));
    assert.deepEqual([...page.window.document.querySelectorAll('#instructor-resource-modal a')].map(a => a.href), [READING.link, VIDEO.link]);
  }
});

const withFound = () => course({ assignments: [
  item('1', 'Project 1', '2026-10-21', 'project', { suggested_resources: [READING, VIDEO] }),
  item('2', 'Homework 1', '2026-09-08', 'homework', { suggested_resources: [READING] }),
  item('3', 'Homework 2', '2026-09-15', 'homework'),
] });
const foundBoxes = page => [...page.window.document.querySelectorAll('[data-found-link]')];

test('resources found for published assignments are checked, and only checked ones are added', async t => {
  const page = await loadPage(t, withFound());
  assert.match(page.$('[aria-label="New resources to review"] h3').textContent, /New Resources Found \(3\)/);
  assert.equal(page.window.document.querySelectorAll('[data-found-assignment]').length, 2);
  assert.ok(foundBoxes(page).every(box => box.checked));

  // The links of an assignment are listed on request.
  const project = page.$('[data-found-assignment="1"]');
  const list = project.querySelector('.instructor-found-resources-list');
  assert.equal(list.hidden, true);
  project.querySelector('[data-toggle-found]').click();
  assert.equal(list.hidden, false);

  project.querySelector(`[data-found-link="${VIDEO.link}"]`).click();
  const all = project.querySelector('[data-found-all]');
  assert.deepEqual([all.checked, all.indeterminate], [false, true]);
  page.$('[data-found-assignment="2"] [data-found-all]').click();
  assert.equal(page.$(`[data-found-assignment="2"] [data-found-link="${READING.link}"]`).checked, false);

  page.$('[data-add-found]').click();
  await waitFor(() => page.sent.length, 'the review to be saved');
  assert.deepEqual(page.sent[0], {
    action: 'review_found_resources', course_id: 'c1',
    approved_resources: [{ assignment_id: '1', links: [READING.link] }, { assignment_id: '2', links: [] }],
  });
  assert.equal(page.$('[data-add-found]'), null);
  assert.deepEqual([...page.window.document.querySelectorAll('.instructor-resource-count')].map(count => count.textContent), ['1 Resource']);
});

test('found resources can all be discarded, and come back if that could not be saved', async t => {
  const page = await loadPage(t, withFound());
  page.$('[data-discard-found]').click();
  await waitFor(() => page.sent.length, 'the review to be saved');
  assert.deepEqual(page.sent[0].approved_resources, []);
  assert.equal(page.$('[data-discard-found]'), null);

  const failing = await loadPage(t, withFound(), { failSaves: true });
  failing.$('[data-discard-found]').click();
  await waitFor(() => failing.sent.length && failing.$('[data-discard-found]'), 'the resources to come back');
  assert.equal(foundBoxes(failing).length, 3);
});

test('a sync that ran out before finding every resource says so', async t => {
  const website = { course_website_url: 'https://bio.example.edu/', course_website_synced_at: '2026-09-01T00:00:00Z' };
  const cut = await loadPage(t, course({ ...website, website_resources_finished: false }));
  assert.match(cut.$('.instructor-course-sync-status').textContent, /Some Resources Not Found Yet/);
  const whole = await loadPage(t, course({ ...website, website_resources_finished: true }));
  assert.doesNotMatch(whole.$('.instructor-course-sync-status').textContent, /Not Found Yet/);
});

test('the create form fills in a code once there is a term, and swaps a taken one for a free one', async t => {
  const page = await loadPage(t);
  const { window } = page;
  const asked = [];
  let created = null;
  const load = window.fetch;
  window.fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : {};
    const reply = data => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => data, text: async () => JSON.stringify(data) });
    if (options.method === 'POST') { created = body; return reply({ success: true, course: course() }); }
    if (body.action !== 'course_code_status') return load(url, options);
    asked.push(body);
    if (!body.course_code) return reply({ success: true, suggested: 'CS61C-FA26' });
    const code = body.course_code.toUpperCase();
    return reply(code === 'CS61C' ? { success: true, course_code: code, available: false, error: 'used', suggested: 'CS61C-FA26' } : { success: true, course_code: code, available: true });
  };
  page.$('#create-course-icon-btn').click();
  const type = (id, value) => { page.$(id).value = value; page.$(id).dispatchEvent(new window.Event('input', { bubbles: true })); };
  const code = page.$('#course-code-input');
  const help = () => page.$('#course-code-help');

  type('#course-name-input', 'cs61c');
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.deepEqual([code.value, asked.length], ['', 0], 'nothing is guessed before there is a term');
  type('#course-term-input', 'f26');
  await waitFor(() => code.value, 'the code');
  assert.equal(code.value, 'CS61C-FA26');

  // Taken while typing: only a hint. Left like that: swapped.
  type('#course-code-input', 'cs61c');
  await waitFor(() => /is free/.test(help().textContent), 'the hint');
  assert.equal(code.value, 'cs61c');
  assert.equal(help().classList.contains('course-code-taken'), false);
  code.dispatchEvent(new window.Event('change', { bubbles: true }));
  await waitFor(() => code.value === 'CS61C-FA26', 'the swap');
  assert.equal(help().textContent, 'CS61C is already used, so this course gets CS61C-FA26.');

  // Create clicked before the check is back: the swapped code is shown first, then used.
  type('#course-code-input', 'cs61c');
  page.$('#submit-course-import-btn').click();
  await waitFor(() => /again to use it/.test(page.$('#gradescope-import-status').textContent), 'the message');
  assert.equal(created, null);
  page.$('#submit-course-import-btn').click();
  await waitFor(() => created, 'the course');
  assert.equal(created.course_code, 'CS61C-FA26');
});

const STAFF = [
  { email: 'prof@berkeley.edu', name: 'Pat Prof', role: 'owner', role_name: 'Instructor', has_account: true, is_you: true },
  { email: 'tia@berkeley.edu', name: '', role: 'ta', role_name: 'TA', has_account: false, is_you: false },
];
const STUDENTS = [
  { email: 'ana@berkeley.edu', name: 'Ana <b>Lee</b>', added_by_hand: false, has_account: true },
  { email: 'bo@berkeley.edu', name: 'Bo Kim', added_by_hand: true, has_account: false },
];
/** A stand-in for /api/instructor/people that keeps what was sent to it. */
function fakePeople({ canManageStaff = true } = {}) {
  const calls = [];
  return {
    calls,
    respond(options) {
      if (options.body) calls.push([options.method, JSON.parse(options.body)]);
      const answer = { success: true, staff: STAFF, students: STUDENTS, can_manage_staff: canManageStaff };
      return options.method === 'POST' ? { ...answer, added: 2, already: 0 } : answer;
    },
  };
}
async function openPeople(t, server, courseData, options = {}) {
  const page = await loadPage(t, courseData, { people: server.respond, ...options });
  page.$('[data-open-course-people]').click();
  await waitFor(() => page.$('#course-people-modal tbody'), 'the people to load');
  return { ...page, cells: () => [...page.window.document.querySelectorAll('#course-people-modal tbody tr')].map(row => [...row.children].slice(0, 4).map(cell => cell.textContent)) };
}

test('the People window lists students and staff', async t => {
  const page = await openPeople(t, fakePeople());
  assert.equal(page.$('#course-people-title').textContent, 'People');
  assert.equal(page.$('.course-people-summary').textContent, '2 Students · 1 With an Account');
  assert.deepEqual(page.cells(), [
    ['Ana <b>Lee</b>', 'ana@berkeley.edu', 'Gradescope', 'Yes'], ['Bo Kim', 'bo@berkeley.edu', 'Added by Hand', 'Not Yet'],
  ]);
  assert.deepEqual([...page.window.document.querySelectorAll('[data-remove-person]')].map(b => b.dataset.removePerson), ['bo@berkeley.edu']);
  page.$('[data-people-search]').value = 'kim';
  page.$('[data-people-search]').dispatchEvent(new page.window.Event('input', { bubbles: true }));
  assert.deepEqual(page.cells().map(row => row[0]), ['Bo Kim']);
  page.$('[data-people-tab="staff"]').click();
  assert.deepEqual(page.cells(), [['Pat Prof (You)', 'prof@berkeley.edu', 'Instructor', 'Yes'], ['—', 'tia@berkeley.edu', 'TA', 'Not Yet']]);
});

test('students are previewed before they are added, and nothing is saved until then', async t => {
  const server = fakePeople();
  const page = await openPeople(t, server);
  page.$('[data-people-add]').click();
  const box = page.$('.people-adder textarea');
  box.value = 'Cy Day, cy@berkeley.edu\ndee@berkeley.edu\nnot an email';
  box.dispatchEvent(new page.window.Event('input', { bubbles: true }));
  assert.equal(page.$('.people-adder-counts').textContent, '2 Students to Add · 1 Without a Name · 1 Skipped');
  assert.deepEqual(server.calls, []);
  const add = page.$('.people-adder [data-add-many]');
  assert.equal(add.textContent, 'Add 2 Students');
  add.click();
  await waitFor(() => page.$('.people-adder .people-adder-status').textContent === 'Added 2.', 'the students to be added');
  assert.deepEqual(server.calls, [['POST', { course_id: 'c1', kind: 'student', people: [{ name: 'Cy Day', email: 'cy@berkeley.edu' }, { name: '', email: 'dee@berkeley.edu' }] }]]);
  assert.equal(box.value, '');
});

test('a CSV can be uploaded, also as Excel saves it', async t => {
  const page = await openPeople(t, fakePeople());
  page.window.TextDecoder = TextDecoder;
  page.$('[data-people-add]').click();
  const headings = 'Email,First Name,Last Name\r\n';
  const input = page.$('.people-adder input[type="file"]');
  const upload = bytes => {
    Object.defineProperty(input, 'files', { configurable: true, value: [{ arrayBuffer: async () => Uint8Array.from(bytes) }] });
    input.dispatchEvent(new page.window.Event('change'));
  };
  const shown = () => page.$('.people-adder-preview li')?.textContent;
  upload(Buffer.from(headings));
  await waitFor(() => /no emails/.test(page.$('.people-adder .people-adder-status').textContent), 'the empty file to be read');
  upload(Buffer.from(`${headings}jose@berkeley.edu,José,Díaz\r\n`, 'latin1'));
  await waitFor(() => shown() === 'José Díazjose@berkeley.edu', 'the plain CSV to be read');
  upload(Buffer.from(`\uFEFF${headings}zoe@berkeley.edu,Zoë,Ng\r\n`));
  await waitFor(() => shown() === 'Zoë Ngzoe@berkeley.edu', 'the UTF-8 CSV to be read');
  upload(Buffer.from(`${headings}kai@berkeley.edu,,\r\n`));
  await waitFor(() => shown() === 'kai@berkeley.edu', 'a row with only an email to be read');
});

test('an empty student list says why', async t => {
  const why = async (courseData, extra = {}) => {
    const page = await loadPage(t, courseData, { people: () => ({ success: true, staff: STAFF, students: [], can_manage_staff: true, ...extra }) });
    page.$('[data-open-course-people]').click();
    await waitFor(() => page.$('#course-people-modal [data-people-rows] p'), 'the empty list');
    return page.$('#course-people-modal [data-people-rows] p').textContent;
  };
  assert.match(await why(course()), /Add a Gradescope Course ID/);
  assert.match(await why({ ...inReview(), gradescope_course_id: '42' }), /Sync the course with Gradescope/);
  assert.match(await why(course({ gradescope_course_id: '42' })), /Sync the course with Gradescope/);
  assert.match(await why(course({ gradescope_course_id: '42' }), { roster_synced_at: '2026-12-31' }), /at least one assignment and one student/);
});

test('syncing a course still in review says how many students are waiting', async t => {
  const page = await loadPage(t, { ...inReview(), gradescope_course_id: '42' }, { roster: { students: 12, waiting: true } });
  page.$('[data-open-course-sync]').click();
  page.$('[name="instructor-course-sync-source"][value="gradescope"]').checked = true;
  page.$('#instructor-course-sync-submit').click();
  await waitFor(() => /Found 12 students on Gradescope\. They join the course once you publish/.test(page.$('#msg-body').textContent), 'the result');
});

test('the creator adds staff with a role, and removes them after confirming', async t => {
  const server = fakePeople();
  const page = await openPeople(t, server);
  page.$('[data-people-tab="staff"]').click();
  page.$('[data-people-add]').click();
  page.$('[data-people-role]').value = 'co_instructor';
  const box = page.$('.people-adder textarea');
  box.value = 'Eve Fox, eve@berkeley.edu'; // the name is not used
  box.dispatchEvent(new page.window.Event('input', { bubbles: true }));
  page.$('.people-adder [data-add-many]').click();
  await waitFor(() => server.calls.length === 1, 'the co-instructor to be added');
  assert.deepEqual(server.calls[0][1], { course_id: 'c1', kind: 'staff', people: [{ name: '', email: 'eve@berkeley.edu' }], role: 'co_instructor' });
  page.$('[data-remove-person="tia@berkeley.edu"]').click();
  assert.match(page.$('#instructor-course-confirm-message').textContent, /lose access/);
  page.$('#instructor-course-confirm-submit').click();
  await waitFor(() => server.calls.length === 2, 'the TA to be removed');
  assert.deepEqual(server.calls[1], ['DELETE', { course_id: 'c1', kind: 'staff', email: 'tia@berkeley.edu' }]);
});

test('a TA sees the course and its people, but no way to archive or delete it, change its staff or create one', async t => {
  const page = await openPeople(t, fakePeople({ canManageStaff: false }), course({ my_role: 'ta' }), { canCreate: false });
  assert.equal(page.$('.instructor-course-role').textContent, 'TA');
  assert.equal(page.$('[data-delete-course]'), null);
  assert.equal(page.$('[data-course-archive-action]'), null);
  assert.ok(page.$('[data-edit-course]'));
  assert.equal(page.$('#create-course-icon-btn').style.display, 'none');
  assert.ok(page.$('[data-people-add]'), 'they can add students');
  page.$('[data-people-tab="staff"]').click();
  assert.equal(page.$('[data-people-add]'), null);
  assert.equal(page.$('[data-remove-person]'), null);
  page.window.document.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(page.$('#course-people-modal').classList.contains('active'), false);
});

test('someone not on the instructor list can ask for access', async t => {
  const page = await loadPage(t);
  const notes = [];
  page.window.auth.requestInstructorAccess = async note => { notes.push(note); return { requested: true }; };
  page.window.showInstructorAccessDenied(false);
  page.$('#role-request-note').value = ' CS 70 ';
  page.$('#role-request-btn').click();
  await waitFor(() => /waiting/.test(page.$('#role-denied-body').textContent), 'the request to be sent');
  assert.deepEqual(notes, ['CS 70']);
  assert.equal(page.$('#role-request-btn').style.display, 'none');
  page.window.showInstructorAccessDenied(true);
  assert.equal(page.$('#role-request-btn').style.display, 'none', 'asked already');
});

test('picking Other lets the instructor type their own type, which every menu then offers', async t => {
  const page = await loadPage(t, inReview());
  const field = id => page.menu(id).nextElementSibling;
  assert.equal(field('1').hidden, true);
  page.pick(page.menu('1'), 'other');
  await waitFor(() => !field('1').hidden, 'the field for a type name');
  page.pick(field('1'), ' Reading Response ');
  await waitFor(() => page.sent.length === 2 && page.menu('1').value === 'custom:Reading Response', 'the new type to save');
  assert.equal(page.sent[1].category, 'custom:Reading Response');
  assert.equal(page.menu('1').selectedOptions[0].textContent, 'Reading Response');
  assert.equal(field('1').hidden, true);
  assert.deepEqual([...page.menu('2').options].slice(-2).map(option => option.textContent), ['Reading Response', 'Other']);
});

test('the assignment window takes a type of the instructor’s own under Other', async t => {
  const page = await loadPage(t, course());
  page.$('[data-edit-assignment="1"]').click();
  const name = page.$('#instructor-assignment-modal-type-name');
  assert.equal(name.hidden, true);
  page.pick(page.$('#instructor-assignment-modal-type'), 'other');
  assert.equal(name.hidden, false);
  name.value = 'Reading Response';
  page.$('#instructor-assignment-modal-save').click();
  await waitFor(() => page.sent.length === 1, 'the edit to save');
  assert.equal(page.sent[0].category, 'custom:Reading Response');
});

test('an added instructor can delete the course and change its staff, but not remove themselves', async t => {
  const server = fakePeople();
  const you = { ...STAFF[1], email: 'eve@berkeley.edu', role: 'co_instructor', role_name: 'Instructor', is_you: true };
  const respond = options => ({ ...server.respond(options), staff: [{ ...STAFF[0], is_you: false }, STAFF[1], you] });
  const page = await openPeople(t, { respond }, course({ my_role: 'co_instructor' }));
  assert.equal(page.$('.instructor-course-role'), null, 'nothing sets them apart from the creator');
  assert.ok(page.$('[data-delete-course]'));
  assert.ok(page.$('[data-course-archive-action]'));
  page.$('[data-people-tab="staff"]').click();
  assert.ok(page.$('[data-people-add]'));
  assert.deepEqual([...page.window.document.querySelectorAll('[data-remove-person]')].map(b => b.dataset.removePerson), ['tia@berkeley.edu']);
});

test('students of a course not published yet are listed as not enrolled', async t => {
  const note = async published => {
    const server = fakePeople();
    const page = await openPeople(t, { respond: options => ({ ...server.respond(options), published }) });
    assert.equal(page.cells().length, 2);
    return page.$('.course-people-waiting');
  };
  const waiting = await note(false);
  assert.equal(waiting.hidden, false);
  assert.match(waiting.textContent, /Not enrolled yet/);
  assert.equal((await note(true)).hidden, true);
});

test('the announcement names the course, can be edited, and is copied as it stands', async t => {
  const page = await loadPage(t, { ...inReview(), gradescope_course_id: '42' });
  const copied = [];
  Object.defineProperty(page.window.navigator, 'clipboard', { value: { writeText: async text => { copied.push(text); } } });
  page.$('[data-open-course-announcement]').click();
  const modal = page.$('#course-announcement-modal');
  const box = modal.querySelector('textarea');
  assert.match(box.value, /CS 12 uses AutoRemind.*autoremind\.eecs\.berkeley\.edu with your school email address/s);
  assert.equal(modal.querySelector('.course-people-waiting').hidden, false, 'not published yet');
  box.value += '\nThanks!';
  modal.querySelector('[data-announcement-copy]').click();
  await waitFor(() => modal.querySelector('[role="status"]').textContent === 'Copied', 'the copy');
  assert.deepEqual(copied, [box.value]);
  page.window.document.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(modal.classList.contains('active'), false);
});

test('a new course with nothing to review just says so, also after its last item is deleted', async t => {
  const saysNothingFound = page => {
    assert.match(page.$('#instructor-course-detail').textContent, /No assignments found for this course\./);
    for (const gone of ['.instructor-new-assignment-review', '[data-finalize-course]', '[data-discard-review]']) assert.equal(page.$(gone), null);
    assert.doesNotMatch(page.$('.instructor-course-tab').textContent, /Review/);
    assert.doesNotMatch(page.$('.instructor-course-sync-status').textContent, /Awaiting/);
  };
  const review = pending_assignments => course({ status: 'pending_review', gradescope_course_id: '42', assignments: [], pending_assignments });
  saysNothingFound(await loadPage(t, review([])));

  const page = await loadPage(t, review([item('1', 'Homework 1', '2026-09-08', 'homework')]));
  assert.ok(page.$('[data-finalize-course]'));
  assert.ok(page.$('[data-discard-review]'));
  assert.match(page.$('.instructor-course-tab').textContent, /Review/);
  assert.match(page.$('.instructor-course-sync-status').textContent, /Awaiting Assignment Review/);
  page.$('[data-delete-assignment="1"]').click();
  page.$('#instructor-course-confirm-submit').click();
  await waitFor(() => !page.$('[data-finalize-course]'), 'the item to go');
  saysNothingFound(page);
});
