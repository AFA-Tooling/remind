/**
 * Combines Gradescope and course-website assignments that describe the same deadline.
 * Gradescope wins on title/date/link; items match on kind + number ("Homework 3").
 * Combined items keep their sources in `merged_versions`; Gradescope's due date and time
 * win, and a disagreement about the day is flagged for the instructor.
 */

import { courseTimeZone, DEFAULT_TIME_ZONE } from '../../shared/timeZones.js';

const KINDS = [
  ['mini-midterm', 'mini[- ]?midterm'],
  ['midterm', 'midterm|mt'],
  ['homework', 'homework|hw'],
  ['discussion', 'discussion|disc'],
  ['lab', 'lab'],
  ['project', 'project|proj'],
  ['quiz', 'quiz'],
  ['problem set', 'problem[- ]?set|pset'],
  ['worksheet', 'worksheet'],
  ['assignment', 'assignment'],
  ['exam', 'exam'],
  ['postterm', 'post[- ]?term'],
  ['quest', 'quest'],
];
const KIND_WITH_NUMBER = new RegExp(
  `\\b(${KINDS.map(([, pattern]) => `(?:${pattern})`).join('|')})(\\s+part)?[\\s\\-#_]*0*(\\d+[a-z]?)\\b`,
  'i',
);
const QUALIFIER = /\b(checkpoint\s*\d*[a-z]?|part\s*\d+[a-z]?|retake|make-?up|design doc|proposal|milestone\s*\d*)\b/i;

function kindName(raw) {
  const found = KINDS.find(([, pattern]) => new RegExp(`^(?:${pattern})$`, 'i').test(raw));
  return found ? found[0] : raw.toLowerCase();
}

/** "Coding HW3: IntLists" -> "homework 3"; "Project 1 Checkpoint 2" -> "project 1 checkpoint 2". */
export function assignmentKey(title) {
  const text = String(title || '').replace(/\s+/g, ' ').trim();
  const match = KIND_WITH_NUMBER.exec(text);
  if (match) {
    const number = match[3].toLowerCase();
    const part = match[2] ? ' part' : '';
    const qualifier = QUALIFIER.exec(text.slice(match.index + match[0].length));
    return `${kindName(match[1])}${part} ${number}${qualifier ? ` ${qualifier[1].toLowerCase().replace(/\s+/g, ' ')}` : ''}`;
  }
  if (/\bfinal(\s+exam)?$/i.test(text) || /\bfinal exam\b/i.test(text)) return 'final exam';
  return null;
}

/** The word before a kind and number: "Computer Quiz 1" -> { kind: "quiz", number: "1", sort: "computer" }. */
function sortOf(title) {
  const text = String(title || '').replace(/\s+/g, ' ').trim();
  const match = KIND_WITH_NUMBER.exec(text);
  if (!match) return null;
  const before = /\b([a-z]{3,})[\s-]+$/i.exec(text.slice(0, match.index));
  return { kind: kindName(match[1]), number: match[3].toLowerCase(), sort: before ? before[1].toLowerCase() : null };
}

/**
 * What tells a course's assignments apart by title: assignmentKey, with the sort where the course counts
 * two apart. A "Computer Quiz 1" and a "Paper Quiz 1" that one source has on different days are two series,
 * so "Computer Quiz 2" and "Paper Quiz 2" are two assignments, even when both are due the same day.
 * `items` are lists of { title, due, source }.
 */
function keysFor(items, isOutsideTerm = () => false) {
  const daysOf = new Map(); // "website quiz 1" -> sort -> its due days
  for (const { title, due, source } of items) {
    const { kind, number, sort } = sortOf(title) || {};
    const day = due && !isOutsideTerm(due) ? dueDay(due) : null;
    if (!sort || !day) continue;
    const name = `${source || 'gradescope'} ${kind} ${number}`;
    if (!daysOf.has(name)) daysOf.set(name, { kind, sorts: new Map() });
    const { sorts } = daysOf.get(name);
    sorts.set(sort, (sorts.get(sort) || new Set()).add(day));
  }
  const apart = new Map(); // kind -> its sorts
  for (const { kind, sorts } of daysOf.values()) {
    for (const [sort, days] of sorts) {
      const isApart = [...sorts].some(([other, others]) => other !== sort && ![...days].some(day => others.has(day)));
      if (isApart) apart.set(kind, (apart.get(kind) || new Set()).add(sort));
    }
  }
  return title => {
    const key = assignmentKey(title);
    const { kind, sort } = (key && sortOf(title)) || {};
    const sorts = apart.get(kind);
    // "Quiz 1 (Computer)" is the "Computer Quiz 1" too.
    const own = sorts && (sorts.has(sort) ? sort : titleWords(title).find(word => sorts.has(word)));
    return own ? `${own} ${key}` : key;
  };
}

