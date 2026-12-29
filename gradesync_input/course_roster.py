#!/usr/bin/env python3
"""Fetch a Gradescope course's students and submissions for the AutoRemind web app.

Usage: course_roster.py <course id> [<assignment id> ...]

Uses the shared Gradescope account and the same scores.csv export simple_sync.py
and GradeSync read (it lists every student on the course with Name or
First/Last Name, Email and Status). Prints JSON:
  {"course_id", "students": [{"name", "email"}],
   "submissions": [{"assignment_id", "email", "name", "sid", "status"}]}
Submissions are read for the assignment IDs given; Status is Gradescope's own
("Missing", "Ungraded", "Graded"), stored as GradeSync stores it.
"""

import json
import os
import re
import sys

from simple_sync import fetch_csv, get_assignments, gs_login

# A few exports are enough: each lists the whole roster, and reading several
# covers an assignment whose export Gradescope refuses.
MAX_EXPORTS = 3


def progress(message: str) -> None:
    print(f"[progress] {message}", file=sys.stderr, flush=True)


def _column(headers, name):
    return headers.index(name) if name in headers else None


def submissions_from_csv(assignment_id: str, rows) -> list:
    """One {"assignment_id", "email", "name", "sid", "status"} per student in a scores.csv."""
    if not rows or len(rows) < 2:
        return []
    headers = [h.strip().lower() for h in rows[0]]
    status_idx = _column(headers, "status")
    if status_idx is None:
        return []
    sid_idx = _column(headers, "sid")
    found = students_from_csv(rows)
    email_idx = headers.index("email")
    submissions = []
    for row in rows[1:]:
        email = row[email_idx].strip().lower() if email_idx < len(row) else ""
        student = found.get(email)
        if not student:
            continue
        status = row[status_idx].strip() if status_idx < len(row) else ""
        sid = row[sid_idx].strip() if sid_idx is not None and sid_idx < len(row) else ""
        submissions.append({
            "assignment_id": str(assignment_id),
            "email": student["email"],
            "name": student["name"],
            "sid": sid or None,
            "status": status or None,
        })
    return submissions


def students_from_csv(rows) -> dict:
    """email (lowercase) -> {"name", "email"} from one scores.csv."""
    if not rows or len(rows) < 2:
        return {}
    headers = [h.strip().lower() for h in rows[0]]
    if "email" not in headers:
        return {}
    email_idx = headers.index("email")
    name_idx = headers.index("name") if "name" in headers else None
    first_idx = headers.index("first name") if "first name" in headers else None
    last_idx = headers.index("last name") if "last name" in headers else None

    def cell(row, idx):
        return row[idx].strip() if idx is not None and idx < len(row) else ""

    students = {}
    for row in rows[1:]:
        email = cell(row, email_idx)
        if "@" not in email:
            continue
        name = cell(row, name_idx) or f"{cell(row, first_idx)} {cell(row, last_idx)}".strip()
        students[email.lower()] = {"name": name, "email": email}
    return students


def fetch_roster(course_id: str, assignment_ids=()) -> dict:
    if not re.fullmatch(r"\d{1,20}", course_id):
        raise RuntimeError("Enter a numeric Gradescope Course ID")
    email = os.environ.get("GRADESCOPE_EMAIL")
    password = os.environ.get("GRADESCOPE_PASSWORD")
    if not email or not password:
        raise RuntimeError(
            "GRADESCOPE_CONFIG_ERROR: Configure GRADESCOPE_EMAIL and "
            "GRADESCOPE_PASSWORD for this server."
        )

    progress("Signing in to Gradescope")
    session = gs_login(email, password)
    progress("Loading the course's students")
    assignments = get_assignments(session, course_id)

    students = {}
    submissions = []
    exports = 0
    course_ids = {str(a["id"]) for a in assignments}
    wanted = [str(i) for i in dict.fromkeys(assignment_ids) if str(i) in course_ids]
    # The assignments asked about first, for their submissions; then the newest
    # others (their exports include students who joined late) until a few rosters are read.
    order = wanted + [str(a["id"]) for a in reversed(assignments) if str(a["id"]) not in wanted]
    for index, assignment_id in enumerate(order):
        if index >= len(wanted) and exports >= MAX_EXPORTS:
            break
        if index < len(wanted):
            progress(f"Checking submissions ({index + 1} of {len(wanted)})")
        rows = fetch_csv(session, course_id, assignment_id)
        found = students_from_csv(rows)
        if not found:
            continue
        students.update(found)
        exports += 1
        if index < len(wanted):
            submissions.extend(submissions_from_csv(assignment_id, rows))

    if assignments and not exports:
        raise RuntimeError(
            "GRADESCOPE_ROSTER_ERROR: The shared Gradescope account can't download "
            "this course's scores. Add it to the course as a TA."
        )
    progress(f"Found {len(students)} student{'' if len(students) == 1 else 's'}")
    return {
        "course_id": course_id,
        "students": sorted(students.values(), key=lambda s: s["email"].lower()),
        "submissions": submissions,
    }


if __name__ == "__main__":
    try:
        print(json.dumps(fetch_roster(sys.argv[1], sys.argv[2:])))
    except Exception as error:
        print(str(error) or "Gradescope roster import failed", file=sys.stderr)
        sys.exit(1)
