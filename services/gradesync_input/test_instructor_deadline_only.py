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


def test_student_in_a_sheet_course_and_an_instructor_course_matches_both():
    deadlines = _deadlines("CS61A", "Homework 1", _due_in(2))
    deadlines.update(_deadlines("CS000-FA26", "Homework 1", _due_in(2)))
    rows = [{"course_code": "CS61A", "assignment_code": "Homework 1", "assignment_name": "Homework 1"}]
    lookup = build_assignment_lookup(rows, deadlines, instructor_codes={"CS000-FA26"})
    student = {"email": "s@berkeley.edu", "course_code": "CS61A",
               "course_codes": ["CS61A", "CS000-FA26"], "days_before_deadline": 2}

    for course in student["course_codes"]:
        payload = build_assignment_payload(
            student, "Homework 1", lookup, datetime.now(PROJECT_TZ), course_code=course)
        assert payload is not None and payload["course_code"] == course


class _Doc:
    def __init__(self, data):
        self._data = data

    def to_dict(self):
        return self._data


class _Db:
    def __init__(self, courses):
        self._courses = courses

    def collection(self, name):
        assert name == "instructor_courses"
        return self

    def stream(self):
        return [_Doc(course) for course in self._courses]


def test_archived_courses_are_not_reminded_about_and_restoring_brings_them_back():
    def catalog(archived):
        lookup = {"CS70-FA26": {"Lab 1": {"x": 1}}, "CS61A": {"Lab 1": {"x": 1}}}
        codes = db_fetch.load_archived_course_codes(_Db([
            {"course_code": "cs70-fa26", "archived": archived}, {"course_code": "DATA8"}, {"archived": True}]))
        db_fetch.drop_archived_courses(lookup, codes)
        return lookup

    assert catalog(True) == {"CS70-FA26": {}, "CS61A": {"Lab 1": {"x": 1}}}
    assert catalog(False)["CS70-FA26"] == {"Lab 1": {"x": 1}}


def _release_day_payload(features):
    from shared.courses import _instructor_courses, register_courses
    code = "CS000-FA26"
    register_courses({code: {
        "display_name": "CS 000", "categories": [{"id": "project", "name": "Project"}],
        "matchers": [{"category": "project", "match": "exact", "patterns": ["project 1"]}],
        "reminder_unmatched": "project", "features": features}})
    try:
        deadlines = db_fetch.load_deadlines_from_rows([{
            "course_code": code, "assignment_code": "Project 1", "assignment_name": "Project 1",
            "due": _due_in(9).isoformat(), "release": _due_in(0).isoformat()}])
        lookup = build_assignment_lookup([], deadlines, instructor_codes={code})
        student = {"email": "s@berkeley.edu", "course_code": code, "days_before_deadline": 2}
        return build_assignment_payload(student, "Project 1", lookup, datetime.now(PROJECT_TZ))
    finally:
        _instructor_courses.clear()


def test_release_reminders_follow_the_course_switch():
    assert _release_day_payload({"release_reminder": {"enabled": True}})["reason"] == "release"
    assert _release_day_payload({"release_reminder": {"enabled": False}}) is None
    assert _release_day_payload({}) is None


def test_messages_name_the_due_time_only_when_it_is_not_the_end_of_the_day():
    from datetime import timezone
    day = db_fetch.format_due_day
    assert day(datetime(2026, 10, 7, 23, 59, 59)) == "October 7"
    assert day(datetime(2026, 10, 7, 17, 0)) == "October 7 at 5:00 PM"
    assert day(datetime(2026, 10, 7, 0, 0)) == "October 7 at 12:00 AM"
    # bCourses dates are UTC: 06:59 on the 8th is 11:59 PM on the 7th in Berkeley.
    assert day(datetime(2026, 10, 8, 6, 59, tzinfo=timezone.utc)) == "October 7"


