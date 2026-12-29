"""The research study is over: the reminder job no longer filters by study access."""

import db_fetch


class _NoStudyReads:
    def collection(self, name):
        raise AssertionError(f"study records ({name}) should not be read while the gate is off")


def test_gate_is_off_and_keeps_every_reminder():
    assert db_fetch.STUDY_GATE_ENABLED is False
    reminders = [
        {"student": {"email": "never-consented@berkeley.edu"}, "assignments": []},
        {"student": {"email": "group2@berkeley.edu"}, "assignments": []},
    ]
    assert db_fetch.apply_study_gate(_NoStudyReads(), reminders) == reminders
