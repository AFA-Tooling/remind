"""Behavior-preserving tests for courses.json categorization (CS61A)."""

from shared.courses import (
    BCOURSES_SETTINGS_KEY,
    categorize_assignment,
    default_category_prefs,
    default_course_code,
    merge_category_prefs,
    should_apply_project_early,
    student_course_codes,
    student_course_prefs,
    student_settings_for,
    uses_per_course_settings,
)

ALL_ON_61A = {"lab": True, "homework": True, "quiz": True, "project": True}
ALL_ON_61C = {"lab": True, "homework": True, "project": True}


def test_default_course_is_cs61a():
    assert default_course_code() == "CS61A"


def test_default_prefs_match_legacy_keys():
    assert default_category_prefs("CS61A") == {
        "lab": True,
        "homework": True,
        "quiz": True,
        "project": True,
    }


def test_ingest_skips_quiz_and_unknown():
    assert categorize_assignment("CS61A", "Quiz 1", mode="ingest") is None
    assert categorize_assignment("CS61A", "Test Autograder", mode="ingest") is None
    assert categorize_assignment("CS61A", "Lab 1", mode="ingest") == "Lab"
    assert categorize_assignment("CS61A", "Homework 5", mode="ingest") == "Homework"
    assert categorize_assignment("CS61A", "hw03", mode="ingest") == "Homework"
    assert categorize_assignment("CS61A", "Midterm 1", mode="ingest") == "Midterm"
    assert categorize_assignment("CS61A", "Hog", mode="ingest") == "Project"
    assert categorize_assignment("CS61A", "Hog Checkpoint", mode="ingest") == "Project"
    assert categorize_assignment("CS61A", "Scheme Challenge", mode="ingest") == "Project"


def test_reminder_categorizes_quiz_and_falls_back_to_project():
    assert categorize_assignment("CS61A", "Quiz 1", mode="reminder") == "Quiz"
    assert (
        categorize_assignment("CS61A", "Orientation Quiz (Optional)", mode="reminder")
        == "Quiz"
    )
    assert categorize_assignment("CS61A", "Mystery Thing", mode="reminder") == "Project"
    assert categorize_assignment("CS61A", "Lab 0", mode="reminder") == "Lab"


def test_project_early_excludes_checkpoints():
    assert should_apply_project_early("CS61A", "Project", "Hog")
    assert not should_apply_project_early("CS61A", "Project", "Hog Checkpoint")
    assert not should_apply_project_early("CS61A", "Homework", "Homework 5")
    assert not should_apply_project_early("CS61A", "Quiz", "Quiz 1")


# --- merge_category_prefs ---------------------------------------------------

def test_merge_keeps_known_prefs_drops_unknown_and_defaults_new_on():
    assert merge_category_prefs("CS61C", {"lab": False, "discussion": False}) == {
        "lab": False, "homework": True, "project": True,
    }


def test_merge_treats_missing_prefs_as_all_on():
    assert merge_category_prefs("CS61C", None) == ALL_ON_61C


# --- student_course_codes ---------------------------------------------------

def test_course_codes_legacy_single_course():
    assert student_course_codes({"course_code": "CS61A"}) == ["CS61A"]


def test_course_codes_new_list_normalized_and_deduped():
    student = {"course_codes": [" cs61a", "CS61A", "CS61C", ""], "course_code": "CS10"}
    assert student_course_codes(student) == ["CS61A", "CS61C"]


def test_course_codes_empty_when_no_course():
    assert student_course_codes({}) == []
    assert student_course_codes({"course_code": ""}) == []  # 209 such students in prod


def test_course_codes_empty_list_wins_over_stale_legacy_field():
    assert student_course_codes({"course_codes": [], "course_code": "CS61A"}) == []


# --- student_course_prefs ---------------------------------------------------

def test_prefs_for_the_students_own_course():
    student = {
        "course_code": "CS61A",
        "category_prefs": {"lab": False},
        "project_early_reminder": True,
        "release_reminder": False,
    }
    assert student_course_prefs(student, "CS61A") == {
        "category_prefs": {**ALL_ON_61A, "lab": False},
        "project_early_reminder": True,
        "release_reminder": False,
    }


def test_same_settings_apply_to_every_course():
    # One set of settings per student: turning labs off in the dashboard turns
    # them off in CS61C too, and the other switches carry over.
    student = {
        "course_code": "CS61A",
        "course_codes": ["CS61A", "CS61C"],
        "category_prefs": {"lab": False, "quiz": False},
        "project_early_reminder": True,
        "release_reminder": False,
    }
    assert student_course_prefs(student, "cs61c") == {
        "category_prefs": {**ALL_ON_61C, "lab": False},  # CS61C has no quiz category
        "project_early_reminder": True,
        "release_reminder": False,
    }