const PART_STOPWORDS = new Set(['the', 'a', 'an', 'of', 'in', 'on', 'for', 'and', 'to', 'with', 'part', 'gradescope', 'submission']);

/** A title's words, each in the singular: "Final Project Proposals" -> ["final", "project", "proposal"]. */
function titleWords(title) {
  return String(title || '').toLowerCase().split(/[^a-z0-9]+/)
    .map(word => (word.length > 3 ? word.replace(/([^s])s$/, '$1') : word))
    .filter(word => word && !PART_STOPWORDS.has(word));
}

/** What a title says after its kind and number: "Project 4: Artifact" -> ["artifact"], "HW3" -> []. */
function partWords(title) {
  const text = String(title || '');
  const match = KIND_WITH_NUMBER.exec(text);
  return match ? titleWords(text.slice(match.index + match[0].length)) : [];
}

/** Whether a title's part is the other's, or part of its name: "Project 4 Comments" in "Project 4 Peer Comments". */
function isPartOf(title, other) {
  const words = partWords(title);
  const others = partWords(other);
  return words.length > 0 && words.every(word => others.includes(word));
}

// A second chance at an assignment has a deadline of its own: "Project 1 RESUBMISSION: Wordle-lite".
const SECOND_CHANCE = /\b(re-?(?:submission|submit|do|take|grade|vision)|make-?up|correction)s?\b/i;

const TOPIC_QUALIFIER = /\b(checkpoint|milestone|part)\s*(\d*)\b/i;
const TOPIC_STOPWORDS = new Set(['project', 'proj', 'assignment', 'the', 'a', 'an', 'of']);

/** "Checkpoint" and "Checkpoint 1" name one part when the other side gives no number. */
function topicPart(text) {
  const match = TOPIC_QUALIFIER.exec(text);
  return match ? { kind: match[1].toLowerCase(), number: match[2] || '' } : null;
}

function samePart(a, b) {
  if (!a || !b) return !a && !b;
  return a.kind === b.kind && (a.number === b.number || !a.number || !b.number || (a.number === '1' && !b.number));
}

function topicWords(text) {
  return String(text || '').toLowerCase()
    .replace(TOPIC_QUALIFIER, ' ')
    .split(/[^a-z0-9]+/)
    .filter(word => word && !TOPIC_STOPWORDS.has(word))
    .join(' ');
}

/**
 * A Gradescope item named by its topic ("Hog", "Hog Checkpoint") and the website item
 * whose own page is that topic ("Project 1" linking to /projects/hog/) are one deadline
 * when the part (checkpoint or none) and the due day agree.
 */
function topicMatches(gradescopeItem, websiteItem) {
  if (assignmentKey(gradescopeItem.title)) return false; // numbered: matched by number
  let path;
  try {
    path = new URL(websiteItem.html_url || '').pathname;
  } catch {
    return false;
  }
  const segments = path.split('/').filter(Boolean);
  if (segments.length < 2) return false; // the course's own page, not the item's
  const slug = topicWords(segments[segments.length - 1].replace(/\.html?$/i, '').replace(/[-_]/g, ' '));
  const topic = topicWords(gradescopeItem.title);
  if (!slug || slug !== topic) return false;
  if (!samePart(topicPart(gradescopeItem.title), topicPart(websiteItem.title))) return false;
  const [gradescopeDay, websiteDay] = [dueDay(gradescopeItem.due), dueDay(websiteItem.due)];
  return Boolean(gradescopeDay && websiteDay && gradescopeDay === websiteDay);
}

let dayZone = DEFAULT_TIME_ZONE;

/** Runs `work` (not async) with days counted in this course's time zone. */
export function inCourseZone(course, work) {
  dayZone = courseTimeZone(course);
  try {
    return work();
  } finally {
    dayZone = DEFAULT_TIME_ZONE;
  }
}

/** The calendar day of a due date, in the course's time zone (see inCourseZone). */
export function dueDay(due) {
  if (!due) return null;
  const text = String(due);
  // A day alone, or a time without a zone, is already in the course's time zone.
  const local = /^(\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/.exec(text);
  if (local) return local[1];
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) {
    const dateOnly = /\d{4}-\d{2}-\d{2}/.exec(text);
    return dateOnly ? dateOnly[0] : null;
  }
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: dayZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(parsed);
}

function sourceIds(assignment) {
  const ids = Array.isArray(assignment.source_ids) && assignment.source_ids.length
    ? assignment.source_ids
    : [assignment.id];
  return ids.map(String);
}

