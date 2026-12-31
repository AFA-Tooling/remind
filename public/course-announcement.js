// The Announcement window of a course on My Courses: a ready message telling the class
// about AutoRemind, to edit, copy and post wherever the instructor reaches them.
(function () {
  const SITE = 'autoremind.eecs.berkeley.edu';
  let modal = null;
  let opener = null;

  const message = ({ course_name: name }) => `Hi Everyone!

${name} uses AutoRemind, a free tool that reminds you before assignments are due by email, text, or Discord. You choose how, and how early.

To get reminders, sign in at ${SITE} with your school email address, and choose Student. ${name} will already be there!`;

  function build() {
    modal = document.createElement('div');
    modal.id = 'course-announcement-modal';
    modal.className = 'modal-overlay';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'course-announcement-title');
    modal.innerHTML = `<div class="modal-content">
      <div class="course-people-head">
        <h2 id="course-announcement-title">Announcement</h2>
        <button type="button" class="course-people-close" data-announcement-close aria-label="Close">×</button>
      </div>
      <p>Tell your students about AutoRemind. Edit this if you like, then post it where you reach them, such as Ed or bCourses.</p>
      <p class="course-people-waiting" hidden>Publish this course’s assignments before you post this. Until then, students won’t see the course when they sign in.</p>
      <textarea class="channel-field" rows="10" aria-label="Announcement"></textarea>
      <div class="course-announcement-actions">
        <span role="status"></span>
        <button type="button" class="btn btn--primary" data-announcement-copy>Copy Announcement</button>
      </div>
    </div>`;
    document.body.append(modal);
    modal.addEventListener('click', event => {
      if (event.target === modal || event.target.closest('[data-announcement-close]')) close();
      else if (event.target.closest('[data-announcement-copy]')) copy();
    });
    modal.querySelector('textarea').addEventListener('input', () => say(''));
  }

  const say = text => { modal.querySelector('[role="status"]').textContent = text; };

  async function copy() {
    const text = modal.querySelector('textarea');
    try {
      await navigator.clipboard.writeText(text.value);
      say('Copied');
    } catch {
      text.focus();
      text.select();
      say('Couldn’t copy. The text is selected, so press Ctrl+C or ⌘C.');
    }
  }

  function close() {
    if (!modal?.classList.contains('active')) return;
    modal.classList.remove('active');
    opener?.focus();
  }

  function open(course, button) {
    if (!modal) build();
    opener = button;
    modal.querySelector('textarea').value = message(course);
    modal.querySelector('.course-people-waiting').hidden = course.status === 'finalized';
    say('');
    modal.classList.add('active');
    modal.querySelector('[data-announcement-copy]').focus();
  }

  window.CourseAnnouncement = { open, close };
})();
