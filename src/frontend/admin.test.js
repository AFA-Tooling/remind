import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';

// Runs the real public/admin.html as a signed-in admin with a fake /api/admin/instructors.

const read = name => readFileSync(new URL(`../../public/${name}`, import.meta.url), 'utf8');

async function waitFor(condition, what) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > 3000) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function loadPage(t, list) {
  const sent = [];
  const reply = body => ({ ok: true, status: 200, json: async () => body });
  const virtualConsole = new VirtualConsole();
  for (const kind of ['error', 'warn', 'jsdomError']) virtualConsole.on(kind, (...args) => console.error(...args));
  const user = { email: 'admin@berkeley.edu', getIdToken: async () => 'token' };
  const { window } = new JSDOM(read('admin.html'), {
    url: 'http://localhost/admin.html', virtualConsole, runScripts: 'dangerously',
    beforeParse(w) {
      w.FIREBASE_API_KEY = 'test';
      w.COURSES = [];
      w.eval(read('people-list.js'));
      w.confirm = () => true;
      w.firebase = { initializeApp() {}, auth: () => ({ onAuthStateChanged: cb => cb(user) }) };
      w.fetch = async (url, options = {}) => {
        if (!url.startsWith('/api/admin/instructors')) return reply({ success: true, data: [], stats: {}, next_cursor: null });
        if (options.method && options.method !== 'GET') sent.push([options.method, url.split('?')[1] || '', JSON.parse(options.body)]);
        return reply({ success: true, added: 1, already: 0, ...list });
      };
    },
  });
  t.after(() => window.close());
  const $ = selector => window.document.querySelector(selector);
  await waitFor(() => $('#instructors-content table'), 'the instructors to load');
  return { window, $, sent };
}

const LIST = {
  instructors: [
    { email: 'old@berkeley.edu', name: '', in_server_settings: true, has_account: true },
    { email: 'prof@berkeley.edu', name: 'Pat Prof', added_at: '2026-12-31T20:00:00Z', added_by: 'admin@berkeley.edu', has_account: false },
  ],
  requests: [{ email: 'ask@berkeley.edu', name: 'Ann Ask', note: 'CS <70>', requested_at: '2026-12-31T20:00:00Z' }],
};

test('the Instructors tab lists instructors and the requests waiting', async t => {
  const page = await loadPage(t, LIST);
  assert.equal(page.$('[data-tab="instructors"]').textContent, 'Instructors (1 New)');
  assert.match(page.$('#instructor-requests-content').textContent, /Ann Ask.*CS <70>/s);
  assert.equal(page.window.document.querySelectorAll('[data-remove-instructor]').length, 1, 'not the one in the server’s settings');
  page.$('#instructors-search').value = 'pat';
  page.$('#instructors-search').dispatchEvent(new page.window.Event('input'));
  assert.equal(page.$('#instructors-count').textContent, '1 of 2');
});

test('an admin approves, adds and removes instructors', async t => {
  const page = await loadPage(t, LIST);
  page.$('[data-approve-instructor]').click();
  await waitFor(() => page.sent.length === 1, 'the approval');
  const box = page.$('#instructor-adder textarea');
  box.value = 'New Prof, new@berkeley.edu';
  box.dispatchEvent(new page.window.Event('input'));
  assert.equal(box.placeholder, 'e.g. janedoe@berkeley.edu\njohndoe@berkeley.edu');
  page.$('#instructor-adder [data-add-many]').click();
  await waitFor(() => page.sent.length === 2, 'the instructor to be added');
  page.$('[data-remove-instructor]').click();
  await waitFor(() => page.sent.length === 3, 'the removal');
  assert.deepEqual(page.sent, [
    ['POST', 'action=add', { people: [{ email: 'ask@berkeley.edu', name: 'Ann Ask' }] }],
    ['POST', 'action=add', { people: [{ name: '', email: 'new@berkeley.edu' }] }],
    ['DELETE', '', { email: 'prof@berkeley.edu' }],
  ]);
});

test('the TAs tab lists TAs with their courses, and can be searched by course', async t => {
  const tas = [
    { email: 'tia@berkeley.edu', name: 'Tia', has_account: true, courses: [{ name: 'CS <70>', term: 'Fall 2026', added_by: 'prof@berkeley.edu' }] },
    { email: 'uma@berkeley.edu', name: '', has_account: false, courses: [{ name: 'CS 186', term: '', added_by: '' }] },
  ];
  const page = await loadPage(t, { ...LIST, tas });
  const before = page.$('#tas-content table');
  page.$('[data-tab="tas"]').click();
  await waitFor(() => page.$('#tas-content table') !== before, 'the tab to reload');
  assert.ok(page.$('#section-tas').classList.contains('active'));
  assert.equal(page.$('#tas-count').textContent, '2 TAs');
  assert.match(page.$('#tas-content tbody').textContent, /tia@berkeley\.edu.*CS <70> \(Fall 2026\).*prof@berkeley\.edu/s);
  page.$('#tas-search').value = '186';
  page.$('#tas-search').dispatchEvent(new page.window.Event('input'));
  assert.equal(page.$('#tas-count').textContent, '1 of 2');
  assert.match(page.$('#tas-content tbody').textContent, /uma@berkeley\.edu/);
});