/** Where the website reader found an item's dates: { page: "Syllabus", url, text: the words on that page }. */
export function dateSources(item) {
  const valid = source => source && typeof source.page === 'string' && source.page && typeof source.text === 'string' &&
    /^https?:\/\//i.test(source.url) && source.url.length <= 2048;
  return Object.fromEntries(['due_source', 'release_source'].filter(key => valid(item?.[key])).map(key => {
    const { page, url, text } = item[key];
    return [key, { page: page.slice(0, 60), url, text: text.slice(0, 400) }];
  }));
}

/** An item's release date, and the one the website reader suggests when it isn't certain. */
export function releaseFields(item) {
  return {
    ...(item.release ? { release: item.release } : {}),
    ...(item.release_suggestion ? { release_suggestion: item.release_suggestion } : {}),
  };
}

/** One spelling per address, so a link saved by an edit is still the link a sync found. */
export function linkKey(link) {
  try {
    return new URL(link).toString();
  } catch {
    return String(link || '');
  }
}

export function mergeResources(...lists) {
  const seen = new Set();
  const merged = [];
  for (const resource of lists.flat()) {
    if (!resource?.link || seen.has(linkKey(resource.link))) continue;
    seen.add(linkKey(resource.link));
    merged.push(resource);
  }
  return merged.slice(0, 20);
}

/** Adds links to a list, each at its place in the count: Lecture 9 goes before Lecture 10. */
export function addResources(current, added) {
  const count = resource => {
    const [, series, number] = /^(\D*[a-z]\D*)(\d+(?:\.\d+)*)/i.exec(resource.resource_name || '') || [];
    return { series: series?.trim().toLowerCase(), number };
  };
  const list = mergeResources(current);
  const merged = mergeResources(current, added);
  for (const resource of merged.slice(list.length)) {
    const { series, number } = count(resource);
    const sameSeries = other => series && count(other).series === series;
    const next = list.findIndex(other => sameSeries(other) &&
      count(other).number.localeCompare(number, 'en', { numeric: true }) > 0);
    const last = list.findLastIndex(sameSeries);
    list.splice(next >= 0 ? next : last >= 0 ? last + 1 : list.length, 0, resource);
  }
  return list;
}

/**
 * The resources a sync found that a published item lacks. An item that has a reading is not
 * offered another one each time the website changes; a link is told apart by its name.
 */
export function missingResources(item, found) {
  const slot = resource => {
    const type = String(resource.resource_type || 'Link').toLowerCase();
    return type === 'link' ? `link:${String(resource.resource_name || '').trim().toLowerCase()}` : type;
  };
  const current = Array.isArray(item.resources) ? item.resources : [];
  const known = new Set([
    ...current.map(resource => linkKey(resource.link)),
    ...(Array.isArray(item.dismissed_resources) ? item.dismissed_resources.map(linkKey) : []),
  ]);
  const slots = new Set(current.map(slot));
  return mergeResources(found).filter(resource => !known.has(linkKey(resource.link)) && !slots.has(slot(resource)));
}

/** What an edit of an item's resources leaves: a link taken out is not offered again. */
export function dismissedByEdit(item, resources) {
  const kept = new Set(resources.map(resource => linkKey(resource.link)));
  const removed = (Array.isArray(item.resources) ? item.resources : []).map(resource => linkKey(resource.link));
  const earlier = Array.isArray(item.dismissed_resources) ? item.dismissed_resources : [];
  return [...new Set([...earlier, ...removed])].filter(link => !kept.has(link)).slice(-200);
}

/**
 * Which Gradescope items (all sharing the website item's kind and number) a website item stands for.
 * `siblings` are the website's items of that kind and number, this one included: when it lists a
 * "Project 4 Artifact" and "Project 4 Peer Comments", each only takes what is its own.
 */
function matchingGradescope(websiteItem, sameNumber, siblings, isOutsideTerm) {
  const candidates = sameNumber.filter(item => SECOND_CHANCE.test(item.title) === SECOND_CHANCE.test(websiteItem.title));
  const isOthers = item => siblings.some(other => other !== websiteItem &&
    (isPartOf(other.title, item.title) || isPartOf(item.title, other.title)));
  const sameName = candidates.filter(item => isPartOf(websiteItem.title, item.title));
  const named = sameName.length ? sameName : candidates.filter(item => isPartOf(item.title, websiteItem.title) && !isOthers(item));
  const among = named.length ? named : candidates.filter(item => !isOthers(item));
  const websiteDay = dueDay(websiteItem.due);
  const sameDay = websiteDay ? among.filter(item => dueDay(item.due) === websiteDay) : [];
  if (sameDay.length) return sameDay;
  const partsOf = item => titleWords(item.title).sort().join(' ');
  if (!named.length && siblings.some(other => partsOf(other) !== partsOf(websiteItem))) return [];
  if (among.length === 1) return among; // Gradescope's date wins
  const days = new Set(among.map(item => (item.due && !isOutsideTerm(item.due) ? dueDay(item.due) : null)));
  return days.size === 1 ? among : []; // versions with one shared deadline
}

