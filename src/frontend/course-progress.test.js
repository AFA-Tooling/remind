import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const SCRIPT = readFileSync(new URL('../../public/course-progress.js', import.meta.url), 'utf8');

test('a pause keeps showing what the sync is doing, and goes away when the work continues', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { window } = new JSDOM('<div id="steps"></div>', { runScripts: 'outside-only' });
  t.after(() => window.close());
  window.setTimeout = setTimeout;
  window.clearTimeout = clearTimeout;
  window.eval(SCRIPT);
  const steps = window.document.getElementById('steps');
  const panel = window.CourseProgress.panel(steps);
  const text = () => [...steps.children].map(row => row.textContent.trim());
  const say = message => panel.handle({ source: 'website', message });
  const step = 'Web sync is reading the page (part 2 of 3). 14 found so far';

  panel.start(['gradescope', 'website']);
  panel.handle({ source: 'gradescope', message: 'Reading assignments' });
  say(step);
  say(`${step}. Continuing in 10 seconds`);
  assert.deepEqual(text(), ['Gradescope · Reading assignments.', `Course Website · ${step}. Continuing in 10 seconds.`]);
  const stepNode = steps.children[1].querySelector('.course-progress-text > span').firstChild;
  say(`${step}. Continuing in 5 seconds`);
  assert.equal(steps.children[1].querySelector('.course-progress-text > span').firstChild, stepNode, 'only the countdown changed');
  t.mock.timers.tick(15000);
  assert.equal(text()[1], `Course Website · ${step}. Continuing in 5 seconds.`);
  say(step);
  assert.equal(text()[1], `Course Website · ${step}.`);
  t.mock.timers.tick(15000);
  assert.equal(text()[1], `Course Website · ${step}. This can take a minute.`);
  say(`${step}. Continuing in 5 seconds`);
  assert.equal(text()[1], `Course Website · ${step}. Continuing in 5 seconds.`);
  say('Merging duplicate assignments');
  assert.equal(text()[1], 'Course Website · Merging duplicate assignments.');
});
