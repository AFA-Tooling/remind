import test from 'node:test';
import assert from 'node:assert/strict';

import { MAX_EMAILS, approvedEmail, courseEmail, sendAccessEmails } from './accessEmails.js';

const addedBy = { name: 'Pat Prof', email: 'prof@b.edu' };

test('the email says who added them, to what, and what they can do', () => {
  const ta = courseEmail({ to: 'tia@b.edu', role: 'ta', courseName: 'CS 186', term: 'Fall 2026', addedBy });
  assert.equal(ta.to, 'tia@b.edu');
  assert.equal(ta.subject, 'You’ve been added to CS 186 on AutoRemind');
  assert.match(ta.text, /Pat Prof \(prof@b\.edu\) added you to CS 186 \(Fall 2026\) on AutoRemind as a TA\./);
  assert.match(ta.text, /edit, sync, and publish/);
  assert.match(ta.text, /sign in with this email address \(tia@b\.edu\) and choose Instructor/);
  assert.match(ta.text, /https:\/\//);
  const other = courseEmail({ to: 'x@b.edu', role: 'co_instructor', courseName: 'CS 186', term: '', addedBy: { name: '', email: 'prof@b.edu' } });
  assert.match(other.text, /prof@b\.edu added you to CS 186 on AutoRemind as an Instructor\./);
  assert.match(approvedEmail('new@b.edu').text, /create courses/);
});

test('a course name can’t add markup or email headers', () => {
  const { subject, html } = courseEmail({
    to: 'x@b.edu', role: 'ta', courseName: 'CS <b>1</b>\r\nBcc: all@b.edu', term: '', addedBy,
  });
  assert.doesNotMatch(subject, /[\r\n]/);
  assert.doesNotMatch(html, /<b>1/);
});

test('the result says who was emailed, and nothing is thrown', async () => {
  const messages = ['a@b.edu', 'b@b.edu'].map(approvedEmail);
  assert.deepEqual(await sendAccessEmails(messages, async () => []), { emailed: 2 });
  assert.deepEqual(await sendAccessEmails(messages, async () => ['b@b.edu']), { emailed: 1, not_emailed: ['b@b.edu'] });
  assert.deepEqual(await sendAccessEmails(messages, async () => { throw new Error('Gmail is down'); }),
    { emailed: 0, not_emailed: ['a@b.edu', 'b@b.edu'] });
  assert.deepEqual(await sendAccessEmails(messages), { emailed: 0, not_emailed: ['a@b.edu', 'b@b.edu'] }, 'tests never send');
  const never = async () => { throw new Error('must not run'); };
  assert.deepEqual(await sendAccessEmails([], never), {});
  assert.deepEqual(await sendAccessEmails(Array(MAX_EMAILS + 1).fill(messages[0]), never), { emailed: 0, too_many_to_email: true });
});