/**
 * The Gradescope item whose title has all the words of an unnumbered website item: "Project 5: Final
 * Project Proposal" for "Final Project Proposals". One due the same day, else the only one.
 */
function matchingByName(websiteItem, gradescope) {
  const words = titleWords(websiteItem.title);
  if (assignmentKey(websiteItem.title) || words.length < 2) return [];
  const extra = item => titleWords(item.title).filter(word => !words.includes(word) && !/^\d+$/.test(word)).length;
  const named = gradescope.filter(item => words.every(word => titleWords(item.title).includes(word)));
  const sameDay = named.filter(item => websiteItem.due && dueDay(item.due) === dueDay(websiteItem.due));
  const among = sameDay.length ? sameDay : named;
  const least = Math.min(...among.map(extra));
  const closest = among.filter(item => extra(item) === least);
  return closest.length === 1 && (sameDay.length || least === 0) ? closest : [];
}

/** Returns combined items, each with `source_ids` listing the source assignments it stands for. */
export function combineSourceAssignments(gradescopeAssignments = [], websiteAssignments = [], isOutsideTerm = () => false) {
  const gradescope = gradescopeAssignments.map(item => ({ ...item, source: item.source || 'gradescope' }));
  const keyOf = keysFor([...gradescope, ...websiteAssignments.map(item => ({ ...item, source: 'website' }))], isOutsideTerm);
  const plainOnDay = websiteItem => {
    const key = assignmentKey(websiteItem.title);
    const isThatDay = item => assignmentKey(item.title) === key && dueDay(item.due) === dueDay(websiteItem.due);
    if (!dueDay(websiteItem.due) || websiteAssignments.filter(isThatDay).length > 1) return [];
    return gradescope.filter(item => isThatDay(item) && keyOf(item.title) === key);
  };
  /** Gradescope's items with a website item's kind and number, of its own sort where the course counts sorts apart. */
  const sameNumberAs = websiteItem => {
    const [key, plain] = [keyOf(websiteItem.title), assignmentKey(websiteItem.title)];
    if (key === plain) return gradescope.filter(item => assignmentKey(item.title) === plain);
    const own = gradescope.filter(item => keyOf(item.title) === key);
    // Gradescope's "Quiz 1" is the website's "Paper Quiz 1" when that is the only Quiz 1 of the day.
    return own.length ? own : plainOnDay(websiteItem);
  };

  const siblingsOf = new Map(); // kind and number -> the website's items of it
  for (const item of websiteAssignments) {
    const key = keyOf(item.title);
    if (key) siblingsOf.set(key, [...(siblingsOf.get(key) || []), item]);
  }

  // Gradescope item id -> the combined item that now represents it.
  const representedBy = new Map();
  const combinedFrom = new Map(); // combined item -> the source items it stands for
  const results = [];
  const websiteOnly = [];

  for (const websiteItem of websiteAssignments) {
    const key = keyOf(websiteItem.title);
    let matches = key
      ? matchingGradescope(websiteItem, sameNumberAs(websiteItem), siblingsOf.get(key), isOutsideTerm)
      : matchingByName(websiteItem, gradescope);
    if (!matches.length) {
      const byTopic = gradescope.filter(item => topicMatches(item, websiteItem));
      if (byTopic.length === 1) matches = byTopic;
    }
    if (!matches.length) {
      websiteOnly.push(websiteItem);
      continue;
    }
    const existing = representedBy.get(String(matches[0].id));
    if (existing && matches.every(item => representedBy.get(String(item.id)) === existing)) {
      // Another website mention of an item already combined (for example an extension note).
      existing.source_ids = [...new Set([...existing.source_ids, ...sourceIds(websiteItem)])];
      existing.resources = mergeResources(existing.resources || [], websiteItem.resources || []);
      combinedFrom.get(existing).website.push(websiteItem);
      continue;
    }
    const primary = matches[0];
    const combined = matches.length === 1
      ? { ...primary }
      : {
        ...primary,
        // One deadline standing for every version: named like the website's generic item.
        title: websiteItem.title,
        combined_titles: matches.map(item => item.title),
      };
    combined.source = 'gradescope';
    // The website reader names the item's type; Gradescope only gives a title.
    const type = websiteItem.type || primary.type;
    if (type) combined.type = type;
    combined.source_ids = [...new Set([...matches.flatMap(sourceIds), ...sourceIds(websiteItem)])];
    combined.resources = mergeResources(
      ...matches.map(item => item.resources || []),
      websiteItem.resources || [],
    );
    for (const item of matches) representedBy.set(String(item.id), combined);
    combinedFrom.set(combined, { gradescope: matches, website: [websiteItem] });
    results.push(combined);
  }

  // When the sources disagree on the day, the item keeps Gradescope's date but is
  // flagged and lists every version, so the instructor confirms or changes it.
  for (const combined of results) {
    const { gradescope: fromGradescope, website } = combinedFrom.get(combined);
    const versions = [...fromGradescope, ...website].map(item => ({
      assignment_name: item.title,
      ...(item.type ? { type: item.type } : {}),
      due: item.due || null,
      ...releaseFields(item),
      ...dateSources(item),
      source: item.source || 'gradescope',
      html_url: item.html_url || '',
      resources: Array.isArray(item.resources) ? item.resources : [],
    }));
    // Every combined item lists what it was made from, so nothing is hidden.
    combined.merged_versions = versions;
    const dated = withTermDates(versions, isOutsideTerm);
    const days = new Set(dated.map(version => dueDay(version.due)).filter(Boolean));
    if (days.size > 1) {
      combined.due = gradescopeDue(dated);
      combined.review_reasons = [combined.due ? GRADESCOPE_DAY_NOTE : DIFFERENT_DAYS_NOTE];
    } else {
      // Gradescope's due time; the website's date only when Gradescope has none.
      combined.due = sharedDue(dated);
    }
    const release = releaseOf(versions, combined.due);
    if (release) combined.release = release;
    else delete combined.release;
  }

  // Gradescope items not combined with a website item, in Gradescope's order.
  const emitted = new Set(results);
  const ordered = [];
  for (const item of gradescope) {
    const combined = representedBy.get(String(item.id));
    if (combined) {
      if (emitted.has(combined)) {
        ordered.push(combined);
        emitted.delete(combined);
      }
    } else {
      ordered.push({ ...item, source_ids: sourceIds(item) });
    }
  }
  return [...ordered, ...websiteOnly];
}

