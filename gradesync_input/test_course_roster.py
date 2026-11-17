from course_roster import students_from_csv, submissions_from_csv


def test_reads_name_and_email_columns():
    rows = [["Name", "SID", "Email", "Total Score"], ["Ana Lee", "1", "Ana@Berkeley.edu", "5"], ["No Email", "2", "", "0"]]
    assert students_from_csv(rows) == {"ana@berkeley.edu": {"name": "Ana Lee", "email": "Ana@Berkeley.edu"}}


def test_reads_split_first_and_last_names():
    rows = [["First Name", "Last Name", "SID", "Email"], ["Ana", "Lee", "1", "ana@berkeley.edu"]]
    assert students_from_csv(rows)["ana@berkeley.edu"]["name"] == "Ana Lee"


def test_export_without_email_column_gives_no_students():
    assert students_from_csv([["Name"], ["Ana"]]) == {}
    assert students_from_csv(None) == {}


def test_reads_each_students_submission_status():
    rows = [
        ["First Name", "Last Name", "SID", "Email", "Status", "Submission Time"],
        ["Ana", "Lee", "1", "Ana@berkeley.edu", "Ungraded", "2026-09-07 10:00:00 -0700"],
        ["Bo", "Kim", "", "bo@berkeley.edu", "Missing", ""],
    ]
    assert submissions_from_csv("201", rows) == [
        {"assignment_id": "201", "email": "Ana@berkeley.edu", "name": "Ana Lee", "sid": "1", "status": "Ungraded"},
        {"assignment_id": "201", "email": "bo@berkeley.edu", "name": "Bo Kim", "sid": None, "status": "Missing"},
    ]
    assert submissions_from_csv("201", [["Name", "Email"], ["Ana", "ana@berkeley.edu"]]) == []
