"""Per-course config: categorization rules, UI categories, and feature flags.

Source of truth: services/shared/courses.json
"""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, List, Optional

COURSES_JSON = Path(__file__).resolve().parent / "courses.json"


@lru_cache(maxsize=1)
def load_courses_config() -> Dict[str, Any]:
    with open(COURSES_JSON, encoding="utf-8") as f:
        return json.load(f)


def default_course_code() -> str:
    return str(load_courses_config().get("default_course_code") or "CS61A")


def get_course(course_code: Optional[str]) -> Optional[Dict[str, Any]]:
    code = (course_code or "").strip().upper()
    if not code:
        return None
    courses = load_courses_config().get("courses") or {}
    return courses.get(code)


def list_course_codes() -> List[str]:
    return sorted((load_courses_config().get("courses") or {}).keys())


def _category_by_id(course: Dict[str, Any], category_id: str) -> Optional[Dict[str, Any]]:
    needle = (category_id or "").strip().lower()
    for cat in course.get("categories") or []:
        if str(cat.get("id") or "").lower() == needle:
            return cat
    return None


def category_name(course: Dict[str, Any], category_id: str) -> Optional[str]:
    cat = _category_by_id(course, category_id)
    if not cat:
        return None
    return cat.get("name") or str(cat.get("id") or "").capitalize()


def default_category_prefs(course_code: Optional[str] = None) -> Dict[str, bool]:
    """All categories enabled for a course (or the default course)."""
    course = get_course(course_code) or get_course(default_course_code()) or {}
    prefs: Dict[str, bool] = {}
    for cat in course.get("categories") or []:
        cat_id = str(cat.get("id") or "").strip().lower()
        if cat_id:
            prefs[cat_id] = True
    return prefs


def merge_category_prefs(course_code: Optional[str], existing: Any) -> Dict[str, bool]:
    """Saved prefs reshaped onto the course's category set (mirrors mergeCategoryPrefs in courses.js).

    Keys the course doesn't have are dropped; categories with no saved value are on.
    """
    saved = existing if isinstance(existing, dict) else {}
    return {cat_id: saved.get(cat_id) is not False for cat_id in default_category_prefs(course_code)}


# ---------------------------------------------------------------------------
# Reading a student's courses and their reminder settings.
#
# Student docs are moving from one course per student to several:
#
#   old shape:  course_code: "CS61A"
#   new shape:  course_codes: ["CS61A", "CS61C"]   (course_code is still kept,
#                                                  set to one of the courses)
#
# Reminder settings stay a single set per student (category_prefs,
# project_early_reminder, release_reminder at the top level of the doc) and
# apply to every course they're in. There is no per-course settings UI.
#
# Production holds the old shape until every student has synced, so readers go
# through these helpers, which accept both. Mirrored in src/shared/courses.js -
# keep the two in sync.
# ---------------------------------------------------------------------------


def _normalize_code(code: Any) -> str:
    return str(code or "").strip().upper()


def student_course_codes(student: Dict[str, Any]) -> List[str]:
    """Every course the student is enrolled in, normalized and de-duplicated.

    The new `course_codes` list wins whenever it exists, even if empty, so a
    stale legacy `course_code` can't re-enroll a student who was removed from
    every course. Without the list, falls back to the legacy single `course_code`.
    """
    codes = student.get("course_codes")
    if not isinstance(codes, list):
        codes = [student.get("course_code")]
    result: List[str] = []
    for code in codes:
        normalized = _normalize_code(code)
        if normalized and normalized not in result:
            result.append(normalized)
    return result


def student_course_prefs(student: Dict[str, Any], course_code: Optional[str]) -> Dict[str, Any]:
    """The student's reminder settings, applied to one of their courses.

    Every course uses the same settings. Category prefs are reshaped onto this
    course's categories: a category the student turned off stays off wherever
    it exists, and a category their settings don't mention is on. Release
    reminders are on unless explicitly False, early reminders only if True:
    the rules the reminder pipeline has always used.
    """
    code = _normalize_code(course_code)
    return {
        "category_prefs": merge_category_prefs(code, student.get("category_prefs")),
        "project_early_reminder": student.get("project_early_reminder") is True,
        "release_reminder": student.get("release_reminder") is not False,
    }