/** Map of website item id -> ids of existing Gradescope items that already cover it. */
export function websiteItemsCoveredByGradescope(existing, websiteAssignments, isOutsideTerm = () => false) {
  const gradescope = existing
    .filter(item => (item.source || 'gradescope') === 'gradescope')
    .map(item => ({ id: item.assignment_id, title: item.assignment_name, due: item.due }));
  if (!gradescope.length) return new Map();
  const gradescopeIds = new Set(gradescope.map(item => String(item.id)));
  const websiteIds = new Set(websiteAssignments.map(item => String(item.id)));
  const combined = combineSourceAssignments(gradescope, websiteAssignments, isOutsideTerm);
  const covered = new Map();
  for (const item of combined) {
    // A disagreeing website date is not covered, so the instructor sees both dates.
    if (item.source !== 'gradescope' || (item.review_reasons || []).length) continue;
    const ids = (item.source_ids || []).map(String);
    const coveringIds = ids.filter(id => gradescopeIds.has(id));
    for (const id of ids) if (websiteIds.has(id)) covered.set(id, coveringIds);
  }
  return covered;
}

/** A stored item as one version of itself (the shape used in `merged_versions`). */
function storedVersion(item) {
  return {
    assignment_name: item.assignment_name,
    due: item.due || null,
    ...releaseFields(item),
    ...dateSources(item),
    source: item.source || 'gradescope',
    html_url: item.html_url || '',
    resources: Array.isArray(item.resources) ? item.resources : [],
  };
}

/** Fields to add the website as a source of a stored item, or null if not applicable. */
export function withWebsiteSource(stored, websiteVersions, websiteIds = []) {
  const versions = Array.isArray(stored.merged_versions) && stored.merged_versions.length
    ? stored.merged_versions
    : [storedVersion(stored)];
  if (versions.some(version => version.source === 'website')) return null;
  const storedDay = dueDay(stored.due);
  const agreeing = websiteVersions.filter(version => (
    version.source === 'website' && (!version.due || !storedDay || dueDay(version.due) === storedDay)
  ));
  if (!agreeing.length) return null;
  const dismissed = new Set(Array.isArray(stored.dismissed_resources) ? stored.dismissed_resources : []);
  const ids = Array.isArray(stored.source_ids) && stored.source_ids.length
    ? stored.source_ids.map(String)
    : [String(stored.assignment_id)];
  return {
    merged_versions: [...versions, ...agreeing],
    source_ids: [...new Set([...ids, ...websiteIds.map(String)])],
    resources: mergeResources(stored.resources || [], ...agreeing.map(version => version.resources || []))
      .filter(resource => !dismissed.has(linkKey(resource.link))),
  };
}

