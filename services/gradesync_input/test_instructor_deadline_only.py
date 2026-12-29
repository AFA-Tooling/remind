"""Instructor-created courses get reminders for deadlines that have no resource row.

Publishing writes an assignment_resources row only for an assignment with a link,
so a link-less assignment in an instructor course used to be invisible to the job.
"""

from datetime import datetime, timedelta

import db_fetch
from db_fetch import PROJECT_TZ, build_assignment_lookup, build_assignment_payload


def _deadlines(course_code, name, due):
    return db_fetch.load_deadlines_from_rows(
        [{"course_code": course_code, "assignment_code": name, "assignment_name": name, "due": due.isoformat()}]
    )


def _due_in(days):
    return (datetime.now(PROJECT_TZ) + timedelta(days=days)).replace(tzinfo=None)


def test_instructor_course_deadline_without_resources_gets_an_entry():
    deadlines = _deadlines("CS000-FA26", "Test Assignment", _due_in(2))
    lookup = build_assignment_lookup([], deadlines, instructor_codes={"CS000-FA26"})

    entry = lookup["CS000-FA26"]["Test Assignment"]
    assert entry["resources"] == []
    assert entry["deadline"] is not None


def test_instructor_course_reminder_fires_on_days_before_deadline():
    deadlines = _deadlines("CS000-FA26", "Test Assignment", _due_in(2))
    lookup = build_assignment_lookup([], deadlines, instructor_codes={"CS000-FA26"})
    student = {"email": "s@berkeley.edu", "course_code": "CS000-FA26", "days_before_deadline": 2}

    payload = build_assignment_payload(student, "Test Assignment", lookup, datetime.now(PROJECT_TZ))
    assert payload is not None
    assert payload["assignment_name"] == "Test Assignment"


def test_courses_not_in_instructor_codes_are_unchanged():
    deadlines = _deadlines("CS61A", "Homework 1", _due_in(2))
    deadlines.update(_deadlines("OTHER-COURSE", "Lab 1", _due_in(2)))

    lookup = build_assignment_lookup([], deadlines, instructor_codes={"CS000-FA26"})
    assert lookup == {}


def test_no_instructor_codes_means_old_behavior():
    deadlines = _deadlines("CS000-FA26", "Test Assignment", _due_in(2))
    assert build_assignment_lookup([], deadlines) == {}


def test_existing_resource_entry_is_kept_and_not_duplicated():
    deadlines = _deadlines("CS000-FA26", "HW", _due_in(2))
    rows = [{"course_code": "CS000-FA26", "assignment_code": "HW", "assignment_name": "HW",
             "resource_type": "Link", "resource_name": "Spec", "link": "https://example.com"}]
    lookup = build_assignment_lookup(rows, deadlines, instructor_codes={"CS000-FA26"})

    assert list(lookup["CS000-FA26"]) == ["HW"]
    assert lookup["CS000-FA26"]["HW"]["resources"][0]["resource_name"] == "Spec"


def test_code_and_name_that_differ_make_one_entry():
    deadlines = db_fetch.load_deadlines_from_rows(
        [{"course_code": "CS000-FA26", "assignment_code": "hw1", "assignment_name": "Homework 1",
          "due": _due_in(2).isoformat()}]
    )
    lookup = build_assignment_lookup([], deadlines, instructor_codes={"CS000-FA26"})
    assert list(lookup["CS000-FA26"]) == ["hw1"]
