// The People window of a course on My Courses: its staff and students, adding them by
// hand or from a CSV file, and removing those who were added by hand.
(function () {
  const esc = text => String(text ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const TRASH = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5"/></svg>';
  const ACCOUNT_HINT = {
    staff: 'Whether they have signed in to AutoRemind. Staff get into the course as soon as they do.',
    student: 'Only students with an AutoRemind account get reminders. The others get them once they sign up.',
  };

  let modal = null;
  let state = null; // the open course, the page's helpers and what the server sent

  function build() {
    modal = document.createElement('div');
    modal.id = 'course-people-modal';
    modal.className = 'modal-overlay';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'course-people-title');
    modal.innerHTML = `<div class="modal-content" tabindex="-1">
      <div class="course-people-head">
        <h2 id="course-people-title">People</h2>
        <button type="button" class="course-people-close" data-people-close aria-label="Close">×</button>
      </div>
      <div class="course-people-tabs" role="tablist">
        <button type="button" role="tab" data-people-tab="staff">Staff</button>
        <button type="button" role="tab" data-people-tab="student">Students</button>
      </div>
      <p class="people-adder-status is-error" data-people-error role="alert"></p>
      <div data-people-body></div>
    </div>`;
    document.body.append(modal);
    modal.addEventListener('click', event => {
      if (event.target === modal || event.target.closest('[data-people-close]')) return close();
      const tab = event.target.closest('[data-people-tab]');
      if (tab) return showTab(tab.dataset.peopleTab);
      const removeButton = event.target.closest('[data-remove-person]');
      if (removeButton) return remove(removeButton);
      const addButton = event.target.closest('[data-people-add]');
      if (addButton) {
        const form = modal.querySelector('.course-people-add');
        form.hidden = !form.hidden;
        addButton.setAttribute('aria-expanded', String(!form.hidden));
        if (!form.hidden) form.querySelector('textarea').focus();
      }
      return undefined;
    });
    modal.addEventListener('input', event => {
      if (event.target.matches('[data-people-search]')) renderRows();
    });
  }

  const showError = message => { modal.querySelector('[data-people-error]').textContent = message || ''; };

  async function request(method, body) {
    const { course, auth, readApiResponse } = state;
    const token = await auth.getToken();
    const url = `/api/instructor/people${method === 'GET' ? `?course_id=${encodeURIComponent(course.course_id)}` : ''}`;
    const response = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      ...(method === 'GET' ? {} : { body: JSON.stringify({ course_id: course.course_id, ...body }) }),
    });
    return readApiResponse(response);
  }

  /** Shows an answer, unless the window has moved on to another course since. */
  function received(opened, data) {
    if (state !== opened) return;
    opened.data = data;
    renderCounts();
    renderRows();
  }

  function renderCounts() {
    const { staff, students } = state.data;
    modal.querySelector('[data-people-tab="staff"]').textContent = `Staff (${staff.length})`;
    modal.querySelector('[data-people-tab="student"]').textContent = `Students (${students.length})`;
    const summary = modal.querySelector('.course-people-summary');
    if (summary) {
      const accounts = students.filter(student => student.has_account).length;
      modal.querySelector('.course-people-waiting').hidden = state.data.published !== false || !students.length;
      summary.textContent = `${plural(students.length, 'Student', 'Students')} · ${accounts} With ${accounts === 1 ? 'an Account' : 'Accounts'}`;
    }
  }

  function showTab(kind) {
    state.tab = kind;
    showError('');
    modal.querySelectorAll('[data-people-tab]').forEach(tab => {
      tab.setAttribute('aria-selected', String(tab.dataset.peopleTab === kind));
    });
    const staff = kind === 'staff';
    const canAdd = !staff || state.data.can_manage_staff;
    modal.querySelector('[data-people-body]').innerHTML = `
      <div class="course-people-bar">
        ${staff ? '' : `<input type="search" class="channel-field" data-people-search placeholder="Search" aria-label="Search Students">
          <span class="course-people-summary"></span>`}
        ${canAdd ? `<button type="button" class="btn btn--outline" data-people-add aria-expanded="false">Add ${staff ? 'Staff' : 'Students'}</button>` : ''}
      </div>
      <div class="course-people-add" hidden>
        ${staff ? `<label class="course-people-role">Role
          <select class="channel-field" data-people-role><option value="ta">TA</option><option value="co_instructor">Instructor</option></select>
        </label>
        <div class="course-people-powers">
          <p><strong>TA:</strong> Can edit, sync, and publish in this course, and see and add its students. Can’t delete it or change its staff.</p>
          <p><strong>Instructor:</strong> Can do everything you can in this course, including deleting it and changing its staff. Must already be approved as an instructor on AutoRemind.</p>
        </div>` : ''}
        <div data-people-adder></div>
      </div>
      ${staff ? '' : '<p class="course-people-waiting" hidden>Not enrolled yet. They join the course, and can start getting reminders, once you publish its assignments.</p>'}
      <div class="course-people-list" data-people-rows></div>`;
    if (canAdd) {
      const opened = state;
      PeopleList.adder(modal.querySelector('[data-people-adder]'), {
        noun: staff ? ['Staff', 'Staff'] : ['Student', 'Students'],
        studentsOnly: !staff,
        needsNames: !staff,
        emails: staff,
        add: async people => {
          const data = await request('POST', {
            kind, people, ...(staff ? { role: modal.querySelector('[data-people-role]').value } : {}),
          });
          received(opened, data);
          return PeopleList.addedMessage(data);
        },
      });
    }
    renderCounts();
    renderRows();
  }

  /** Why there are none, and what gets them. */
  function noStudents() {
    const { course, data } = state;
    if (!course.gradescope_course_id) return 'No students yet. Add a Gradescope Course ID to the course, or add students here.';
    if (data.roster_synced_at) return 'Gradescope listed no students at the last sync. The Gradescope course needs at least one assignment and one student.';
    return 'No students yet. Sync the course with Gradescope to get them, or add them here.';
  }

  function renderRows() {
    const { data, tab } = state;
    const staff = tab === 'staff';
    const query = (modal.querySelector('[data-people-search]')?.value || '').trim().toLowerCase();
    const people = (staff ? data.staff : data.students)
      .filter(person => !query || `${person.name} ${person.email}`.toLowerCase().includes(query));
    const list = modal.querySelector('[data-people-rows]');
    if (!people.length) {
      list.innerHTML = `<p class="instructor-course-meta">${query ? 'No Matches' : noStudents()}</p>`;
      return;
    }
    const rows = people.map(person => {
      const removable = staff ? data.can_manage_staff && person.role !== 'owner' && !person.is_you : person.added_by_hand;
      const name = person.name || person.email;
      return `<tr>
        <td>${person.name ? esc(person.name) : '<span class="course-people-none">—</span>'}${person.is_you ? ' <span class="course-people-none">(You)</span>' : ''}</td>
        <td>${esc(person.email)}</td>
        <td>${staff ? esc(person.role_name) : person.added_by_hand ? 'Added by Hand' : 'Gradescope'}</td>
        <td>${person.has_account ? 'Yes' : '<span class="course-people-none">Not Yet</span>'}</td>
        <td>${removable ? `<button type="button" class="course-people-remove" data-remove-person="${esc(person.email)}" aria-label="Remove ${esc(name)}">${TRASH}</button>` : ''}</td>
      </tr>`;
    }).join('');
    const hint = ACCOUNT_HINT[tab];
    list.innerHTML = `<table>
      <thead><tr><th>Name</th><th>Email</th><th>${staff ? 'Role' : 'From'}</th>
        <th><button type="button" class="hint" data-hint="${esc(hint)}" aria-label="Account. ${esc(hint)}">Account</button></th>
        <th><span class="course-people-sr">Remove</span></th></tr></thead>
      <tbody>${rows}</tbody></table>`;
  }

  async function remove(button) {
    const opened = state;
    const email = button.dataset.removePerson;
    const kind = opened.tab;
    const person = (kind === 'staff' ? opened.data.staff : opened.data.students).find(item => item.email === email);
    const name = person?.name || email;
    if (!await opened.confirm(
      kind === 'staff' ? 'Remove From Staff?' : 'Remove Student?',
      kind === 'staff' ? `${name} will lose access to this course.` : `${name} will stop getting reminders for this course.`,
      'Remove', true,
    ) || state !== opened) return;
    button.disabled = true;
    showError('');
    try {
      received(opened, await request('DELETE', { kind, email }));
    } catch (error) {
      if (state !== opened) return;
      showError(error.message || 'Could not remove them. Please try again.');
      button.disabled = false;
    }
  }

  function close() {
    if (!state) return;
    const { opener } = state;
    state = null;
    modal.classList.remove('active');
    opener?.focus();
  }

  /** helpers: the page's { auth, readApiResponse, confirm } and the button that opened the window. */
  async function open(course, helpers) {
    if (!modal) build();
    const opened = { course, ...helpers, data: null, tab: 'student' };
    state = opened;
    modal.querySelector('.course-people-tabs').hidden = true;
    modal.querySelector('[data-people-body]').innerHTML = '<p class="instructor-course-meta">Loading…</p>';
    showError('');
    modal.classList.add('active');
    modal.querySelector('.modal-content').focus();
    try {
      const data = await request('GET');
      if (state !== opened) return;
      opened.data = data;
      modal.querySelector('.course-people-tabs').hidden = false;
      showTab('student');
    } catch (error) {
      if (state !== opened) return;
      modal.querySelector('[data-people-body]').innerHTML = '';
      showError(error.message || 'Could not load the people in this course.');
    }
  }

  window.CoursePeople = { open, close };
})();