export const DIFFERENT_DAYS_NOTE = 'Versions are due on different days. Use Edit to choose the due date.';
export const GRADESCOPE_DAY_NOTE = 'Versions are due on different days. Gradescope’s due date is used. Use Edit to change it.';

/** The key of each of these stored items, or of any other title in their course. */
function storedKeys(items, isOutsideTerm) {
  const keyOf = keysFor(items.map(item => ({ title: item.assignment_name, due: item.due, source: item.source })), isOutsideTerm);
  return title => keyOf(title) || String(title || '').trim().toLowerCase();
}

/** "lab 2" -> "Lab 2"; "mini-midterm 1" -> "Mini-Midterm 1". */
function displayName(key) {
  return key.replace(/(^|[\s-])([a-z])/g, (_, before, letter) => before + letter.toUpperCase());
}

/** The versions an item stands for: its own merged versions, or itself. */
function versionsOf(item) {
  if (Array.isArray(item.merged_versions) && item.merged_versions.length) return item.merged_versions;
  return [{
    assignment_name: item.assignment_name,
    due: item.due || null,
    ...(item.timezone ? { timezone: item.timezone } : {}),
    ...releaseFields(item),
    ...dateSources(item),
    source: item.source || 'gradescope',
    html_url: item.html_url || '',
  }];
}

/**
 * When an item comes out: the day the course website lists it, else Gradescope's
 * release date. A website day on or after the due day can't be right and is skipped,
 * unless the website gives the work that one day for both: a lab due the day it is held.
 */
function releaseOf(versions, due) {
  const last = dueDay(due);
  const website = versions.find(version => version.source === 'website' && version.release &&
    (!last || dueDay(version.release) < last || (dueDay(version.release) === last && dueDay(version.due) === last)));
  const other = versions.find(version => version.source !== 'website' && version.release);
  return (website || other)?.release || null;
}

export const RELEASE_SOURCES = ['website', 'gradescope'];

/** Where a course's release dates come from: the instructor's choice while it is connected, else the source it has. */
export function releaseSource(course) {
  const connected = { website: course?.course_website_url, gradescope: course?.gradescope_course_id };
  if (connected[course?.release_source]) return course.release_source;
  return connected.website || !connected.gradescope ? 'website' : 'gradescope';
}

/**
 * An item with only the release date its course uses: the one from the chosen source, or
 * the one the instructor typed. Items keep every source's date, so the choice can change.
 * An item without one shows the website reader's suggestion, which is not a release date
 * until the instructor publishes the item with it or chooses "Use" on an item already
 * published (either saves it as one they typed).
 */
export function withCourseRelease(item, course) {
  const { release, release_suggestion: _suggestion, release_source: releasedAt, ...rest } = item;
  if (item.release_edited || item.source === 'instructor') return { ...rest, ...(release ? { release } : {}) };
  const fromWebsite = releaseSource(course) === 'website';
  const versions = versionsOf(item).filter(version => (version.source === 'website') === fromWebsite);
  const chosen = inCourseZone(course, () => releaseOf(versions, item.due));
  if (chosen) return { ...rest, release: chosen, ...(fromWebsite && releasedAt ? { release_source: releasedAt } : {}) };
  const due = inCourseZone(course, () => dueDay(item.due));
  const suggestion = versions.map(version => version.release_suggestion)
    .find(suggested => suggested && due && suggested.date < due);
  return { ...rest, ...(suggestion ? { release_suggestion: suggestion } : {}) };
}

/** The versions that say when an item is due: without placeholders ("2050-11-05") when another date is in the term. */
function withTermDates(versions, isOutsideTerm) {
  const inTerm = versions.filter(version => version.due && !isOutsideTerm(version.due));
  return inTerm.length ? inTerm : versions;
}

/** The due date all dated versions share (preferring Gradescope's time), or null if they disagree. */
function sharedDue(versions) {
  const dated = versions.filter(version => dueDay(version.due));
  if (!dated.length || new Set(dated.map(version => dueDay(version.due))).size > 1) return null;
  return (dated.find(version => (version.source || 'gradescope') === 'gradescope') || dated[0]).due;
}