def test_prefs_missing_fields_follow_pipeline_defaults():
    # Release reminders are opt-out, early reminders opt-in, categories default on.
    assert student_course_prefs({}, "CS61C") == {
        "category_prefs": ALL_ON_61C,
        "project_early_reminder": False,
        "release_reminder": True,
    }


def test_instructor_created_courses_type_items_like_any_course():
    from shared.courses import (
        _instructor_courses,
        categorize_assignment,
        default_category_prefs,
        get_course,
        register_courses,
    )

    config = {
        "display_name": "CS 188",
        "categories": [
            {"id": "homework", "name": "Homework", "label": "Homework"},
            {"id": "project", "name": "Project", "label": "Projects"},
            {"id": "exam", "name": "Exam", "label": "Exams"},
        ],
        "matchers": [
            {"category": "homework", "match": "exact", "patterns": ["problem set 1"]},
            {"category": "project", "match": "exact", "patterns": ["robot arena"]},
            {"category": "exam", "match": "exact", "patterns": ["final exam"]},
        ],
        "ingest_unmatched": "skip",
        "reminder_unmatched": "homework",
        "features": {},
    }
    try:
        register_courses({"cs188": config})
        assert get_course("CS188") is config
        assert categorize_assignment("CS188", "Problem Set 1") == "Homework"
        assert categorize_assignment("CS188", "Robot Arena") == "Project"
        assert categorize_assignment("CS188", "Final Exam") == "Exam"
        assert default_category_prefs("CS188") == {"homework": True, "project": True, "exam": True}
        # courses.json always wins over a registered course with the same code.
        register_courses({"CS61A": config})
        assert get_course("CS61A")["display_name"] == "CS 61A"
    finally:
        _instructor_courses.clear()


def test_midterms_get_no_reminders_and_no_ui_row():
    from shared.courses import reminders_off_for_category, public_course_config
    for code in ("CS61A", "CS10"):
        assert reminders_off_for_category(code, "Midterm")
        assert not reminders_off_for_category(code, "Project")
        ids = [c["id"] for c in public_course_config(code)["categories"]]
        assert "midterm" not in ids, code
    # Still matched as Midterm (not reminder_unmatched -> Project).
    assert categorize_assignment("CS61A", "Midterm 1", mode="reminder") == "Midterm"
    assert categorize_assignment("CS10", "Midterm 1", mode="reminder") == "Midterm"


# --- per-course settings ------------------------------------------------------

TWO_COURSES = {"course_codes": ["CS61A", "CS61C"], "days_before_deadline": 3}


def test_per_course_settings_only_when_unsynced_with_two_or_more_courses():
    assert not uses_per_course_settings({**TWO_COURSES})
    assert not uses_per_course_settings({**TWO_COURSES, "sync_all_courses": True})
    assert uses_per_course_settings({**TWO_COURSES, "sync_all_courses": False})
    assert not uses_per_course_settings({"course_codes": ["CS61A"], "sync_all_courses": False})
    assert not uses_per_course_settings({"course_code": "CS61A", "sync_all_courses": False})


def test_student_settings_for_overlays_only_setting_fields():
    student = {**TWO_COURSES, "email": "a@b.edu", "sync_all_courses": False, "course_settings": {
        "CS61C": {"days_before_deadline": 1, "category_prefs": {"lab": False}, "email": "evil@x.com"},
    }}
    view = student_settings_for(student, "cs61c")
    assert view["days_before_deadline"] == 1
    assert view["category_prefs"] == {"lab": False}
    assert view["email"] == "a@b.edu", "only reminder settings can be overridden"
    assert student["days_before_deadline"] == 3, "the student doc itself is not changed"
    # No entry for 61A: the shared settings.
    assert student_settings_for(student, "CS61A") is student


def test_student_settings_for_bcourses_key():
    student = {**TWO_COURSES, "sync_all_courses": False,
               "course_settings": {BCOURSES_SETTINGS_KEY: {"days_before_deadline": 0}}}
    assert student_settings_for(student, BCOURSES_SETTINGS_KEY)["days_before_deadline"] == 0


def test_student_course_prefs_uses_per_course_settings():
    student = {**TWO_COURSES, "category_prefs": {"lab": False}, "sync_all_courses": False,
               "course_settings": {"CS61C": {"category_prefs": {"lab": True, "homework": False},
                                             "release_reminder": False}}}
    assert student_course_prefs(student, "CS61C") == {
        "category_prefs": {"lab": True, "homework": False, "project": True},
        "project_early_reminder": False,
        "release_reminder": False,
    }
    assert student_course_prefs(student, "CS61A")["category_prefs"]["lab"] is False


if __name__ == "__main__":
    import sys

    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    failures = 0
    for test in tests:
        try:
            test()
            print(f"PASS {test.__name__}")
        except AssertionError as exc:
            failures += 1
            print(f"FAIL {test.__name__}: {exc or 'assertion failed'}")
    print(f"\n{len(tests) - failures}/{len(tests)} passed")
    sys.exit(1 if failures else 0)