def _matcher_hits(name: str, matcher: Dict[str, Any]) -> bool:
    patterns = [str(p).lower() for p in (matcher.get("patterns") or []) if p]
    if not patterns:
        return False
    mode = str(matcher.get("match") or "prefix").lower()
    if mode == "contains":
        return any(p in name for p in patterns)
    if mode == "exact":
        return name in patterns
    # default: prefix
    return any(name.startswith(p) for p in patterns)


def categorize_assignment(
    course_code: Optional[str],
    *candidates: Optional[str],
    mode: str = "reminder",
) -> Optional[str]:
    """Map an assignment label to a category *name* (e.g. \"Lab\", \"Project\").

    mode=\"ingest\": used when syncing GradeSync sheet tabs. Matchers with
    ingest=false are skipped; unmatched returns None when ingest_unmatched is
    \"skip\" (so callers can drop unrecognized tabs).

    mode=\"reminder\": used by the daily reminder pipeline. Unmatched falls back
    to reminder_unmatched (CS61A → Project) so every deadline still has a
    category for prefs gating.
    """
    course = get_course(course_code) or get_course(default_course_code())
    if not course:
        return None

    for raw in candidates:
        if not raw:
            continue
        name = str(raw).strip().lower()
        if not name:
            continue
        for matcher in course.get("matchers") or []:
            if mode == "ingest" and matcher.get("ingest") is False:
                continue
            if not _matcher_hits(name, matcher):
                continue
            cat_id = str(matcher.get("category") or "").strip().lower()
            return category_name(course, cat_id) or cat_id.capitalize()

    unmatched_key = "ingest_unmatched" if mode == "ingest" else "reminder_unmatched"
    unmatched = course.get(unmatched_key)
    if unmatched is None or unmatched == "skip":
        return None
    return category_name(course, str(unmatched)) or str(unmatched).capitalize()


def reminders_off_for_category(course_code: Optional[str], category: Optional[str]) -> bool:
    """True for categories we never send reminders for (courses.json
    no_reminder_categories, e.g. midterms). They are still matched so they
    don't fall through to reminder_unmatched and get reminded as projects."""
    course = get_course(course_code) or get_course(default_course_code())
    if not course or not category:
        return False
    off = {str(c).strip().lower() for c in course.get("no_reminder_categories") or []}
    return str(category).strip().lower() in off


def should_apply_project_early(
    course_code: Optional[str],
    category_name_value: Optional[str],
    *label_parts: Optional[str],
) -> bool:
    """Whether the day-early project shift applies for this assignment."""
    course = get_course(course_code) or get_course(default_course_code())
    if not course:
        return False
    feature = (course.get("features") or {}).get("project_early_reminder") or {}
    if not feature.get("enabled"):
        return False
    expected = category_name(course, str(feature.get("category") or "project"))
    if not expected or category_name_value != expected:
        return False
    label = " ".join(str(p or "") for p in label_parts).lower()
    for needle in feature.get("exclude_contains") or []:
        if str(needle).lower() in label:
            return False
    return True


def public_course_config(course_code: Optional[str]) -> Optional[Dict[str, Any]]:
    """Subset of course config safe to send to the student dashboard."""
    course = get_course(course_code)
    if not course:
        return None
    features = course.get("features") or {}
    project_early = features.get("project_early_reminder") or {}
    release = features.get("release_reminder") or {}
    return {
        "course_code": (course_code or "").strip().upper(),
        "display_name": course.get("display_name") or course_code,
        "categories": [
            {
                "id": cat.get("id"),
                "label": cat.get("label") or cat.get("name") or cat.get("id"),
            }
            for cat in (course.get("categories") or [])
            if cat.get("id")
        ],
        "features": {
            "project_early_reminder": {
                "enabled": bool(project_early.get("enabled")),
                "ui_label": project_early.get("ui_label")
                or "Remind me a day earlier for projects",
            },
            "release_reminder": {
                "enabled": bool(release.get("enabled")),
                "ui_label": release.get("ui_label")
                or "Notify me when a new assignment is released",
            },
        },
    }