/** Gradescope's due date when its versions agree on the day, whatever other sources say; else null. */
function gradescopeDue(versions) {
  return sharedDue(versions.filter(version => (version.source || 'gradescope') === 'gradescope'));
}

/**
 * The deadlines among review items of one kind and number, each as its items. "Lab 2: Code" and "Lab 2:
 * Conceptual" due the same day are versions of one. "Project 4 Artifact" (11/13) and "Project 4 Peer
 * Comments" (11/20) are two. The same name on two days is one whose sources disagree.
 */
function separateDeadlines(members, isOutsideTerm) {
  const dayOf = ({ item }) => (item.due && !isOutsideTerm(item.due) ? dueDay(item.due) : null);
  const nameOf = ({ item }) => partWords(item.assignment_name).sort().join(' ');
  const namesOf = group => new Set(group.map(nameOf).filter(Boolean));
  const sourcesOf = group => new Set(group.map(({ item }) => item.source || 'gradescope'));
  const again = members.filter(({ item }) => SECOND_CHANCE.test(item.assignment_name));
  const first = members.filter(member => !again.includes(member));
  if (again.length && first.some(({ item }) => item.due)) {
    return [first, again].flatMap(some => separateDeadlines(some, isOutsideTerm));
  }
  const byDay = new Map();
  for (const member of members) {
    const day = dayOf(member);
    if (day) byDay.set(day, [...(byDay.get(day) || []), member]);
  }
  if (byDay.size < 2) return [members];
  let groups = [];
  for (const group of byDay.values()) {
    const names = namesOf(group);
    const same = groups.filter(other => {
      const others = namesOf(other);
      return names.size ? [...names].some(name => others.has(name)) : !others.size;
    });
    groups = [...groups.filter(other => !same.includes(other)), [...same.flat(), ...group]];
  }
  // The website's "Homework 4" (10/5) and Gradescope's "HW4: Trees" (10/2) are one, on two days.
  if (groups.length === 2 && groups.some(group => !namesOf(group).size) &&
      ![...sourcesOf(groups[0])].some(source => sourcesOf(groups[1]).has(source))) groups = [groups.flat()];
  const undated = members.filter(member => !dayOf(member));
  const left = [];
  for (const member of undated) {
    const own = groups.find(group => namesOf(group).has(nameOf(member))) || (groups.length === 1 ? groups[0] : null);
    if (own) own.push(member);
    else left.push(member);
  }
  return [...groups, ...(left.length ? [left] : [])];
}

/** What the titles of several items start with: "Lab 2: Sorting" of "Lab 2: Sorting (Code)" and "... (Written)". */
function sharedStart(titles) {
  const [first, ...others] = titles.map(title => String(title).split(/\s+/));
  const count = first.findIndex((word, index) => others.some(words => words[index] !== word));
  return (count < 0 ? first : first.slice(0, count)).join(' ').replace(/[\s:(–—-]+$/, '');
}

/**
 * Merges review items that are versions of one deadline ("Lab 2: Code", "Lab 2: Conceptual") into "Lab 2".
 * Keeps the best member's ID (Gradescope, then in-term dated, then first); `removedIds` are the rest.
 * `published` are the course's other assignments, which also show what it counts apart.
 */
export function mergeDuplicateReviewItems(items, isOutsideTerm = () => false, published = []) {
  const keyOf = storedKeys([...items, ...published], isOutsideTerm);
  const byKey = new Map();
  items.forEach((item, index) => {
    const key = keyOf(item.assignment_name);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push({ item, index });
  });
  const groups = [...byKey].flatMap(([key, all]) => {
    const deadlines = separateDeadlines(all, isOutsideTerm);
    return deadlines.map(members => ({ key, members, others: all.filter(member => !members.includes(member)) }));
  });

  const merged = new Map(); // id of main item -> merged item
  const removedIds = [];
  const score = ({ item, index }) => [
    (item.source || 'gradescope') === 'gradescope' ? 0 : 1,
    item.due ? 0 : 1,
    item.due && isOutsideTerm(item.due) ? 1 : 0,
    index,
  ];
  const better = (a, b) => {
    const [x, y] = [score(a), score(b)];
    for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) return x[i] < y[i];
    return false;
  };
  // "Lab 2", or next to other deadlines of that number the name its versions share: "Project 4: Artifact".
  const nameFor = (key, members, others, main) => {
    if (!assignmentKey(main.assignment_name)) return main.assignment_name;
    const named = members.map(({ item }) => item.assignment_name).filter(title => partWords(title).length);
    if (!others.length || !named.length) return displayName(key);
    const isOne = new Set(named.map(title => partWords(title).sort().join(' '))).size === 1;
    const name = isOne ? named.sort((a, b) => a.length - b.length)[0] : sharedStart(named);
    return partWords(name).length ? name : displayName(key);
  };
  for (const { key, members, others } of groups) {
    if (members.length < 2) continue;
    const main = members.reduce((best, member) => (better(member, best) ? member : best)).item;
    const versions = members.flatMap(({ item }) => versionsOf(item));
    const dated = withTermDates(versions, isOutsideTerm);
    const due = sharedDue(dated) || gradescopeDue(dated);
    const days = [...new Set(dated.map(version => dueDay(version.due)).filter(Boolean))].sort();
    const reasons = [];
    if (days.length > 1) {
      reasons.push(due ? GRADESCOPE_DAY_NOTE : DIFFERENT_DAYS_NOTE);
    }
    const { combined_titles: _titles, ...rest } = main;
    merged.set(String(main.assignment_id), {
      ...rest,
      assignment_name: nameFor(key, members, others, main),
      due: due || null,
      ...(!main.release_edited && releaseOf(versions, due) ? { release: releaseOf(versions, due) } : {}),
      resources: mergeResources(...members.map(({ item }) => item.resources || [])),
      source_ids: [...new Set(members.flatMap(({ item }) => (
        Array.isArray(item.source_ids) && item.source_ids.length ? item.source_ids : [item.assignment_id]
      ).map(String)))],
      merged_versions: versions,
      review_reasons: reasons,
    });
    for (const { item } of members) {
      if (item !== main) removedIds.push(String(item.assignment_id));
    }
  }
  const removed = new Set(removedIds);
  return {
    items: items
      .filter(item => !removed.has(String(item.assignment_id)))
      .map(item => merged.get(String(item.assignment_id)) || item),
    mergedIds: [...merged.keys()],
    removedIds,
  };
}

