// A course's time zone: when its deadlines are due and how they are shown. The
// instructor picks it in the course form; Berkeley's is the default.
// public/due-dates.js lists the same zones for the menu.
export const DEFAULT_TIME_ZONE = 'America/Los_Angeles';

export const TIME_ZONES = [
  'America/Los_Angeles', 'America/Denver', 'America/Phoenix', 'America/Chicago', 'America/New_York',
  'America/Anchorage', 'Pacific/Honolulu', 'America/Sao_Paulo', 'UTC', 'Europe/London', 'Europe/Paris',
  'Africa/Lagos', 'Asia/Dubai', 'Asia/Kolkata', 'Asia/Singapore', 'Asia/Shanghai', 'Asia/Tokyo',
  'Asia/Seoul', 'Australia/Sydney',
];

/** A submitted zone if it is one of the choices, else null. */
export function validTimeZone(value) {
  return TIME_ZONES.includes(value) ? value : null;
}

/** The time zone of a stored course. */
export function courseTimeZone(course) {
  return validTimeZone(course?.timezone) || DEFAULT_TIME_ZONE;
}

/** An assignment's own time zone when the instructor gave it one, else its course's. */
export function assignmentTimeZone(assignment, course) {
  return validTimeZone(assignment?.timezone) || courseTimeZone(course);
}

/** What a clock in a time zone shows at a moment: "2026-10-20T17:00:00". */
export function wallClock(moment, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(moment).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

/** The moment a clock in a time zone shows "2026-10-20T17:00:00". */
export function momentAt(wallTime, timeZone) {
  const wanted = Date.parse(`${wallTime}Z`);
  let moment = wanted;
  // The offset depends on the moment (daylight saving), so settle it in two steps.
  for (let i = 0; i < 2; i += 1) moment += wanted - Date.parse(`${wallClock(new Date(moment), timeZone)}Z`);
  return new Date(moment);
}