def _late_payload(release_in, notice_in, due_in=9):
    from shared.courses import _instructor_courses, register_courses
    code = "CS000-FA26"
    register_courses({code: {
        "display_name": "CS 000", "categories": [{"id": "project", "name": "Project"}],
        "matchers": [{"category": "project", "match": "exact", "patterns": ["project 1"]}],
        "reminder_unmatched": "project", "features": {"release_reminder": {"enabled": True}}}})
    try:
        deadlines = db_fetch.load_deadlines_from_rows([{
            "course_code": code, "assignment_code": "Project 1", "assignment_name": "Project 1",
            "due": _due_in(due_in).isoformat(), "release": _due_in(release_in).isoformat(),
            "release_notice": _due_in(notice_in).date().isoformat()}])
        lookup = build_assignment_lookup([], deadlines, instructor_codes={code})
        student = {"email": "s@berkeley.edu", "course_code": code, "days_before_deadline": 2}
        return build_assignment_payload(student, "Project 1", lookup, datetime.now(PROJECT_TZ))
    finally:
        _instructor_courses.clear()


def test_an_assignment_approved_after_its_release_is_announced_once_on_its_notice_day():
    late = _late_payload(release_in=-3, notice_in=0)
    assert late["reason"] == "release"
    assert "Newly released:" in db_fetch.compose_message({"first_name": "Ana"}, [late])
    assert _late_payload(release_in=-3, notice_in=-1) is None  # already announced
    assert _late_payload(release_in=0, notice_in=1) is None  # announced tomorrow instead
    assert _late_payload(release_in=-9, notice_in=0, due_in=-1) is None  # past due

    on_time = _late_payload(release_in=0, notice_in=0)
    assert "Releases today:" in db_fetch.compose_message({"first_name": "Ana"}, [on_time])


def test_a_course_time_zone_sets_the_day_and_the_time_in_messages():
    due = {"assignment_name": "Lab 1", "assignment_code": "Lab 1", "personal_deadline": datetime(2026, 10, 7, 20, 59, 59)}
    today = datetime(2026, 10, 5, 9, 0, tzinfo=PROJECT_TZ)
    message = lambda **extra: db_fetch.compose_message({"first_name": "Ana"}, [{**due, **extra}], today=today)
    assert "due in 2 days, on October 7 at 8:59 PM\n" in message()
    assert "due in 2 days, on October 7 at 8:59 PM" in message(time_zone="Not/AZone")
    assert "due in 2 days, on October 7 at 8:59 PM PDT\n" in message(time_zone="America/Los_Angeles")
    assert "due in 2 days, on October 7 at 11:59 PM EDT\n" in message(time_zone="America/New_York")


def test_reminder_days_are_counted_on_the_course_calendar():
    from shared.courses import _instructor_courses, register_courses
    code = "CS000-FA26"
    register_courses({code: {
        "display_name": "CS 000", "categories": [{"id": "project", "name": "Project"}],
        "matchers": [{"category": "project", "match": "exact", "patterns": ["project 1"]}],
        "reminder_unmatched": "project", "features": {}}})
    student = {"email": "s@berkeley.edu", "course_code": code, "days_before_deadline": 2}
    today = datetime(2026, 10, 5, 9, 0, tzinfo=PROJECT_TZ)

    def payload(**extra):
        # 11:59 PM on October 7 in Hawaii, which is already October 8 in Berkeley.
        deadlines = db_fetch.load_deadlines_from_rows([{
            "course_code": code, "assignment_code": "Project 1", "assignment_name": "Project 1",
            "due": "2026-10-08T02:59:59", "release": None, **extra}])
        return build_assignment_payload(
            student, "Project 1", build_assignment_lookup([], deadlines, instructor_codes={code}), today)

    try:
        assert payload() is None  # three days away in Berkeley
        hawaii = payload(time_zone="Pacific/Honolulu")
        assert hawaii["reason"] == "due"
        assert "due in 2 days, on October 7" in db_fetch.compose_message({"first_name": "Ana"}, [hawaii], today=today)
    finally:
        _instructor_courses.clear()
