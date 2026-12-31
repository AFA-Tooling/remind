// The emails people get when they are given access: added to a course as an instructor or
// TA, or approved as an instructor. Sent by a Python script from AutoRemind's Gmail
// account, like the welcome email.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../services/email-service/send_emails.py');
const TIMEOUT_MS = 90_000;

// Gmail limits how much the account may send in a day, and the students' reminders come
// from the same account: a long list of people is added without emails.
export const MAX_EMAILS = 50;

const siteUrl = () => (process.env.AUTOREMIND_SITE_URL || 'https://autoremind.eecs.berkeley.edu').replace(/\/+$/, '');
const oneLine = text => String(text || '').replace(/[\p{C}\s]+/gu, ' ').trim();
const esc = text => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

/** The same paragraphs as plain text and as HTML, ending with a button. */
function compose(to, subject, paragraphs) {
  const url = siteUrl();
  return {
    to,
    subject,
    text: [...paragraphs, `Open AutoRemind: ${url}`, 'The AutoRemind Team'].join('\n\n'),
    html: `<div style="max-width:560px;font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#222;">${
      paragraphs.map(text => `<p>${esc(text)}</p>`).join('')
    }<p style="margin:24px 0;"><a href="${esc(url)}" style="background:#fdb515;color:#1a1a1a;padding:11px 24px;border-radius:999px;text-decoration:none;font-weight:bold;">Open AutoRemind</a></p><p>The AutoRemind Team</p></div>`,
  };
}

const signIn = to => `To get started, sign in with this email address (${to}) and choose Instructor.`;

/** For someone added to a course. addedBy: { name, email }. */
export function courseEmail({ to, role, courseName, term, addedBy }) {
  const course = oneLine(courseName);
  const when = oneLine(term);
  const name = oneLine(addedBy.name);
  const ta = role === 'ta';
  return compose(to, `You’ve been added to ${course} on AutoRemind`, [
    'Hi!',
    `${name ? `${name} (${addedBy.email})` : addedBy.email} added you to ${course}${when ? ` (${when})` : ''} on AutoRemind as ${ta ? 'a TA' : 'an Instructor'}.`,
    ta
      ? 'You can edit, sync, and publish in this course, and see and add its students.'
      : 'You can do everything in this course, including adding and removing its staff and deleting it.',
    signIn(to),
  ]);
}

/** For someone an admin put on the instructor list. */
export function approvedEmail(to) {
  return compose(to, 'You’ve been approved as an instructor on AutoRemind', [
    'Hi!',
    'You’ve been approved as an instructor on AutoRemind. You can now create courses, publish their assignments, and add other instructors and TAs.',
    signIn(to),
  ]);
}

/** Runs the script; resolves to the addresses it could not email. Rejects if it could not run. */
function runScript(messages) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.PYTHON || 'python3', [SCRIPT], { cwd: path.dirname(SCRIPT), env: process.env });
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    let output = '';
    let errors = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { errors += data; });
    child.stdin.on('error', () => {}); // it stopped early; "close" says why
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      try {
        if (code !== 0) throw new Error();
        resolve(JSON.parse(output).failed);
      } catch {
        reject(new Error(errors.trim().split('\n').pop() || `The email script stopped (${code}).`));
      }
    });
    child.stdin.end(JSON.stringify(messages));
  });
}

/**
 * Sends these emails and says how it went, for the page to show:
 * { emailed, not_emailed: [addresses], too_many_to_email }. Never throws: whoever was
 * given access keeps it, with or without the email.
 */
export async function sendAccessEmails(messages, run = runScript) {
  if (!messages.length) return {};
  if (messages.length > MAX_EMAILS) return { emailed: 0, too_many_to_email: true };
  try {
    // Tests must never email anyone.
    if (run === runScript && process.env.NODE_TEST_CONTEXT) throw new Error('Not sent: this is a test.');
    const failed = await run(messages);
    return { emailed: messages.length - failed.length, ...(failed.length ? { not_emailed: failed } : {}) };
  } catch (error) {
    console.error('Sending access emails failed:', error.message);
    return { emailed: 0, not_emailed: messages.map(({ to }) => to) };
  }
}
