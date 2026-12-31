// Names and email addresses that people type, paste or upload.

// No "/" or quotes: an email is also a Firestore document ID here.
const EMAIL = /^[^\s@/<>(),;:"[\]\\]+@[^\s@/<>(),;:"[\]\\]+\.[^\s@/<>(),;:"[\]\\.]{2,}$/;

/** The email in lowercase, or null if it can't be one. */
export function normalizeEmail(value) {
  const email = String(value ?? '').trim().toLowerCase();
  return email.length <= 254 && EMAIL.test(email) ? email : null;
}

/** A name on one line, at most 120 characters. */
export function cleanName(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
}

/**
 * The people in a request ([{ name, email }]), each email once, and how many were
 * left out because their email can't be one. Null when it isn't a list.
 */
export function readPeople(input) {
  if (!Array.isArray(input)) return null;
  const people = new Map();
  let invalid = 0;
  for (const person of input) {
    const email = normalizeEmail(person?.email);
    if (!email) {
      invalid += 1;
      continue;
    }
    const name = cleanName(person.name);
    if (!people.has(email) || (name && !people.get(email).name)) people.set(email, { email, name });
  }
  return { people: [...people.values()], invalid };
}
