"""Per-course reminder settings ("Use the same settings for all my courses" unticked).

A student in two or more courses with sync_all_courses False uses
course_settings[course] for each course and course_settings["BCOURSES"] for
bCourses assignments. Everyone else, and any course without an entry, keeps
using the top-level settings exactly as before.
"""

from datetime import datetime

import db_fetch
from shared.submissions import build_submission_lookup

TODAY = datetime(2026, 7, 20, 9, 0, 0)
DUE_IN_1 = datetime(2026, 7, 21, 23, 59, 59)
DUE_IN_3 = datetime(2026, 7, 23, 23, 59, 59)
DUE_IN_5 = datetime(2026, 7, 25, 23, 59, 59)
EMAIL = "alice@berkeley.edu"


class Args:
    debug = False


def make_student(**overrides):
    student = {
        "email": EMAIL,
        "id": "stu1",
        "course_code": "CS61A",
        "course_codes": ["CS61A", "CS61C"],
        "days_before_deadline": 3,
        "email_pref": True,
    }
    student.update(overrides)
    return student


def entry(name, due, course):
    return {"assignment_name": name, "deadline": due, "release": None, "resources": [],
            "course_code": course}


def build(student, lookup):
    return db_fetch._build_reminder_for_student(
        student, lookup, build_submission_lookup([]), TODAY, "___no_target___", Args
    )


def names(reminder):
    return [] if reminder is None else [
        (a["course_code"], a["assignment_name"]) for a in reminder["assignments"]
    ]


# Lab 1 due in 5 days in both courses, Lab 2 due in 1 day in both.
LOOKUP = {
    "CS61A": {"Lab 1": entry("Lab 1", DUE_IN_5, "CS61A"), "Lab 2": entry("Lab 2", DUE_IN_1, "CS61A")},
    "CS61C": {"Lab 1": entry("Lab 1", DUE_IN_5, "CS61C"), "Lab 2": entry("Lab 2", DUE_IN_1, "CS61C")},
}

PER_COURSE = {
    "CS61A": {"days_before_deadline": 5},
    "CS61C": {"days_before_deadline": 1},
}


def test_each_course_uses_its_own_days_when_unsynced():
    student = make_student(sync_all_courses=False, course_settings=PER_COURSE)
    assert names(build(student, LOOKUP)) == [("CS61C", "Lab 2"), ("CS61A", "Lab 1")]


def test_synced_student_ignores_stored_per_course_settings():
    # sync_all_courses True (or missing): the top-level 3 days apply, so nothing is due.
    for flag in (True, None):
        student = make_student(course_settings=PER_COURSE)
        if flag is not None:
            student["sync_all_courses"] = flag
        assert build(student, LOOKUP) is None


def test_course_without_an_entry_falls_back_to_shared_settings():
    student = make_student(
        days_before_deadline=1,
        sync_all_courses=False,
        course_settings={"CS61A": {"days_before_deadline": 5}},
    )
    # 61A: its own 5 days (Lab 1). 61C: no entry, shared 1 day (Lab 2).
    assert names(build(student, LOOKUP)) == [("CS61C", "Lab 2"), ("CS61A", "Lab 1")]


def test_per_course_type_switches_and_extras():
    lookup = {
        "CS61A": {"Lab 1": entry("Lab 1", DUE_IN_3, "CS61A"), "Homework 1": entry("Homework 1", DUE_IN_3, "CS61A")},
        "CS61C": {"Lab 1": entry("Lab 1", DUE_IN_1, "CS61C"), "Homework 1": entry("Homework 1", DUE_IN_3, "CS61C")},
    }
    student = make_student(
        category_prefs={"lab": False},  # shared: labs off, ignored while unsynced
        sync_all_courses=False,
        course_settings={
            # Saved entries always hold every field (the save endpoint fills them in).
            "CS61A": {"days_before_deadline": 3,
                      "category_prefs": {"lab": True, "homework": False, "quiz": True, "project": True}},
            "CS61C": {"days_before_deadline": 3,
                      "category_prefs": {"lab": True, "homework": True, "project": True},
                      "extra_reminder_days": {"lab": [1]}, "main_reminder_off": ["homework"]},
        },
    )
    assert names(build(student, lookup)) == [("CS61C", "Lab 1"), ("CS61A", "Lab 1")]


def test_one_course_student_never_uses_per_course_settings():
    # The page only shows per-course settings with 2+ courses, so a student who
    # drops to one course goes back to the settings they can see.
    student = make_student(
        course_codes=["CS61A"],
        sync_all_courses=False,
        course_settings={"CS61A": {"days_before_deadline": 5}},
    )
    assert build(student, LOOKUP) is None  # shared 3 days: nothing due


def test_existing_students_unchanged():
    # No new fields at all: same result as before this change.
    student = make_student(days_before_deadline=1)
    assert names(build(student, LOOKUP)) == [("CS61A", "Lab 2"), ("CS61C", "Lab 2")]


def test_per_course_release_reminder():
    release_today = datetime(2026, 7, 20, 10, 0, 0)
    lookup = {
        "CS61A": {"Hog": {**entry("Hog", datetime(2026, 8, 10), "CS61A"), "release": release_today}},
        "CS61C": {"Project 1": {**entry("Project 1", datetime(2026, 8, 10), "CS61C"), "release": release_today}},
    }
    student = make_student(
        sync_all_courses=False,
        course_settings={"CS61A": {"release_reminder": False}, "CS61C": {"release_reminder": True}},
    )
    assert names(build(student, lookup)) == [("CS61C", "Project 1")]


# --- bCourses ----------------------------------------------------------------

class _FakeDoc:
    def __init__(self, data):
        self._data = data

    def to_dict(self):
        return self._data


class _FakeQuery:
    def __init__(self, docs):
        self._docs = docs

    def where(self, *_args, **_kwargs):
        return self

    def stream(self):
        return [_FakeDoc(d) for d in self._docs]


class _FakeDb:
    def __init__(self, docs):
        self._docs = docs

    def collection(self, _name):
        return _FakeQuery(self._docs)


def canvas_fires(student, days_out):
    due = datetime(2026, 7, 20 + days_out, 23, 59, 59)
    db = _FakeDb([{"email": EMAIL, "assignment_name": "Reading Response", "course_code": "ENG101",
                   "due": due.isoformat(), "submission_state": "unsubmitted"}])
    return db_fetch._build_canvas_reminder_for_student(db, student, TODAY, TODAY.date(), Args) is not None


def test_bcourses_uses_its_own_entry_when_unsynced():
    student = make_student(
        sync_all_courses=False,
        course_settings={"BCOURSES": {"days_before_deadline": 1, "extra_reminder_days": {"other": [5]}}},
    )
    assert canvas_fires(student, 1)
    assert canvas_fires(student, 5)
    assert not canvas_fires(student, 3), "shared 3 days no longer applies to bCourses"


def test_bcourses_uses_shared_settings_when_synced():
    student = make_student(course_settings={"BCOURSES": {"days_before_deadline": 1}})
    assert canvas_fires(student, 3)
    assert not canvas_fires(student, 1)
