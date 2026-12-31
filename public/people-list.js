// Reads names and email addresses out of pasted text or a CSV file, for adding
// instructors (admin page) and a course's staff and students (My Courses).
(function () {
  const EMAIL = /[^\s@/<>(),;:"[\]\\]+@[^\s@/<>(),;:"[\]\\]+\.[^\s@/<>(),;:"[\]\\.]{2,}/;
  const HEADERS = {
    email: /^(e-?mail( address)?|email id|login email|student email)$/i,
    name: /^(name|full name|student( name)?|display name|preferred name)$/i,
    first: /^(first|given)[ _]?name$|^first$/i,
    last: /^(last|family)[ _]?name$|^surname$|^last$/i,
    role: /^role$/i,
  };

  /** The rows of comma- or tab-separated text; a quoted cell can hold separators and line breaks. */
  function readRows(text) {
    const separator = text.includes('\t') ? '\t' : ',';
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    const endCell = () => { row.push(cell.trim()); cell = ''; };
    const endRow = () => { endCell(); if (row.some(Boolean)) rows.push(row); row = []; };
    for (let i = 0; i < text.length; i += 1) {
      const c = text[i];
      if (quoted) {
        if (c === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
        else if (c === '"') quoted = false;
        else cell += c;
      } else if (c === '"' && !cell.trim()) { quoted = true; cell = ''; }
      else if (c === separator) endCell();
      else if (c === '\n') endRow();
      else if (c !== '\r') cell += c;
    }
    endRow();
    return rows;
  }

  /** "Lee, Ana" (how rosters list people) is "Ana Lee". */
  function cleanName(name) {
    const text = String(name || '').replace(/["<>]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[,;:]+|[,;:]+$/g, '').trim();
    const parts = text.split(',').map(part => part.trim());
    return parts.length === 2 && parts[0] && parts[1] ? `${parts[1]} ${parts[0]}` : text;
  }

  /**
   * { people: [{ name, email }], skipped: [{ text, reason }] }. Takes a CSV with an email
   * column (other columns are ignored), "Ana Lee, ana@berkeley.edu" or "Ana Lee
   * <ana@berkeley.edu>" lines, and plain lists of emails. With studentsOnly, rows whose
   * Role column says something else (a Gradescope roster lists its staff too) are skipped.
   */
  function read(input, { studentsOnly = false } = {}) {
    const rows = readRows(String(input || '').replace(/^\uFEFF/, ''));
    const people = new Map();
    const skipped = [];
    const add = (email, name) => {
      const key = email.toLowerCase();
      if (!people.has(key) || (name && !people.get(key).name)) people.set(key, { name, email: key });
    };
    const column = kind => (rows[0] || []).findIndex(cell => HEADERS[kind].test(cell));
    const [emailAt, nameAt, firstAt, lastAt, roleAt] = ['email', 'name', 'first', 'last', 'role'].map(column);
    if (emailAt >= 0) {
      for (const row of rows.slice(1)) {
        const label = row.filter(Boolean).join(', ').slice(0, 80);
        const email = EMAIL.exec(row[emailAt] || '')?.[0];
        if (!email) skipped.push({ text: label, reason: 'No Valid Email' });
        else if (studentsOnly && row[roleAt] && !/student/i.test(row[roleAt])) skipped.push({ text: label, reason: `Role: ${row[roleAt]}` });
        else add(email, nameAt >= 0 ? cleanName(row[nameAt]) : `${row[firstAt] || ''} ${row[lastAt] || ''}`.trim());
      }
      return { people: [...people.values()], skipped };
    }
    for (const row of rows) {
      const line = row.join(', ');
      const emails = line.match(new RegExp(EMAIL, 'g')) || [];
      if (!emails.length) skipped.push({ text: line.slice(0, 80), reason: 'No Valid Email' });
      // One email on the line: the rest of it is the name. Several: "Ana <ana@…>, Bo <bo@…>" or a plain list.
      else if (emails.length === 1) {
        const at = row.findIndex(cell => EMAIL.test(cell));
        const inCell = row[at].replace(emails[0], '');
        const before = row.slice(0, at).filter(Boolean);
        add(emails[0], cleanName(/[^\s<>"]/.test(inCell) ? [...before, inCell].join(', ') : before.join(', ') || row[at + 1]));
      } else {
        for (const part of line.split(/[,;]/)) {
          const inPart = part.match(new RegExp(EMAIL, 'g')) || [];
          inPart.forEach(email => add(email, inPart.length === 1 ? cleanName(part.replace(email, '')) : ''));
        }
      }
    }
    return { people: [...people.values()], skipped };
  }

  const esc = text => String(text ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const SHOWN = 100; // rows of a long list to preview
  const MAX_EMAILS = 50; // as in src/services/accessEmails.js

  /**
   * A box to type, paste or upload people in, with a preview of what was read. Nothing is
   * saved until the button is pressed; `add(people)` then saves them, and may reject.
   * noun: ["Student", "Students"]. emails: say that those added get an email.
   */
  function adder(container, { noun, add, studentsOnly = false, needsNames = false, emails = false }) {
    container.classList.add('people-adder');
    container.innerHTML = `
      <textarea class="channel-field" rows="3" spellcheck="false" ${needsNames
        ? 'aria-label="Names and Emails" placeholder="e.g. Jane Doe, janedoe@berkeley.edu&#10;John Doe, johndoe@berkeley.edu"'
        : 'aria-label="Emails" placeholder="e.g. janedoe@berkeley.edu&#10;johndoe@berkeley.edu"'}></textarea>
      <div class="people-adder-preview" aria-live="polite" hidden></div>
      <div class="people-adder-actions">
        <label class="btn btn--outline people-adder-upload">Upload CSV<input type="file" accept=".csv,.tsv,.txt,text/csv"></label>
        <button type="button" class="btn btn--primary" data-add-many disabled>Add ${esc(noun[1])}</button>
      </div>
      <p class="people-adder-status" role="status"></p>`;
    const text = container.querySelector('textarea');
    const file = container.querySelector('input[type="file"]');
    const preview = container.querySelector('.people-adder-preview');
    const submit = container.querySelector('[data-add-many]');
    const status = container.querySelector('.people-adder-status');
    let found = { people: [], skipped: [] };
    let busy = false;
    const say = (message, failed = false) => {
      status.textContent = message;
      status.classList.toggle('is-error', failed);
    };
    const count = n => `${n} ${noun[n === 1 ? 0 : 1]}`;
    const show = () => {
      found = read(text.value, { studentsOnly });
      // Instructors and staff are added by email only; their name comes from their account.
      if (!needsNames) found.people = found.people.map(({ email }) => ({ name: '', email }));
      const { people, skipped } = found;
      submit.disabled = busy || !people.length;
      submit.textContent = people.length ? `Add ${count(people.length)}` : `Add ${noun[1]}`;
      preview.hidden = !people.length && !skipped.length;
      const unnamed = needsNames ? people.filter(person => !person.name).length : 0;
      const more = people.length - SHOWN;
      preview.innerHTML = `<div class="people-adder-counts">${count(people.length)} to Add${
        unnamed ? ` · <span class="people-warning">${unnamed} Without a Name</span>` : ''}${
        skipped.length ? ` · <span class="people-warning">${skipped.length} Skipped</span>` : ''}${
        emails && people.length ? `<div class="people-adder-note">${people.length > MAX_EMAILS
          ? `No emails will be sent, because this is more than ${MAX_EMAILS} people.`
          : 'Anyone new will get an email about it.'}</div>` : ''}</div>
        <ul>${skipped.slice(0, SHOWN).map(({ text: line, reason }) => `<li class="people-warning"><span>${esc(line)}</span><span>${esc(reason)}</span></li>`).join('')}${
        people.slice(0, SHOWN).map(({ name, email }) => `<li><span>${esc(name || email)}</span><span>${name ? esc(email) : ''}</span></li>`).join('')}${
        more > 0 ? `<li><em>and ${more} More</em></li>` : ''}</ul>`;
    };
    text.addEventListener('input', () => { say(''); show(); });
    file.addEventListener('change', async () => {
      const [chosen] = file.files;
      if (!chosen) return;
      const bytes = await chosen.arrayBuffer();
      try {
        text.value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        text.value = new TextDecoder('windows-1252').decode(bytes); // Excel's plain "CSV"; keeps é and ñ
      }
      file.value = ''; // the same file can be picked again
      show();
      if (found.people.length || found.skipped.length) say('');
      else say('That file has no emails in it yet.', true);
    });
    submit.addEventListener('click', async () => {
      busy = true;
      submit.disabled = true;
      submit.textContent = 'Adding…';
      try {
        const message = await add(found.people);
        text.value = '';
        say(message || '');
      } catch (error) {
        say(error.message || 'Could not add them. Please try again.', true);
      } finally {
        busy = false;
        show();
      }
    });
  }

  /** What happened to the emails: "Emailed 2.", or who has to be told another way. */
  const emailMessage = ({ emailed, not_emailed: failed = [], too_many_to_email: tooMany }) => [
    emailed ? `Emailed ${emailed}.` : '',
    failed.length ? `AutoRemind couldn’t email ${failed.join(', ')}, so please let them know yourself.` : '',
    tooMany ? `No emails were sent, because more than ${MAX_EMAILS} people were added at once.` : '',
  ].filter(Boolean).join(' ');

  /** "Added 3. 1 was already there.", and which co-instructors the server refused. */
  const addedMessage = ({ added, already, not_on_list: refused = [], ...emails }) => [
    `Added ${added}.`, emailMessage(emails), already ? `${already} ${already === 1 ? 'was' : 'were'} already there.` : '',
    refused.length ? `Not added, because they aren’t approved as instructors on AutoRemind: ${refused.join(', ')}.` : '',
  ].filter(Boolean).join(' ');

  window.PeopleList = { read, adder, addedMessage, emailMessage };
})();