/** Notes for review items named like an already-published assignment. */
export function publishedNameReasons(items, published = []) {
  const keyOf = storedKeys([...items, ...published]);
  const byKey = new Map();
  for (const item of published) {
    const key = keyOf(item.assignment_name);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(item);
  }
  // "Project 4 Peer Comments" is not the published "Project 4 Artifact", unless both are due the same day.
  const isSame = (item, other) => {
    const [words, others] = [item, other].map(({ assignment_name: title }) => partWords(title).sort().join(' '));
    return !words || !others || words === others || dueDay(item.due) === dueDay(other.due);
  };
  const reasons = new Map();
  for (const item of items) {
    const titles = [...new Set((byKey.get(keyOf(item.assignment_name)) || []).filter(other => isSame(item, other))
      .map(other => other.assignment_name))];
    if (!titles.length) continue;
    const quoted = titles.slice(0, 3).map(title => `“${title}”`).join(', ');
    reasons.set(String(item.assignment_id), [`Same name as ${quoted}${titles.length > 3 ? ', …' : ''}, already in this course`]);
  }
  return reasons;
}

const SEASON_CODES = { fa: 'Fall', sp: 'Spring', su: 'Summer', wi: 'Winter' };

/** Loose date range for a term ("Fall 2026" or a "/fa26/" URL), or null if unknown. */
export function termDateRange(term, websiteUrl = '') {
  let text = String(term || '');
  let year = Number(/\b(19|20)\d{2}\b/.exec(text)?.[0]) || null;
  if (!year) {
    const fromUrl = /(?:^|\/)(fa|sp|su|wi)(\d{2})(?:\/|$)/i.exec(String(websiteUrl || '').replace(/^https?:\/\/[^/]+/i, ''));
    if (fromUrl) {
      year = 2000 + Number(fromUrl[2]);
      text = `${SEASON_CODES[fromUrl[1].toLowerCase()]} ${year}`;
    }
  }
  if (!year) return null;
  const pad = n => String(n).padStart(2, '0');
  const day = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
  if (/\b(fall|autumn)\b/i.test(text)) return [day(year, 7, 15), day(year + 1, 1, 31)];
  if (/\bspring\b/i.test(text)) return [day(year - 1, 12, 15), day(year, 6, 15)];
  if (/\bsummer\b/i.test(text)) return [day(year, 5, 1), day(year, 9, 15)];
  if (/\bwinter\b/i.test(text)) return [day(year - 1, 11, 15), day(year, 3, 31)];
  return [day(year, 1, 1), day(year + 1, 1, 31)];
}

/** Returns a check for whether a due date falls outside the term. */
export function outsideTermChecker(term, websiteUrl = '') {
  const range = termDateRange(term, websiteUrl);
  return due => {
    const day = dueDay(due);
    return Boolean(range && day && (day < range[0] || day > range[1]));
  };
}
