// Due dates as people see and type them, in their course's time zone (Berkeley's unless
// the instructor picked another). Student records save times in Berkeley time; the
// instructor's own copy saves them in the course's time zone (`savedIn`).
(function () {
  const BERKELEY = 'America/Los_Angeles';
  // Same zones as src/shared/timeZones.js.
  const ZONES = [
    ['America/Los_Angeles', 'Pacific'], ['America/Denver', 'Mountain'], ['America/Phoenix', 'Arizona'],
    ['America/Chicago', 'Central'], ['America/New_York', 'Eastern'], ['America/Anchorage', 'Alaska'],
    ['Pacific/Honolulu', 'Hawaii'], ['America/Sao_Paulo', 'São Paulo'], ['UTC', 'UTC'],
    ['Europe/London', 'London'], ['Europe/Paris', 'Paris'], ['Africa/Lagos', 'Lagos'], ['Asia/Dubai', 'Dubai'],
    ['Asia/Kolkata', 'India'], ['Asia/Singapore', 'Singapore'], ['Asia/Shanghai', 'China'],
    ['Asia/Tokyo', 'Tokyo'], ['Asia/Seoul', 'Seoul'], ['Australia/Sydney', 'Sydney'],
  ];

  const known = zone => (ZONES.some(([id]) => id === zone) ? zone : BERKELEY);

  /** { day: "2026-10-20", time: "17:00" } of a moment in a time zone. */
  function wallClock(at, timeZone) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(at).map(part => [part.type, part.value]));
    return { day: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
  }

  /** The moment a clock in a time zone shows this day and time. */
  function momentAt(day, time, timeZone) {
    const wanted = Date.parse(`${day}T${time}:00Z`);
    let at = wanted;
    // The offset depends on the moment (daylight saving), so settle it in two steps.
    for (let i = 0; i < 2; i += 1) {
      const shown = wallClock(new Date(at), timeZone);
      at += wanted - Date.parse(`${shown.day}T${shown.time}:00Z`);
    }
    return new Date(at);
  }

  /** The moment something is due, or null. A day alone is due at 11:59 PM. */
  function moment(value, savedIn) {
    const text = String(value || '');
    const local = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?)?$/.exec(text);
    const at = local ? momentAt(local[1], local[2] || '23:59', known(savedIn)) : new Date(text);
    return !text || Number.isNaN(at.getTime()) ? null : at;
  }

  /** The day and time due as the course's clock shows them, for the edit window. */
  function parts(value, { zone, savedIn } = {}) {
    const at = moment(value, savedIn);
    return at && wallClock(at, known(zone));
  }

  /** "Feb 5, 2027 · 5:00 PM", with the zone's name when one is given (`zone`), or just the day. */
  function format(value, { zone, savedIn, weekday = false, dayOnly = false } = {}) {
    const at = moment(value, savedIn);
    if (!at) return String(value || '');
    const timeZone = known(zone);
    const day = at.toLocaleDateString('en-US', {
      timeZone, year: 'numeric', month: 'short', day: 'numeric', ...(weekday ? { weekday: 'short' } : {}),
    });
    if (dayOnly) return day;
    const time = at.toLocaleTimeString('en-US', {
      timeZone, hour: 'numeric', minute: '2-digit', ...(zone ? { timeZoneName: 'short' } : {}),
    });
    return `${day} · ${time}`;
  }

  /** Fills a course form's time zone menu. */
  function fillZoneMenu(select, chosen) {
    select.replaceChildren(...ZONES.map(([id, name]) => new Option(name, id)));
    select.value = known(chosen);
  }

  /** What an assignment without a release date means for students. */
  const NO_RELEASE_DATE = 'Students won’t be told when this assignment comes out. Their due date reminders are still sent.';

  /**
   * The course form's "Release Dates From" menu, shown while new assignment reminders
   * are on. Only sources filled in above it can be picked; until someone picks, it uses the
   * course website when there is one. Call the result with the course when the form opens.
   */
  function releaseSourceMenu() {
    const [select, help, website, gradescope, reminder, field] = [
      'course-release-source', 'course-release-source-help', 'course-website-url', 'gradescope-course-id',
      'course-release-reminder', 'course-release-source-field',
    ].map(id => document.getElementById(id));
    const missing = document.getElementById('course-release-missing');
    const inputs = { website, gradescope };
    const names = { website: 'Course Website', gradescope: 'Gradescope' };
    let picked = null; // the instructor's own choice, used while its source is filled in
    const update = () => {
      field.hidden = !reminder.checked;
      const added = Object.keys(inputs).filter(source => inputs[source].value.trim());
      for (const source of Object.keys(inputs)) {
        const option = select.querySelector(`option[value="${source}"]`);
        option.disabled = !added.includes(source);
        option.textContent = names[source] + (option.disabled ? ' (Not Added)' : '');
      }
      select.disabled = !added.length;
      select.value = added.includes(picked) ? picked : added[0] || '';
      help.textContent = {
        website: 'Uses the date of the row each assignment is listed in on the course website.',
        gradescope: 'Uses the release date set for each assignment on Gradescope.',
      }[select.value] || 'Add a Course Website URL or Gradescope Course ID above to choose.';
      const suggested = select.value === 'website' ? ' When the website isn’t clear, AI may suggest a date for you to check before publishing.' : '';
      missing.hidden = !select.value;
      missing.textContent = 'No Release Date: No New Assignment Reminder';
      missing.dataset.hint = `${NO_RELEASE_DATE} You can add a release date when you edit the assignment.${suggested}`;
      missing.setAttribute('aria-label', `${missing.textContent}. ${missing.dataset.hint}`);
    };
    select.addEventListener('change', () => { picked = select.value; update(); });
    reminder.addEventListener('change', update);
    Object.values(inputs).forEach(input => input.addEventListener('input', update));
    return course => {
      picked = course?.release_source || null;
      update();
    };
  }

  window.DueDates = { BERKELEY, NO_RELEASE_DATE, moment, parts, format, fillZoneMenu, releaseSourceMenu };
})();
