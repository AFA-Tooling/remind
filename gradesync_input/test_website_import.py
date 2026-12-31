import io
import json
import re
import unittest
from datetime import date
from unittest.mock import patch

import requests

import website_import

from website_import import (
    CHECK_DUE_NOTE,
    PART_CHARS,
    READ_SYSTEM_PROMPT,
    SECOND_LOOK_SYSTEM_PROMPT,
    _NoTimeToWait,
    _PacedClient,
    _assert_public_host,
    _groq_request,
    _page_parts,
    fetch_course_page,
    fetch_page,
    import_course_website,
    page_lines,
    page_term,
    _is_exam,
    read_assignments,
)


class _ScriptedGroq:
    """Fake Groq client: each answer is a list of items, any JSON, or an Exception to raise."""

    def __init__(self, *answers, second=None):
        self.answers = list(answers)
        self.second = second or []  # the second look's answer
        self.requests = []
        self.second_looks = []
        self.chat = type("Chat", (), {"completions": self})()

    def create(self, **kwargs):
        if kwargs["messages"][0]["content"].startswith(SECOND_LOOK_SYSTEM_PROMPT):
            self.second_looks.append(kwargs["messages"][1]["content"])
            answer = self.second
        else:
            self.requests.append(kwargs)
            answer = self.answers.pop(0) if self.answers else []
        if isinstance(answer, Exception):
            raise answer
        content = json.dumps({"layout": "Rows are days.", "items": answer} if isinstance(answer, list) else answer)
        message = type("Message", (), {"content": content})()
        choice = type("Choice", (), {"message": message, "finish_reason": "stop"})()
        return type("Completion", (), {"choices": [choice]})()


class _FakeResponse:
    encoding = "utf-8"

    def __init__(self, body="", status_code=200, headers=None):
        self.body = body.encode()
        self.status_code = status_code
        self.headers = {"Content-Type": "text/html", **(headers or {})}

    def iter_content(self, chunk_size):
        yield self.body

    def raise_for_status(self):
        if self.status_code >= 400:
            response = requests.Response()
            response.status_code = self.status_code
            raise requests.HTTPError(response=response)

    def close(self):
        return None


class _FakeSession:
    trust_env = True

    def __init__(self, pages):
        self.pages = pages
        self.requested = []

    def get(self, url, **_kwargs):
        self.requested.append(url)
        return self.pages.get(url) or _FakeResponse(status_code=404)


def _read(html, client, term="Fall 2026", url="https://course.example.edu/fa26/", **limits):
    lines, links = page_lines(html, url)
    with patch("website_import._log"), patch("website_import._progress"):
        assignments, _listed = read_assignments(lines, links, url, term, client, limits.pop("sleep", lambda _s: None), **limits)
    return assignments


def _dues(assignments):
    return {a["title"]: a["due"] for a in assignments}


def _table(*rows, headings=""):
    cells = lambda row, tag: "".join(f"<{tag}>{cell}</{tag}>" for cell in row.split("|"))
    head = f"<tr>{cells(headings, 'th')}</tr>" if headings else ""
    return f"<html><body><main><table>{head}{''.join(f'<tr>{cells(row, chr(116) + chr(100))}</tr>' for row in rows)}</table></main></body></html>"


SCHEDULE_PAGE = """
<html><body><main>
  <table>
    <tr><td>Fri, Sep 18</td><td><strong class="label">Lecture 10</strong> <a href="/lectures/10/">Tree Recursion</a>
      <strong class="label">Homework 3</strong> <a href="/hw/hw03/">Recursion (due Thu 9/24)</a></td></tr>
  </table>
  <dl><dt>Fri Sep 25</dt><dd><strong class="label label-due">Homework 1 Part 2 due</strong></dd></dl>
  <p><a href="/hw/hw04" data-due="2026/10/08">HW4</a></p>
</main></body></html>
"""


class FetchTests(unittest.TestCase):
    def test_only_the_starting_page_is_requested(self):
        session = _FakeSession({
            "https://course.example.edu/": _FakeResponse(
                '<main><a href="/hw1">Homework 1</a><a href="https://other.example.edu/hw2">Homework 2</a></main>'
            ),
        })
        with patch("website_import._assert_public_host"):
            html, url = fetch_page("https://course.example.edu/", session=session, sleep=lambda _d: None)
        self.assertIn("Homework 1", html)
        self.assertEqual(url, "https://course.example.edu/")
        self.assertEqual(session.requested, ["https://course.example.edu/"])
        self.assertFalse(session.trust_env)

    def test_meta_refresh_pages_lead_to_the_course_page_on_the_same_site(self):
        session = _FakeSession({
            "https://cs61a.org/": _FakeResponse(
                '<html><head><meta http-equiv="refresh" content="0; url=/fa26/"></head></html>'
            ),
            "https://cs61a.org/fa26/": _FakeResponse("<main>Homework 1</main>"),
        })
        with patch("website_import._assert_public_host"), patch("website_import._log"):
            html, url = fetch_page("https://cs61a.org/", session=session, sleep=lambda _d: None)
        self.assertEqual(url, "https://cs61a.org/fa26/")
        self.assertIn("Homework 1", html)

        # A refresh to another site is not followed.
        session = _FakeSession({
            "https://course.example.edu/": _FakeResponse(
                "<meta http-equiv='refresh' content='0;URL=https://evil.example.com/'><p>Home</p>"
            ),
        })
        with patch("website_import._assert_public_host"):
            _html, url = fetch_page("https://course.example.edu/", session=session, sleep=lambda _d: None)
        self.assertEqual(url, "https://course.example.edu/")
        self.assertEqual(session.requested, ["https://course.example.edu/"])

    def course_page(self, url, pages, term="", today=None):
        session = _FakeSession({address: page if isinstance(page, _FakeResponse) else _FakeResponse(page) for address, page in pages.items()})
        with patch("website_import._assert_public_host"), patch("website_import._log"):
            return fetch_course_page(url, term, session=session, sleep=lambda _d: None, today=today)

    def test_the_course_address_may_lead_to_another_public_site(self):
        moved = {"https://cs168.example.io/": '<meta http-equiv="refresh" content="0;https://fa26.cs168.example.io/">',
                 "https://fa26.cs168.example.io/": "<p>Homework 1 due 9/8</p>"}
        self.assertEqual(self.course_page("https://cs168.example.io/", moved)[1], "https://fa26.cs168.example.io/")
        moved = {"https://courses.example.edu/344/": _FakeResponse(status_code=302, headers={"Location": "https://sites.example.edu/344/"}),
                 "https://sites.example.edu/344/": "<p>Homework 1 due 9/8</p>"}
        self.assertEqual(self.course_page("https://courses.example.edu/344/", moved)[1], "https://sites.example.edu/344/")
        # A page behind a sign-in is said to be one, instead of being read as an empty course.
        moved["https://sites.example.edu/344/"] = '<form>Username <input name="u"> <input type="password"></form>'
        with self.assertRaisesRegex(RuntimeError, "WEBSITE_FETCH_ERROR: This course website asks visitors to sign in"):
            self.course_page("https://courses.example.edu/344/", moved)

    def test_a_page_that_lists_the_terms_leads_to_the_courses_own(self):
        index = """<p><a href="/fa26/faq/">Fall 2026 Frequently Asked Questions</a></p>
          <ul><li><a href="/fa26/">Fall 2026</a></li><li><a href="/sp26/">Spring 2026</a></li><li><a href="/wi/">Winter 2026-2027</a></li></ul>"""
        pages = {"https://data.example.org/": index, "https://data.example.org/fa26/": "fall", "https://data.example.org/sp26/": "spring",
                 "https://data.example.org/wi/": "winter"}
        found = lambda term, today=None: self.course_page("https://data.example.org/", pages, term, today)[0]
        self.assertEqual([found("Fall 2026"), found("Spring 2026"), found("Winter 2027"), found("", date(2026, 9, 1))],
                         ["fall", "spring", "winter", "fall"])
        self.assertEqual(found("Fall 2030"), index)
        # A course page with links to its past terms stays the course page.
        pages["https://data.example.org/"] = index + "<p>Homework 1 due 9/8</p>"
        self.assertIn("Homework 1", found("Fall 2026"))

    def test_pages_without_a_charset_header_are_read_as_utf8_or_their_meta_charset(self):
        def page(body, content_type, encoding):
            response = _FakeResponse(headers={"Content-Type": content_type})
            response.body = body
            response.encoding = encoding  # what requests reports for this header
            return response

        cases = [
            # No charset in the header: requests says ISO-8859-1, but the page is UTF-8.
            (page("<p>Quest 10/28–10/30</p>".encode("utf-8"), "text/html", "ISO-8859-1"), "Quest 10/28–10/30"),
            # The page declares its own encoding.
            (page('<meta charset="windows-1252"><p>Lab “4”</p>'.encode("cp1252"), "text/html", "ISO-8859-1"),
             "Lab “4”"),
            # A charset in the header is trusted.
            (page("<p>Café</p>".encode("latin-1"), "text/html; charset=ISO-8859-1", "ISO-8859-1"), "Café"),
        ]
        for response, expected in cases:
            session = _FakeSession({"https://course.example.edu/": response})
            with patch("website_import._assert_public_host"):
                html, _url = fetch_page("https://course.example.edu/", session=session, sleep=lambda _d: None)
            self.assertIn(expected, html)

    def test_a_missing_starting_page_is_an_error(self):
        with patch("website_import._assert_public_host"):
            with self.assertRaisesRegex(RuntimeError, "starting course website URL returned HTTP 404"):
                fetch_page("https://course.example.edu/", session=_FakeSession({}), sleep=lambda _d: None)

    def test_public_host_validation_rejects_loopback_addresses(self):
        with self.assertRaisesRegex(ValueError, "public IP"):
            _assert_public_host("http://127.0.0.1/")


class PageLinesTests(unittest.TestCase):
    def test_rows_badges_links_and_site_due_markers_are_kept(self):
        lines, links = page_lines(SCHEDULE_PAGE, "https://course.example.edu/fa26/")
        self.assertEqual(lines, [
            "Fri, Sep 18 | «Lecture 10» [Tree Recursion] «Homework 3» [Recursion (due Thu 9/24) →hw3]",
            "Fri Sep 25",
            "«Homework 1 Part 2 due»",
            "{due 2026/10/08} [HW4]",
        ])
        self.assertEqual(links[0][1], ("Recursion (due Thu 9/24) →hw3", "https://course.example.edu/hw/hw03/"))

    def test_scripts_styles_and_attributes_are_dropped_and_rows_stay_whole(self):
        page = """<html><head><title>CS 1</title><style>p { color: red }</style></head><body>
          <nav><a href="/">Home</a></nav>
          <script>var due = "Homework 9 due 1/1";</script>
          <!-- Homework 8 -->
          <table class="schedule" style="width: 100%"><tr data-date="2026-09-21">
            <td style="width: 12%">Mon,
               Sep 21</td>
            <td><div class="item"><strong class="label label-lab">Lab 3</strong>
              <a href="/labs/lab03/" target="_blank">Lists &amp; Trees (due Wed 9/23)</a></div>
              <div class="item"><span class="label">Project 2</span><a href="/projects/cats/">CATS</a></div></td>
          </tr></table></body></html>"""
        lines, _links = page_lines(page, "https://course.example.edu/")
        self.assertEqual(lines, [
            "Mon, Sep 21 | «Lab 3» [Lists & Trees (due Wed 9/23) →lab3] «Project 2» [CATS]",
        ])

    def test_each_cell_says_its_column_and_a_date_over_several_rows_is_repeated(self):
        page = """<table>
          <thead><tr><th>Week</th><th>Date</th><th>Lecture</th><th>Homework</th></tr></thead>
          <tr><td rowspan="3">1</td><td rowspan="2">Wed 8/26</td><td>Intro</td><td></td></tr>
          <tr><td>Setup</td><td><a href="/hw/1">Homework 1</a></td></tr>
          <tr><td>Fri 8/28</td><td colspan="1">C</td><td>Homework 2</td></tr>
        </table>"""
        lines, _links = page_lines(page, "https://course.example.edu/")
        self.assertEqual(lines, [
            "Week | Date | Lecture | Homework",
            "Week: 1 | Date: Wed 8/26 | Lecture: Intro",
            "Date: Wed 8/26 | Lecture: Setup | Homework: [Homework 1]",
            "Date: Fri 8/28 | Lecture: C | Homework: Homework 2",
        ])

    def test_cells_styled_like_a_numbered_item_are_named_after_it(self):
        # Like cs162.org: each project's cells share a color (a class here), and only the
        # release names the project.
        page = """<table>
          <tr><td>Sat 09/12</td><td class="hw1"></td><td class="proj2"><a href="/proj1/">Release Project 1: User Programs</a></td></tr>
          <tr><td>Sun 09/20</td><td class="hw1">HW 1 Due</td><td class="proj2">Design Document Due</td></tr>
          <tr><td>Thu 10/08</td><td></td><td class="proj2">Code and Final Report Due</td></tr>
        </table>"""
        lines, _links = page_lines(page, "https://cs162.example.org/")
        self.assertEqual(lines[1:], [
            "Sun 09/20 | HW 1 Due | Project 1: Design Document Due", "Thu 10/08 | Project 1: Code and Final Report Due",
        ])

    def test_shaded_rows_and_the_days_of_a_calendar_do_not_name_their_cells(self):
        page = """<table>
          <tr class="odd"><td class="odd">Aug 27</td><td class="odd">Lecture 1</td><td class="odd">Lab 2 out</td></tr>
          <tr><td>Sep 1</td><td>Lecture 2</td><td></td></tr>
          <tr class="odd"><td class="odd">Sep 3</td><td class="odd">Lecture 3</td><td class="odd">Quiz</td></tr></table>"""
        self.assertEqual(page_lines(page, "https://x.edu/")[0], ["Aug 27 | Lecture 1 | Lab 2 out", "Sep 1 | Lecture 2", "Sep 3 | Lecture 3 | Quiz"])
        page = """<table><tr><td class="wk">Mon Feb 2 Lab 1 out</td><td>Tue Feb 3</td><td>Wed Feb 4</td></tr>
          <tr><td class="wk">Mon Feb 9 Naming</td><td>Tue Feb 10</td><td>Wed Feb 11</td></tr></table>"""
        self.assertIn("Mon Feb 9 Naming | Tue Feb 10", page_lines(page, "https://x.edu/")[0][1])

    def test_a_calendar_that_only_numbers_its_days_gets_dates(self):
        week = lambda *days: "<tr>" + "".join(f"<td>{day}</td>" for day in days) + "</tr>"
        head = "<tr>" + "".join(f"<th>{day}</th>" for day in ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday")) + "</tr>"
        page = (f"<h3>September</h3><table>{head}{week('28', '29', '30 Welcome', '01', '02 HW0 due')}</table>"
                f"<h3>October 2026</h3><table>{head}{week('05', '06', '07', '08', '09 HW1 due')}</table>")
        lines = page_lines(page, "https://x.edu/")[0]
        self.assertIn("Wednesday: Sep 30 Welcome | Thursday: Oct 1 | Friday: Oct 2 HW0 due", lines[2])
        self.assertIn("Friday: Oct 9 HW1 due", lines[5])
        self.assertEqual(_dues(_read(page, _ScriptedGroq([["Homework 0", "homework", "10/2", None, None]]))),
                         {"Homework 0": "2026-10-02", "Homework 1": "2026-10-09"})
        # A month that starts with the last days of the one before it.
        page = f"<h3>October</h3><table>{head}{week('28', '29', '30', '1', '2')}{week('5', '6', '7', '8', '9')}</table>"
        self.assertIn("Wednesday: Sep 30 | Thursday: Oct 1", page_lines(page, "https://x.edu/")[0][2])

    def test_dates_below_a_name_and_in_two_cells_are_read_with_it(self):
        page = """<h3>Homework 1</h3><p>Problems: <a href="/hw1.pdf">PDF</a></p><p>Release: Wed, Jan 7 – Due: Wed, Jan 14</p>
          <h3>P2 - Web Crawler</h3><p>Initial Submission by Thursday 2/12</p><h3>Midterm Exam</h3><p>Date/Time: Thursday, March 5th, 7PM</p>"""
        self.assertEqual(page_lines(page, "https://x.edu/")[0], [
            "Homework 1: Release: Wed, Jan 7 – Due: Wed, Jan 14", "Problems: [PDF →hw1]",
            "P2 - Web Crawler: Initial Submission by Thursday 2/12", "Midterm Exam: Date/Time: Thursday, March 5th, 7PM"])
        # Under dates as headings, the date below an exam is the next day's.
        page = "<h3>9 Nov</h3><p>Review</p><h3>10 Nov</h3><p>Midterm Exam</p><h3>11 Nov</h3><p>Trees</p><h3>12 Nov</h3><p>Graphs</p>"
        self.assertIn("Midterm Exam", page_lines(page, "https://x.edu/")[0])
        page = "<table><tr><th colspan=2>Date</th><th>Labs</th></tr><tr><td>Aug</td><td>27</td><td>L1 out</td></tr></table>"
        self.assertEqual(page_lines(page, "https://x.edu/")[0][1], "Date: Aug 27 | Labs: L1 out")

    def test_a_cell_that_spans_its_days_says_when_it_ends(self):
        day = lambda text, more="": f"<tr><td>{text}</td>{more}</tr>"
        page = "<table>" + "".join([
            day("Fri 10/23", '<td rowspan="4">Released <a href="/p1">Project 1</a> <b>Due by 11:59PM</b></td>'), day("Mon 10/26"),
            day("Wed 10/28"), day("Thu 10/29"), day("Fri 10/30", '<td rowspan="3">Released Project 2 <b>by 11:59pm PT</b></td>'),
            day("Mon 11/2"), day("Tue 11/3"), day("Wed 11/4", '<td rowspan="3">Open: Quiz 1</td>'), day("Thu 11/5"), day("Fri 11/6")]) + "</table>"
        lines = page_lines(page, "https://x.edu/")[0]
        self.assertEqual([lines[0], lines[4], lines[7]], [
            "Fri 10/23 | Released [Project 1] Due Thu 10/29 by 11:59PM", "Fri 10/30 | Released Project 2 due Tue 11/3 by 11:59pm PT",
            "Wed 11/4 | Open: Quiz 1 (until Fri 11/6)"])

    def test_the_website_decides_which_term_it_is_for(self):
        self.assertEqual(page_term("<title>Home | CS 61A Fall 2026</title>", "https://cs61a.org/"), "Fall 2026")
        self.assertEqual(page_term("<p>Spring 2027 and Spring 2027</p><p>Fall 2026</p>", "https://x.edu/"),
                         "Spring 2027")
        self.assertEqual(page_term("<title>Course</title>", "https://fa26.datastructur.es/"), "Fall 2026")
        self.assertIsNone(page_term("<title>Course</title>", "https://course.example.edu/"))

    def test_hidden_announcements_are_not_read(self):
        page = """
        <html><body><main>
          <div class="announcement" data-date="2026-11-18"><p>Midterm 2 Retakes 11/5-11/6 &amp; 11/9-11/10</p></div>
          <div class="announcement" style="display: none;"><div><p>Midterm 2 Retakes 11/5-11/6</p></div>
            <p>Quiz 1 is this Friday 9/4</p></div>
          <div class="week" style="display: none;"><p>Lab 1 due 9/2</p></div>
        </main></body></html>
        """
        lines, _links = page_lines(page, "https://cs61a.example.org/fa26/")
        # The visible announcement stays; a hidden schedule week is not an announcement and stays too.
        self.assertEqual(lines, ["Midterm 2 Retakes 11/5-11/6 & 11/9-11/10", "Lab 1 due 9/2"])


class ReadingTests(unittest.TestCase):
    """What the model answers, and what code then checks. Several cases are real misreadings."""

    def test_the_model_sees_the_whole_page_at_once_without_addresses(self):
        rows = [f"Mon 9/{day}|<a href='https://docs.example.com/{'x' * 200}'>Slides</a>|<a href='/hw/{day}'>Homework {day}</a> (due 10/{day})"
                for day in range(1, 29)]
        client = _ScriptedGroq([])
        _read(_table(*rows, headings="Date|Lecture|Homework"), client)
        self.assertEqual(len(client.requests), 1)
        request = client.requests[0]
        self.assertEqual(request["messages"][0]["content"], READ_SYSTEM_PROMPT)
        self.assertEqual(request["response_format"], {"type": "json_object"})
        page = request["messages"][1]["content"]
        self.assertIn("Date: Mon 9/28 | Lecture: [Slides] | Homework: [Homework 28] (due 10/28)", page)
        self.assertNotIn("https://docs", page)
        self.assertIn("course_dates: first 2026-07-15, last 2027-01-31", page)
        self.assertIn("names: Homework 1, Homework 2,", page)  # a checklist, so none is skipped

    def test_every_usual_spelling_of_a_month_is_a_date(self):
        for text in ("Sept 14th", "Sept. 14", "Sep 14", "September 14th", "Due Week of Sept 14th (Monday)", "9/14"):
            self.assertEqual(website_import._days_in(text, "Fall 2026"), ["2026-09-14"], text)

    def test_dates_with_the_day_first_or_a_stray_comma(self):
        for text in ("30 Sep", "Wed 30 September 2026", "due 30 Sep", "Due Wed Sep, 30"):
            self.assertEqual(website_import._days_in(text, "Fall 2026"), ["2026-09-30"], text)
        self.assertEqual(website_import._days_in("Homework 5 Oct 9", "Fall 2026"), ["2026-10-09"])
        self.assertEqual(website_import._days_in("Project 2 may be handed in on Section 12 Mar", "Spring 2026"), [])

    def test_out_and_in_labels_belong_to_the_name_after_them(self):
        page = _table("Lecture 1 (Fri 9/25): Bits|Out: assign0", "Lecture 6 (Mon 10/5): Strings|In: assign0 Out: assign1",
                      "Lecture 9 (Mon 10/12): Heap|In (Sun): assign1 Out: assign2", "Lecture 16 (Wed 10/28): x86|(Thursday) Midterm Exam",
                      "Lecture 17 (Fri 10/30): x86|Due: Assign 2 / Out: Assign 3")
        items = [[f"Assignment {n}", "homework", None, None, None] for n in range(4)] + [["Midterm Exam", "midterm", "10/28", None, None]]
        found = {a["title"]: (a["due"], a.get("release")) for a in _read(page, _ScriptedGroq(items))}
        self.assertEqual(found, {
            "Assignment 0": ("2026-10-05", "2026-09-25"), "Assignment 1": ("2026-10-11", "2026-10-05"),
            "Assignment 2": ("2026-10-30", "2026-10-12"), "Assignment 3": (None, "2026-10-30"), "Midterm Exam": ("2026-10-29", None)})

    def test_a_deadline_in_a_cell_of_its_own_belongs_to_the_rows_work(self):
        page = _table("Fri, Oct 2|Homework|HW1 - Processing|Due Thu, Oct 8", "Mon, Oct 12|Homework|Homework 2 (Pokemon)|Due Tue Oct, 20",
                      "Mon, Oct 19|LEC 11|Homework 3 due: <a href='/q'>Question</a>|")
        items = [[f"Homework {n}", "homework", None, None, None] for n in (1, 2, 3)]
        self.assertEqual(_dues(_read(page, _ScriptedGroq(items))), {
            "Homework 1": "2026-10-08", "Homework 2": "2026-10-20", "Homework 3": "2026-10-19"})

    def test_work_the_page_only_gives_a_code_is_found_by_it(self):
        page = _table("L0|C Programming|Aug 25|Sep 1", "L1|Data|Aug 27|Sep 8", "L5a|Malloc|Oct 8|Oct 27", headings="Lab|Name|Out|Due")
        items = [["Lab 0", "lab", "9/1", "8/25", None], ["Lab 1", "lab", "9/8", "8/27", None], ["Lab 5A", "lab", "10/27", "10/8", None]]
        found = _read(page, _ScriptedGroq(items))
        self.assertEqual([(a["title"], a["due"], a.get("release")) for a in found], [
            ("Lab 0", "2026-09-01", "2026-08-25"), ("Lab 1", "2026-09-08", "2026-08-27"), ("Lab 5A", "2026-10-27", "2026-10-08")])
        self.assertFalse(any("review_reasons" in a for a in found))
        # "Quiz 0" alone could be either of the two.
        page = _table("Fri 10/16|Open: CQ0, closes Fri 10/23", "Tue 10/27|Paper Quiz 0", headings="Date|Work")
        items = [["Computer Quiz 0", "quiz", "10/23", None, None], ["Paper Quiz 0", "quiz", "10/27", None, None]]
        self.assertEqual(_dues(_read(page, _ScriptedGroq(items))), {"Computer Quiz 0": "2026-10-23", "Paper Quiz 0": "2026-10-27"})

    # Two sorts of quizzes with one count each, on a page that is shaped like those of UW's CSE 121 to 123.
    TWO_SORTS = _table(
        "Thu 10/08|Released «P0» Ciphers, due Wed 10/21|", "Thu 10/22||Open <a href='/q'>«CQ0» Computer Quiz 0</a> Based On P0 Sign up (until Thu 10/29)",
        "Tue 11/03|«QUIZ 00» Paper Quiz 0|", "Thu 11/05||Open <a href='/q'>«CQ1» Computer Quiz 1</a> Based On P1 Sign up (until Thu 11/12)",
        "Tue 11/17|«QUIZ 01» Paper Quiz 1|", "Thu 11/19||Open <a href='/q'>«CQ2» Computer Quiz 2</a> Based On P2 Sign up (until Tue 12/01)",
        "Tue 12/01|«QUIZ 02» Paper Quiz 2|", headings="Date|Topic|Computer Quizzes",
    ).replace("</main>", "<p>Computer Quizzes and Paper Quizzes each have four problems.</p></main>")
    ALL_SIX = {"Computer Quiz 0": ("2026-10-29", "2026-10-22"), "Computer Quiz 1": ("2026-11-12", "2026-11-05"),
               "Computer Quiz 2": ("2026-12-01", "2026-11-19"), "Paper Quiz 0": ("2026-11-03", None),
               "Paper Quiz 1": ("2026-11-17", None), "Paper Quiz 2": ("2026-12-01", None)}

    def test_two_sorts_of_quizzes_that_share_numbers_are_all_listed(self):
        computer = [("10/29", "10/22"), ("11/12", "11/05"), ("12/01", "11/19")]
        paper = [("11/03", None), ("11/17", None), ("12/01", None)]
        ways = {
            "the site's names": ("Computer Quiz {}", None, "Paper Quiz {}", None),
            "the sort last": ("Quiz {} Computer", None, "Quiz {} (Paper)", None),
            "the sort as the topic": ("Quiz {}", "Computer", "Quiz {}", "Paper"),
            "codes and badges": ("CQ{}", None, "Quiz 0{}", None),
            "only numbers": ("Quiz {}", None, "Quiz {}", None),
        }
        for way, (one, one_topic, other, other_topic) in ways.items():
            with self.subTest(way):
                project = [["Project 0", None, "project", "10/21", "10/08", None]]
                items = [[one.format(n), one_topic, "quiz", due, out, None] for n, (due, out) in enumerate(computer)] \
                    + [[other.format(n), other_topic, "quiz", due, out, None] for n, (due, out) in enumerate(paper)]
                found = _read(self.TWO_SORTS, _ScriptedGroq(project + items))
                self.assertEqual({a["title"]: (a["due"], a.get("release")) for a in found},
                                 {"Project 0": ("2026-10-21", "2026-10-08"), **self.ALL_SIX})
                self.assertFalse(any("review_reasons" in a for a in found))
        # The opening day is not when it is due, and one left out both times is added.
        items = [["Computer Quiz 0", "quiz", "10/22", "10/22", None], ["Computer Quiz 1", "quiz", None, None, None], ["Paper Quiz 0", "quiz", "11/03", None, None]]
        self.assertEqual({a["title"]: (a["due"], a.get("release")) for a in _read(self.TWO_SORTS, _ScriptedGroq(items))}, self.ALL_SIX)

    def test_the_model_is_told_about_two_sorts_only_where_a_site_has_them(self):
        client = _ScriptedGroq([["Computer Quiz 0", "quiz", "10/29", "10/22", None]])
        _read(self.TWO_SORTS, client)
        asked = client.requests[0]["messages"][1]["content"]
        self.assertIn("names: Computer Quiz 0, Paper Quiz 0, Computer Quiz 1, ", asked)
        for request in (asked, client.second_looks[0]):
            self.assertIn('"Computer Quiz 1", "Paper Quiz 1"', request)
        # Two words that never share a number are one count, and the next site starts anew.
        page = _table("Mon 9/14|Coding HW2 due", "Mon 9/21|Theory HW3 due", "Mon 9/28|Coding HW4 due", headings="Date|Homework")
        client = _ScriptedGroq([["Homework 2", "homework", "9/14", None, None], ["Homework 3", "homework", "9/21", None, None], ["Homework 4", "homework", "9/28", None, None]])
        self.assertEqual(_dues(_read(page, client)), {"Homework 2": "2026-09-14", "Homework 3": "2026-09-21", "Homework 4": "2026-09-28"})
        self.assertNotIn("sorts:", client.requests[0]["messages"][1]["content"])

    def test_one_sort_never_gets_the_date_of_the_other(self):
        # The calendar has no Paper Quiz 3, whatever the model makes of the Computer Quiz 3.
        page = self.TWO_SORTS.replace("</table>", "<tr><td>Thu 12/03</td><td></td><td>Open «CQ3» Computer Quiz 3 (until Thu 12/10)</td></tr></table>")
        for due in ("12/10", "12/03", None):
            items = [["Computer Quiz 3", "quiz", "12/10", "12/03", None], ["Paper Quiz 3", "quiz", due, None, None]]
            self.assertEqual({a["title"]: (a["due"], a.get("release")) for a in _read(page, _ScriptedGroq(items))},
                             {**self.ALL_SIX, "Computer Quiz 3": ("2026-12-10", "2026-12-03"), "Paper Quiz 3": (None, None)})

    def test_a_quiz_that_stays_open_is_due_when_it_closes(self):
        page = _table("Mon 10/5|Quiz 1 opens, closes Fri 10/9", "Mon 10/12|Quiz 2 (available until Thu 10/15)", "Mon 10/19|Quiz 3, office hours until Tue 10/20",
                      "Mon 10/26|Quiz 4 opens (late submissions until Fri 10/30)", headings="Date|Quiz")
        items = [[f"Quiz {n}", "quiz", day, None, None] for n, day in ((1, "10/5"), (2, "10/12"), (3, "10/19"), (4, "10/26"))]
        self.assertEqual(_dues(_read(page, _ScriptedGroq(items))),
                         {"Quiz 1": "2026-10-09", "Quiz 2": "2026-10-15", "Quiz 3": "2026-10-19", "Quiz 4": "2026-10-26"})

    def test_lab_days_are_no_sorts_of_labs(self):
        page = _table("Mon 9/14|Monday Lab 1 due", "Tue 9/15|Tuesday Lab 1 due", "Mon 9/21|Monday Lab 2 due", "Tue 9/22|Tuesday Lab 2 due", headings="Date|Lab",
                      ).replace("</main>", "<p>Monday Labs and Tuesday Labs are the same.</p></main>")
        items = [["Lab 1", "lab", "9/15", None, None], ["Lab 2", "lab", "9/22", None, None]]
        self.assertEqual({a["title"] for a in _read(page, _ScriptedGroq(items))}, {"Lab 1", "Lab 2"})

    def test_quizzes_that_are_only_codes_in_their_own_column(self):
        page = _table("Fri 10/16||Open «CQ0» Based on P0 Closed Fri 10/23", "Tue 10/27|«QUIZ 00» Paper Quiz 0|",
                      "Fri 10/30||Open «CQ1» Based on P1 Closed Fri 11/06", "Tue 11/10|«QUIZ 01» Paper Quiz 1|", headings="Date|Topic|Computer Quizzes",
                      ).replace("</main>", "<p>Paper Quizzes are taken in section.</p></main>")
        # The model names only what it finds a name for.
        items = [["Quiz 00", "quiz", "10/27", None, None], ["Quiz 01", "quiz", "11/10", None, None]]
        self.assertEqual({a["title"]: (a["due"], a.get("release")) for a in _read(page, _ScriptedGroq(items))},
                         {"Paper Quiz 0": ("2026-10-27", None), "Paper Quiz 1": ("2026-11-10", None),
                          "Computer Quiz 0": ("2026-10-23", "2026-10-16"), "Computer Quiz 1": ("2026-11-06", "2026-10-30")})

    def test_a_written_due_date_beats_the_day_of_a_heading(self):
        page = _table("Thu 11/19|Released [P3 - Cornbear's Classifier], due Wed 12/02", "Wed 12/09|[P3 - Cornbear's Classifier due @ 11:59PM PT.]", headings="Date|Projects")
        right, wrong = ["Project 3", "project", "12/02", "11/19", None], ["Project 3", "project", "12/09", None, None]
        longer = ["Project 3 Cornbear's Classifier", "project", "12/09", None, None]
        for first, second in (([right], []), ([right], [longer]), ([right], [wrong]), ([right, wrong], []), ([wrong], [right]), ([longer], []), ([wrong], [])):
            with self.subTest(first=first, second=second):
                found = _read(page, _ScriptedGroq(first, second=second))
                self.assertEqual([(a["title"], a["due"], a.get("review_reasons")) for a in found], [("Project 3", "2026-12-02", None)])
        # A part with a day of its own stays.
        page = _table("Thu 9/10|Project 1 Checkpoint due", "Thu 9/17|Project 1 (due 9/17)", headings="Date|Projects")
        items = [["Project 1 Checkpoint", "project", "9/10", None, None], ["Project 1", "project", "9/17", None, None]]
        self.assertEqual(_dues(_read(page, _ScriptedGroq(items))), {"Project 1 Checkpoint": "2026-09-10", "Project 1": "2026-09-17"})

    def test_a_date_that_is_not_on_the_page_is_never_used(self):
        client = _ScriptedGroq([
            ["Homework 3", "homework", "9/24", "9/18", None],
            ["Homework 4", "homework", "12/1", None, None],
        ])
        assignments = _read(SCHEDULE_PAGE, client)
        self.assertEqual(_dues(assignments)["Homework 3"], "2026-09-24")
        self.assertIsNone(_dues(assignments)["Homework 4"])

    def test_dates_in_link_addresses_are_not_evidence(self):
        client = _ScriptedGroq([["Homework 3", "homework", "12/1", None, None]])
        self.assertEqual(_dues(_read('<p><a href="/2026/12/01/hw3/">Homework 3</a></p>', client)), {"Homework 3": None})

    def test_another_items_date_gives_way_to_the_one_the_page_states(self):
        page = _table("Mon 9/14|Lab 4 (due 9/16)|Homework 3 (due 9/24)", headings="Date|Lab|Homework")
        swapped = [["Lab 4", "lab", "9/24", "9/14", None], ["Homework 3", "homework", "9/24", "9/14", None]]
        fixed = _read(page, _ScriptedGroq(swapped))
        self.assertEqual(_dues(fixed), {"Lab 4": "2026-09-16", "Homework 3": "2026-09-24"})
        self.assertFalse(any("review_reasons" in a for a in fixed))

        # When the page states two, it is asked about again, and marked if that doesn't settle it.
        page = _table("Mon 9/14|Lab 4 (due 9/16)|Homework 3 (due 9/24)", "Mon 9/21|Lab 4 (due 9/23)|", headings="Date|Lab|Homework")
        client = _ScriptedGroq(swapped)
        stays = {a["title"]: a.get("review_reasons") for a in _read(page, client)}
        self.assertIn("[9/14] Lab: Lab 4 (due 9/16)", client.second_looks[0])
        self.assertEqual(stays, {"Lab 4": [CHECK_DUE_NOTE], "Homework 3": None})

    def test_the_second_look_never_changes_a_date_the_page_confirms(self):
        page = _table("Mon 9/14|Homework 3 (due 9/24)|", "Fri 10/2||MIDTERM 1", headings="Date|Homework|Exam")
        client = _ScriptedGroq([["Homework 3", "homework", "9/24", "9/14", None]],
                               second=[["Homework 3", "homework", "10/2", None, None], ["Midterm 1", "midterm", "10/2", None, None]])
        self.assertEqual(_dues(_read(page, client)), {"Homework 3": "2026-09-24", "Midterm 1": "2026-10-02"})

    def test_the_second_look_shows_only_the_cells_that_are_still_open(self):
        page = _table("Mon 10/19|Exam Prep: Worksheet|Midterm (7-9pm)|HW 2 (due 10/21)", headings="Date|Discussion|Lecture|Homework")
        client = _ScriptedGroq([["Homework 2", "homework", "10/21", "10/19", None]],
                               second=[["Midterm", "midterm", "10/19", None, None]])
        self.assertEqual(_dues(_read(page, client)), {"Homework 2": "2026-10-21", "Midterm": "2026-10-19"})
        self.assertEqual(client.second_looks[0].split("open:\n")[1], "[10/19] Lecture: Midterm (7-9pm)")

    def test_nothing_open_means_one_request_and_a_failed_second_look_is_not_an_error(self):
        page = _table("Mon 9/14|Homework 3 (due 9/24)", headings="Date|Homework")
        client = _ScriptedGroq([["Homework 3", "homework", "9/24", "9/14", None]])
        _read(page, client)
        self.assertEqual((len(client.requests), client.second_looks), (1, []))

        page = _table("Mon 9/14|Homework 3 (due 9/24)", "Fri 10/2|Midterm 1", headings="Date|Homework")
        for failure in (RuntimeError("Groq is down"), {"answer": "no list"}):
            client = _ScriptedGroq([["Homework 3", "homework", "9/24", "9/14", None]], second=failure)
            self.assertEqual(_dues(_read(page, client))["Homework 3"], "2026-09-24")
            self.assertEqual(len(client.second_looks), 1)

    def test_released_on_one_line_and_due_on_another_is_one_item(self):
        page = _table("Fri 9/4|Proj 1: Wordle Released", "Wed 9/9|Project 1 Party", "Wed 9/16|Proj 1 Due", headings="Date|Assignment")
        for answer in (
            [["Project 1", "project", "9/16", "9/4", None]],
            [["Proj 1", "project", None, "9/4", None], ["Project 1", "project", "9/16", None, None]],
        ):
            assignments = _read(page, _ScriptedGroq(answer))
            self.assertEqual([(a["title"], a["due"], a.get("release")) for a in assignments],
                             [("Project 1", "2026-09-16", "2026-09-04")])

    def test_an_exam_open_for_several_days_is_due_on_the_last(self):
        page = _table("Wed 10/28|<a href='/e2'>Midterm Part 1: 10/28-10/30</a> <b class='badge'>Due 10/30</b>",
                      "Mon 10/5|Midterm 2 (in the lab, Mon 10/5 - Fri 10/9)", "Fri 12/18|Final Exam", headings="Date|Exam")
        assignments = _read(page, _ScriptedGroq([
            ["Midterm Part 1", "midterm", "10/28", None, None], ["Midterm 2", "midterm", "10/5", None, None],
            ["Final Exam", "exam", "12/18", "12/18", None],
        ]))
        # It opens on the first of them. An exam of one day has no such day.
        self.assertEqual({a["title"]: (a.get("release"), a["due"]) for a in assignments}, {
            "Midterm Part 1": ("2026-10-28", "2026-10-30"), "Midterm 2": ("2026-10-05", "2026-10-09"), "Final Exam": (None, "2026-12-18")})
        self.assertFalse(any("review_reasons" in a for a in assignments))

    def test_an_exam_opens_on_the_first_day_the_page_has_it_open(self):
        for page, opens in {
            _table("Mon 9/28|Quiz 1 Window Opens", "Thu 10/1|Quiz 1 Window Closes", headings="Date|Exam"): "2026-09-28",
            "<p>Quiz 1 FROM Mon, Sept 28 TO Thu, Oct 1</p>": "2026-09-28",
            "<p>Take Quiz 1 on Monday 9/28, Tuesday 9/29, Wednesday 9/30, or Thursday 10/1.</p>": "2026-09-28",
            _table("Mon 9/21|<a href='/q'>Quiz 1</a> (due Thu Oct 1)", headings="Date|Exam"): "2026-09-21",
            # The days of its neighbors, of the review before it, and one day alone.
            "<p>Quiz 0 is open from Monday, 9/21 to Friday, 9/25. Quiz 1 is open from Wednesday, 9/30 to Thursday, 10/1.</p>": "2026-09-30",
            _table("Mon 9/28|Quiz 1 Review", "Thu 10/1|Quiz 1", headings="Date|Exam"): None,
            _table("Mon 9/28|Practice for Quiz 1 released", "Thu 10/1|Quiz 1", headings="Date|Exam"): None,
        }.items():
            with self.subTest(page[-90:]):
                found = {a["title"]: a for a in _read(page, _ScriptedGroq([["Quiz 1", "quiz", "10/1", None, None]]))}
                self.assertEqual((found["Quiz 1"]["due"], found["Quiz 1"].get("release")), ("2026-10-01", opens))

    def test_an_exam_left_without_its_day_takes_it_from_its_only_row(self):
        page = _table("Fri 11/13|Postterm 1 Review|", "Fri 11/20|No class|Proj 4 Due POSTTERM 1", headings="Date|Lecture|Exam")
        assignments = _read(page, _ScriptedGroq([
            ["Project 4", "project", "11/20", None, None], ["Postterm 1", "postterm", None, None, None],
        ]))
        self.assertEqual(_dues(assignments), {"Project 4": "2026-11-20", "Postterm 1": "2026-11-20"})

    def test_a_part_never_loses_its_name(self):
        page = _table("Mon 9/21|Project 2: Classify «A: Due 9/25» «B: Due 10/08»", "Fri 11/13|Proj 4 Artifact Due",
                      "Fri 11/20|Proj 4 Peer Comments Due", headings="Date|Project")
        assignments = _read(page, _ScriptedGroq([
            ["Project 2 A", "project", "9/25", "9/21", None], ["Project 2 Part B", "project", "10/8", "9/21", None],
            # Undated, next to its dated parts: those are the deadlines.
            ["Project 4", "project", None, None, None],
            ["Project 4 Artifact", "project", "11/13", None, None], ["Project 4 Peer Comments", "project", "11/20", None, None],
        ]))
        self.assertEqual(_dues(assignments), {
            "Project 2A": "2026-09-25", "Project 2B": "2026-10-08",
            "Project 4 Artifact": "2026-11-13", "Project 4 Peer Comments": "2026-11-20",
        })

    def test_a_project_with_only_a_dated_checkpoint_stays_on_the_list(self):
        page = "<p>Project 1</p><p>Project 1 Checkpoint due 9/10</p>"
        assignments = _read(page, _ScriptedGroq([
            ["Project 1", "project", None, None, None], ["Project 1 Checkpoint", "project", "9/10", None, None],
        ]))
        self.assertEqual(_dues(assignments), {"Project 1": None, "Project 1 Checkpoint": "2026-09-10"})

    def test_numbered_checkpoints_are_certain_when_the_page_gives_their_dates(self):
        page = _table("Fri 11/6|Project 4 Animator (due Wed 12/2; checkpoint 1 Thu 11/19; checkpoint 2 Tue 11/24)", headings="Date|Work")
        client = _ScriptedGroq([["Project 4", "project", "12/2", "11/6", None], ["Project 4 Checkpoint 1", "project", "11/19", "11/6", None],
                                ["Project 4 Checkpoint 2", "project", "11/24", "11/6", None]])
        assignments = _read(page, client)
        self.assertEqual(list(_dues(assignments).values()), ["2026-12-02", "2026-11-19", "2026-11-24"])
        self.assertFalse(any("review_reasons" in a for a in assignments))
        self.assertEqual(client.second_looks, [])

    def test_a_part_is_listed_once_however_its_name_is_punctuated(self):
        # As on CS 10, where the two answers of the model spelled it differently.
        page = _table("Final Project: Proposals|Friday, 10/30|Friday, 11/6", "Final Project|Friday, 10/30|Monday, 12/7", headings="Title|Release Date|Due Date")
        names = ("Final Project: Proposals", "Final Project Proposals", "Final Project - Proposal", "Final Project – Proposals", "Final Project (Proposals)")
        whole = ["Final Project", "project", "12/7", "10/30", None]
        for first in names:
            for second in names:
                client = _ScriptedGroq([whole, [first, "project", "11/6", "10/30", None]], second=[[second, "project", "11/6", "10/30", None]])
                self.assertEqual(_dues(_read(page, client)), {"Final Project": "2026-12-07", "Final Project Proposals": "2026-11-06"}, (first, second))
        self.assertEqual(website_import._same_spelling("Final Project: Snake Game"), "Final Project: Snake Game")

    def test_a_written_due_date_beats_the_day_of_an_announcement(self):
        # As on CS 10: the announcement of 12/4 says when the oral exams are.
        page = ("<h2>Friday, December 4</h2><p>Final Project Oral Exams will be occurring from 12/8-12/11 in Gateway B1040.</p>"
                "<table><tr><th>Title</th><th>Release Date</th><th>Due Date</th></tr>"
                "<tr><td>Final Project Proposals</td><td>10/30</td><td>Friday, 11/6</td></tr>"
                "<tr><td>Final Project Oral Exams</td><td>RRR Week 12/7-12/11</td><td>Friday, 12/11</td></tr></table>")
        for due in ("12/4", "12/7", "12/8", "12/11", None):
            items = [["Final Project Proposals", "project", "11/6", None, None], ["Final Project Oral Exams", "project", due, None, None]]
            self.assertEqual(_dues(_read(page, _ScriptedGroq(items))),
                             {"Final Project Proposals": "2026-11-06", "Final Project Oral Exams": "2026-12-11"}, due)

    def test_two_deadlines_with_one_name_are_named_apart_or_marked(self):
        page = _table("Sat 10/17|Project 2: Design Document Due", "Wed 11/4|Project 2: Code and Final Report Due", headings="Date|Project")
        same = [["Project 2", "project", "10/17", None, None], ["Project 2", "project", "11/4", None, None]]

        client = _ScriptedGroq(same, second=[["Project 2 Design Document", "project", "10/17", None, None]])
        self.assertEqual([(a["title"], a["due"]) for a in _read(page, client)],
                         [("Project 2", "2026-11-04"), ("Project 2 Design Document", "2026-10-17")])
        self.assertIn("same title: Project 2 (10/17, 11/4)", client.second_looks[0])

        # Without a second answer, the page's own words name them.
        self.assertEqual([(a["title"], a["due"], a.get("review_reasons")) for a in _read(page, _ScriptedGroq(same))],
                         [("Project 2 Design Document", "2026-10-17", None), ("Project 2 Code and Final Report", "2026-11-04", None)])

        # Nor is the first one "Project 2" when only the last one was given its name.
        half = [same[0], ["Project 2 Code and Final Report", "project", "11/4", None, None]]
        self.assertEqual([(a["title"], a["due"], a.get("review_reasons")) for a in _read(page, _ScriptedGroq(half))],
                         [("Project 2 Design Document", "2026-10-17", None), ("Project 2 Code and Final Report", "2026-11-04", None)])
        # The work itself, due last, keeps its name next to an earlier part.
        whole = _table("Sat 10/17|Project 2: Design Document Due", "Wed 11/4|Project 2 Due", headings="Date|Project")
        self.assertEqual([(a["title"], a["due"]) for a in _read(whole, _ScriptedGroq([["Project 2 Design Document", "project", "10/17", None, None], same[1]]))],
                         [("Project 2 Design Document", "2026-10-17"), ("Project 2", "2026-11-04")])

        page = _table("Sat 10/17|Project 2 Due", "Wed 11/4|Project 2 Due", headings="Date|Project")
        marked = _read(page, _ScriptedGroq(same))
        self.assertEqual([a.get("review_reasons") for a in marked], [[CHECK_DUE_NOTE]] * 2)

    def test_named_work_the_model_leaves_out_twice_is_added(self):
        page = _table("Wed 12/2|<a href='/lab8'>Lab 8 / Project 4: Caches</a> <b class='badge'>Due 12/14</b>",
                      "Mon 11/16|Lab 13: No lab", "Wed 11/18|<a href='/pm'>Practice Midterm 1</a>", headings="Date|Lab")
        assignments = _read(page, _ScriptedGroq([["Lab 8", "lab", "12/14", "12/2", None]]))
        self.assertEqual([(a["title"], a["due"], a.get("release"), a.get("review_reasons")) for a in assignments], [
            ("Lab 8", "2026-12-14", "2026-12-02", None), ("Project 4", "2026-12-14", "2026-12-02", None),  # the page states its date, so there is nothing to doubt
        ])

    def test_a_due_date_the_page_states_is_filled_in_when_the_model_leaves_it_out(self):
        page = _table("Wed 8/26|<b class='label'>Lab 0</b> <a href='/lab0'>Getting Started (due Wed 9/2)</a>",
                      "Fri 9/4|Project 1 (checkpoint due 9/10)", headings="Date|Work")
        client = _ScriptedGroq([["Lab 0", "lab", None, "8/26", None], ["Project 1", "project", None, "9/4", None]])
        assignments = _read(page, client)
        self.assertEqual(_dues(assignments)["Lab 0"], "2026-09-02")
        self.assertIsNone(_dues(assignments)["Project 1"])  # that is its checkpoint's date
        self.assertEqual([(a["title"], a["due"], bool(a.get("review_reasons"))) for a in assignments if a["title"] == "Lab 0"],
                         [("Lab 0", "2026-09-02", False)])

    def test_a_stated_deadline_the_model_folds_into_the_project_is_not_lost(self):
        page = _table("Wed 10/28|Proj 4 Research Document Due", "Fri 11/6|Final Project Proposals Due MIDTERM 3",
                      "Fri 11/20|Proj 4 Peer Comments Due POSTTERM 1", "Sat 11/21|Late submissions due", headings="Date|Assignment")
        client = _ScriptedGroq([
            ["Project 4", "project", "10/28", None, None], ["Midterm 3", "midterm", "11/6", None, None],
            ["Postterm 1", "postterm", "11/20", None, None],
        ])
        assignments = _read(page, client)
        # Another item due the same day doesn't hide them from the second look.
        self.assertIn("Final Project Proposals Due", client.second_looks[0])
        self.assertIn("Proj 4 Peer Comments Due", client.second_looks[0])
        self.assertEqual({a["title"]: (a["due"], bool(a.get("review_reasons"))) for a in assignments}, {
            "Project 4 Research Document": ("2026-10-28", False), "Midterm 3": ("2026-11-06", False),
            "Postterm 1": ("2026-11-20", False), "Final Project Proposals": ("2026-11-06", True),
            # The page states it of a project on the list, so it is as certain as the project.
            "Project 4 Peer Comments": ("2026-11-20", False),
        })

    def test_the_work_itself_is_listed_next_to_its_design_document(self):
        page = _table("Nov 18|Lab 4 Release", "Nov 25|Lab 4 DD Due", "Dec 7|Lab 4 Due", "Dec 11|Lab 4 DD Revision Due")
        found = _read(page, _ScriptedGroq([["Lab 4 DD", None, "lab", "11/25", "11/18", None], ["Lab 4 DD Revision", None, "lab", "12/11", None, None]]))
        self.assertEqual(_dues(found), {"Lab 4 DD": "2026-11-25", "Lab 4": "2026-12-07", "Lab 4 DD Revision": "2026-12-11"})
        self.assertTrue(all("review_reasons" not in a for a in found))

    def test_a_topic_that_stands_with_both_dates_names_no_part(self):
        # The site writes out two dates for one project; "Classifier" is no second one.
        page = _table("Thu 11/19|Released Project 3 Classifier, due Wed 12/02") + "<p>Project 3 - Classifier due 12/09.</p>"
        found = _read(page, _ScriptedGroq([["Project 3", "Classifier", "project", "12/2", "11/19", None], ["Project 3", "Classifier", "project", "12/9", None, None]]))
        self.assertEqual([(a["title"], a["due"], a.get("review_reasons")) for a in found], [
            ("Project 3", day, [CHECK_DUE_NOTE]) for day in ("2026-12-02", "2026-12-09")])

    def test_one_exam_or_project_under_a_name_only_the_model_or_an_old_exams_table_has(self):
        page = _table("Sep 30|Exam 1|", "Oct 12|Project Part 1 - Proposal|Due Tue Oct 27", "Nov 2|Project Part 2 (Data)|Due Tue Nov 17") + _table(
            "fa25|<a href='/1.pdf'>[pdf]</a>|<a href='/2.pdf'>[pdf]</a>", headings="Semester|Midterm 1|Midterm 2")
        items = [["Exam 1", None, "exam", "9/30", None, None], ["Midterm 1", None, "midterm", None, None, None], ["Midterm 2", None, "midterm", None, None, None],
                 ["Project Part 1", None, "project", "10/27", "10/12", None], ["Project Part 2", None, "project", "11/17", "11/2", None]]
        proposal = ["Project 1 Proposal", None, "project", "10/27", None, None]
        for client in (_ScriptedGroq([*items, proposal]), _ScriptedGroq(items, second={"items": [proposal]})):
            # Nothing says that there is no second midterm.
            self.assertEqual(sorted(_dues(_read(page, client))), ["Exam 1", "Midterm 2", "Project Part 1", "Project Part 2"])

    def test_work_that_is_only_assigned_that_day_is_not_due_then(self):
        page = _table("mar 3|LEC 7: Raft Assigned: <a href='/project'>Final Project</a>", "mar 6|DUE: <a href='/3b'>Lab 3B</a>")
        found = _read(page, _ScriptedGroq([["Final Project", None, "project", "3/3", None, None], ["Lab 3B", None, "lab", "3/6", None, None]]), term="Spring 2026")
        self.assertEqual([(a["title"], a.get("release"), a["due"]) for a in found], [("Final Project", "2026-03-03", None), ("Lab 3B", None, "2026-03-06")])

    def test_a_quote_shows_the_date_it_is_for(self):
        marked = lambda name, day: f'<a href="/{name}" data-due="{day}">Project 1{name}: Lists and their many tests</a>'
        page = _table(f"Wed Sep 9|Project 1: Lists (due Wed Sep 16) {marked('A', '2026/09/11')} / {marked('B', '2026/09/16')} 1A due Fri 9/11, 1B due Wed 9/16") \
            + '<p><a href="/hw4" data-due="2026/10/08">HW4</a></p>'
        items = [["Project 1A", None, "project", "9/11", "9/9", None], ["Project 1B", None, "project", "9/16", "9/9", None], ["HW 4", None, "homework", "10/8", None, None]]
        said = {a["title"]: a["due_source"]["text"] for a in _read(page, _ScriptedGroq(items))}
        self.assertIn("1A due Fri 9/11", said["Project 1A"])
        self.assertEqual(said["Homework 4"], "(due 10/8) HW4")  # its date is only in the page's code

    def test_a_date_says_where_it_is_when_its_line_words_the_name_differently(self):
        page = "<p>Fall 2026</p><p>Please fill out the CS188 course evaluations by Sunday, Dec 13 11:59 PM.</p>"
        found = _read(page, _ScriptedGroq([["Course Evaluation", None, "survey", "12/13", None, None]]))
        self.assertIn("course evaluations by Sunday, Dec 13", found[0]["due_source"]["text"])

    def test_a_deadline_after_other_work_in_the_cell_is_not_the_numbered_items(self):
        page = _table("Mon 9/28|<b class='label'>Lab 4</b> <a href='/lab4'>Lists (due Wed 9/30)</a> "
                      "<b class='label'>Contest</b> <a href='/c'>Strategy Contest (due Mon 10/12)</a>", headings="Date|Work")
        assignments = _read(page, _ScriptedGroq([["Lab 4", "lab", "9/30", "9/28", None], ["Strategy Contest", "other", "10/12", "9/28", None]]))
        self.assertEqual([(a["title"], a["due"], a.get("review_reasons")) for a in assignments],
                         [("Lab 4", "2026-09-30", None), ("Strategy Contest", "2026-10-12", None)])

    def test_a_second_deadline_the_page_states_is_kept_next_to_the_first(self):
        page = _table("Fri 10/30|Release HW5: Map Reduce", "Sat 11/7|Homework 5: RPC Lab Deadline", "Fri 11/20|HW 5 Due",
                      headings="Date|Homework")
        client = _ScriptedGroq([["Homework 5", "homework", "11/7", "10/30", None]],
                               second=[["Homework 5", "homework", "11/20", "10/30", None]])
        self.assertEqual([(a["title"], a["due"], a.get("review_reasons")) for a in _read(page, client)],
                         [("Homework 5 RPC Lab", "2026-11-07", None), ("Homework 5", "2026-11-20", None)])
        # When the second look says nothing, the instructor is asked to check instead.
        self.assertEqual([(a["due"], a.get("review_reasons")) for a in
                          _read(page, _ScriptedGroq([["Homework 5", "homework", "11/7", "10/30", None]]))],
                         [("2026-11-07", [CHECK_DUE_NOTE])])

    def test_the_day_work_is_released_is_not_taken_for_its_due_date(self):
        page = _table("Fri 10/30|Release HW5: Map Reduce", "Fri 11/20|HW 5 Due", headings="Date|Homework")
        assignment = _read(page, _ScriptedGroq([["Homework 5", "homework", "10/30", None, None]]))[0]
        self.assertEqual((assignment["due"], assignment["release"], assignment.get("review_reasons")), ("2026-11-20", "2026-10-30", None))

    def test_a_row_that_only_lists_work_gives_no_due_date(self):
        page = _table("Tue 9/8|Trees|<a href='/hw2'>HW 2</a>", "Tue 9/15|Heaps|<a href='/hw3'>HW 3</a> due", "Thu 9/17|Quiz 1|", headings="Date|Lecture|Homework")
        items = [["Homework 2", None, "homework", "9/8", None, None], ["Homework 3", None, "homework", "9/15", None, None], ["Quiz 1", None, "quiz", "9/17", None, None]]
        found = {a["title"]: (a["due"], a.get("release")) for a in _read(page, _ScriptedGroq(items))}
        self.assertEqual(found, {"Homework 2": (None, "2026-09-08"), "Homework 3": ("2026-09-15", None), "Quiz 1": ("2026-09-17", None)})
        # Unless the site says that its rows are the due dates.
        for sentence in ("All assignments are due at 11:59 PM on the day listed on the schedule.", "Homework is due on the listed date."):
            with self.subTest(sentence):
                self.assertEqual(_dues(_read(f"<p>{sentence}</p>{page}", _ScriptedGroq(items)))["Homework 2"], "2026-09-08")

    def test_out_and_in_columns_are_not_mixed_up(self):
        page = _table("Fri 9/25|Out: assign0", "Mon 10/5|In: assign0 Out: assign1", "Mon 10/12|In: assign1", "Wed 10/28|(Thursday) Midterm Exam 7 PM",
                      headings="Day|Assignments")
        found = _read(page, _ScriptedGroq([["Assignment 0", None, "homework", "10/5", "9/25", None], ["Assignment 1", None, "homework", "10/5", None, None],
                                           ["Midterm 1", None, "midterm", "10/28", None, None]]))
        self.assertEqual([(a["title"], a["due"], a.get("release")) for a in found], [
            ("Assignment 0", "2026-10-05", "2026-09-25"), ("Assignment 1", "2026-10-12", "2026-10-05"), ("Midterm", "2026-10-29", None)])

    def test_the_pages_one_deadline_beats_a_day_it_does_not_have_the_work_on(self):
        page = _table("Mon 10/26|Locks|homework 13 due", "Mon 11/2|Networking|homework 14 due", headings="Date|Lecture|Preparation")
        found = _read(page, _ScriptedGroq([["Homework 13", None, "homework", "11/2", None, None], ["Homework 14", None, "homework", "11/2", None, None]]))
        self.assertEqual(_dues(found), {"Homework 13": "2026-10-26", "Homework 14": "2026-11-02"})

    def test_names_split_over_cells_and_codes_under_their_heading(self):
        lines, _links = page_lines(_table("Mon 10/12|Project|Part 1 - Proposal|Due Tue 10/27"), "https://course.example.edu/")
        self.assertEqual(lines, ["Mon 10/12 | Project Part 1 - Proposal | Due Tue 10/27"])
        page = _table("W1|Bits|Aug 28|Sep 2", "W2|Machine code|Sep 4|Sep 9", headings="Written|Topic|Out|Due")
        self.assertIn("Written: Written 1 | Topic: Bits | Out: Aug 28 | Due: Sep 2", page_lines(page, "https://course.example.edu/")[0])
        page = _table("L5a|Malloc|Oct 8|Oct 27", headings="Labs|Topic|Out|Due")
        found = _read(page, _ScriptedGroq([["Lab 5a", None, "lab", "10/27", "10/8", None]]))
        self.assertEqual([(a["title"], a["due"], a["release"]) for a in found], [("Lab 5A", "2026-10-27", "2026-10-08")])

    def test_a_number_the_page_does_not_give_a_project_is_left_out(self):
        page = _table("Mon 10/12|Project|Part 1 - Proposal|Due Tue 10/27", "Fri 10/30|Project|Part 2 (EDA)|Due Tue 11/17")
        found = _read(page, _ScriptedGroq([["Project 1 Part 1", "Proposal", "project", "10/27", "10/12", None],
                                           ["Project 1 Part 2", "EDA", "project", "11/17", "10/30", None]]))
        self.assertEqual([(a["title"], a["due"], a["release"], a.get("review_reasons")) for a in found], [
            ("Project Part 1", "2026-10-27", "2026-10-12", None), ("Project Part 2", "2026-11-17", "2026-10-30", None)])

    def test_the_second_look_does_not_add_an_exam_the_list_has_under_its_number(self):
        page = _table("Wed 2/11|Exam 1: Midterm", "Wed 3/18|Exam 2: Final", headings="Date|Event") + \
            "<p>Requests: no later than March 2nd, 2026, at 5:00pm for the final exam</p><p>HW 9</p>"
        client = _ScriptedGroq([["Exam 1", None, "exam", "2/11", None, None], ["Exam 2", None, "exam", "3/18", None, None]],
                               second=[["Final Exam", None, "exam", "3/2", None, None]])
        self.assertEqual(_dues(_read(page, client, term="Winter 2026")), {"Exam 1": "2026-02-11", "Exam 2": "2026-03-18"})

    def test_an_extension_of_part_of_the_work_is_looked_at_again(self):
        page = "<p>We have extended the due date for the Homework 6 self-response portion till Wednesday, December 2.</p>" + _table(
            "Mon 11/16|HW 6 (due 11/20)", "Mon 11/23|HW 7 (due 12/4)", headings="Date|Homework")
        client = _ScriptedGroq([["Homework 6", None, "homework", "11/20", "11/16", None], ["Homework 7", None, "homework", "12/4", "11/23", None]],
                               second=[["Homework 6 Self-Response", None, "homework", "12/2", None, None]])
        self.assertEqual(_dues(_read(page, client)), {
            "Homework 6": "2026-11-20", "Homework 7": "2026-12-04", "Homework 6 Self-Response": "2026-12-02"})
        self.assertEqual(len(client.second_looks[0].split("open:")[1].strip().split("\n")), 1)

    def test_a_table_with_released_and_due_columns(self):
        page = _table("Homework 1|9/1|9/8", "Project A|9/8|9/22", headings="Assignment|Released|Due")
        client = _ScriptedGroq([["Homework 1", "homework", "9/8", "9/1", None], ["Project A", "project", "9/22", "9/8", None]])
        self.assertEqual([(a["title"], a["due"], a.get("release"), a.get("review_reasons")) for a in _read(page, client)], [
            ("Homework 1", "2026-09-08", "2026-09-01", None), ("Project A", "2026-09-22", "2026-09-08", None),
        ])
        self.assertEqual(client.second_looks, [])

        # The two columns mixed up: the one that says "Due" decides.
        mixed = _read(page, _ScriptedGroq([["Homework 1", "homework", "9/1", None, None]]))
        self.assertEqual((mixed[0]["due"], mixed[0]["release"]), ("2026-09-08", "2026-09-01"))

    def test_an_item_missing_from_the_middle_of_a_series_is_added(self):
        page = _table("Aug 31|[1]|<a href='/v1'>Vitamin 1</a> (due 9/8)", "Sep 7|[2]|<a href='/v2'>Vitamin 2</a> (due 9/14)",
                      "Sep 14|[3]|<a href='/form'>Seating Form</a> (due 9/21)", headings="Date|Lecture|Vitamin")
        assignments = _read(page, _ScriptedGroq([["Vitamin 1", "homework", "9/8", "8/31", None]]))
        self.assertEqual([(a["title"], a["type"], a["due"], a.get("release"), a.get("review_reasons")) for a in assignments], [
            ("Vitamin 1", "vitamin", "2026-09-08", "2026-08-31", None), ("Vitamin 2", "vitamin", "2026-09-14", "2026-09-07", None),
        ])

    def test_a_misread_date_gives_way_to_the_only_one_the_page_states(self):
        page = """<p>Fall 2026</p><p>Homework 1: Causality (due 9/2)</p><p>Homework 2: Arrays (due 9/9)</p>
            <p>Project 1: Maps (due 10/9)</p><p>Project 1 Checkpoint (due 10/2)</p><p>Lab 1: Welcome</p>"""
        read = lambda items, second=(): {a["title"]: (a["due"], a.get("review_reasons")) for a in _read(page, _ScriptedGroq(items, second=list(second)))}
        right = {"Homework 1": ("2026-09-02", None), "Homework 2": ("2026-09-09", None), "Project 1": ("2026-10-09", None),
                 "Project 1 Checkpoint": ("2026-10-02", None)}
        # Every date is on the page, but with other work.
        wrong = [["Homework 1", "homework", "10/9", None, None], ["Homework 2", "homework", "9/2", None, None],
                 ["Project 1", "project", "9/9", None, None], ["Project 1 Checkpoint", "project", "10/9", None, None]]
        self.assertEqual(read(wrong, wrong), right)

    def test_a_date_of_other_work_is_not_given_to_work_without_one(self):
        rows = _table("Mon 8/31|Welcome|Lab 1", "Wed 9/2|Lists|", "Mon 9/7|No class|", "Wed 9/9|Trees|", "Mon 9/14|Graphs|", "Wed 9/16|Heaps|",
                      "Mon 9/21|Review|", "Wed 9/23|Hashing|Homework 1 due", headings="Date|Topic|Work")
        due = lambda page, title: _dues(_read(f"<p>Fall 2026</p>{page}", _ScriptedGroq(
            [[title, "project", "9/23", None, None], ["Homework 1", "homework", "9/23", None, None]])))[title]
        self.assertIsNone(due(rows, "Lab 1"))
        # But the schedule may know "Project 3" by another name, which only the model connects.
        self.assertEqual(due(rows + "<p>Project 3: Hash Tables</p>", "Project 3"), "2026-09-23")

    def test_two_versions_of_one_exam_in_a_row_are_one_item(self):
        page = """<p>Fall 2026</p><p>The Practice Midterm will count towards your lab grade.</p><p>Wednesday labs are due the following Tuesday.</p>
            <table><tr><th>Date</th><th>Lab</th></tr><tr><td>Wed 11/11</td><td>Lab 9</td></tr>
            <tr><td>Wed 11/18</td><td>Practice Midterm <a href="/a">(No Snap)</a> <a href="/b">(With Snap)</a></td></tr></table>"""
        items = [["Lab 9", "lab", None, "11/11", None], ["Practice Midterm (No Snap)", "lab", None, "11/18", None], ["Practice Midterm (With Snap)", "lab", None, "11/18", None]]
        found = _read(page, _ScriptedGroq(items, second=items))
        self.assertEqual([(a["title"], a["due"]) for a in found], [("Lab 9", None), ("Practice Midterm", None)])

    def test_work_without_a_number_gets_the_due_date_stated_under_a_longer_name(self):
        page = _table("Tue 2/10|Project Proposal &amp; Mentor Form due", "Thu 2/26|Final Project Milestone due", headings="Date|Deadlines")
        client = _ScriptedGroq([["Project Proposal", "project", None, None, None], ["Final Project", "project", None, None, None]])
        assignments = _read(page, client, term="Spring 2026")
        # The milestone's date is not the project's.
        self.assertEqual({a["title"]: (a["due"], a.get("review_reasons")) for a in assignments}, {
            "Project Proposal": ("2026-02-10", None), "Final Project": (None, None), "Final Project Milestone": ("2026-02-26", None)})

    def test_an_exam_on_the_day_of_its_review_goes_to_its_own_row(self):
        page = _table("Fri 10/23|Midterm 1 Preview|MIDTERM 1", "Fri 10/30|Midterm 1 Review|Final Projects Released MIDTERM 2",
                      "Mon 12/7||Final Project Due", headings="Date|Lecture|Exam")
        client = _ScriptedGroq([["Midterm 1", "midterm", "10/30", None, None], ["Midterm 2", "midterm", "10/30", None, None],
                                ["Final Project", "project", "12/7", "10/30", None], ["Final Exam", "exam", "12/14", None, None]])
        assignments = _read(page + "<p>Last day of the term: 12/14</p>", client)
        self.assertEqual({a["title"]: (a["due"], bool(a.get("review_reasons"))) for a in assignments}, {
            "Midterm 1": ("2026-10-23", False), "Midterm 2": ("2026-10-30", False), "Final Project": ("2026-12-07", False),
            # The only row that says "Final" is about the project, so the exam stays where it was, to be checked.
            "Final Exam": ("2026-12-14", True)})

    def test_one_project_under_two_names_is_listed_once(self):
        news = "<p>Project 5 is due on Monday, 12/7, at 11:59 P.M.</p>"
        rows = ("Fri 10/30|Final Projects Released", "Fri 11/13|Final Project Meetings Proj 4 Artifact Due", "Mon 12/7|Final Project Due")
        read = [["Project 4 Artifact", "project", "11/13", None, None], ["Project 5", "project", "12/7", None, None],
                ["Final Project", "other", "12/7", "10/30", None]]
        for answer in (read, [read[0], read[2]]):  # also when only the schedule's name was read
            found = _read(news + _table(*rows, headings="Date|Work"), _ScriptedGroq(answer))
            self.assertEqual([(a["title"], a["type"], a["due"], a.get("release"), a.get("review_reasons")) for a in found], [
                ("Project 4 Artifact", "project", "2026-11-13", None, None), ("Final Project", "project", "2026-12-07", "2026-10-30", None)])
        # Two rows are two projects.
        found = _read(_table("Mon 12/7|Project 5 Due|Final Project Due", headings="Date|Work|Group"), _ScriptedGroq(read[1:]))
        self.assertEqual([a["title"] for a in found], ["Project 5", "Final Project"])

    def test_a_calendar_whose_rows_are_weeks(self):
        page = _table("Feb 9|Feb 10 Assigned: <a href='/lab2'>Lab 2</a>|Feb 13 DUE: <a href='/lab1'>Lab 1</a>",
                      "Feb 16|Feb 17 No class|Feb 20 DUE: <a href='/lab2'>Lab 2</a> DUE: <a href='/p'>Project proposals</a>",
                      headings="Monday|Tuesday|Friday")
        client = _ScriptedGroq([["Lab 1", "lab", "2/13", None, None], ["Lab 2", "lab", "2/20", "2/10", None],
                                ["Project proposals", "project", "2/20", None, None]])
        assignments = _read(page, client, term="Spring 2026")
        self.assertEqual([(a["title"], a["due"], a.get("release"), a.get("review_reasons")) for a in assignments], [
            ("Lab 1", "2026-02-13", None, None), ("Lab 2", "2026-02-20", "2026-02-10", None),
            ("Project proposals", "2026-02-20", None, None),
        ])
        self.assertEqual(client.second_looks, [])
        # The Monday its week starts on is not its date.
        wrong = _read(page, _ScriptedGroq([["Lab 1", "lab", "2/9", None, None]]), term="Spring 2026")
        self.assertEqual(_dues(wrong)["Lab 1"], "2026-02-13")

    def test_a_row_dated_by_its_week_and_day(self):
        page = _table("Week 1 Tue Sep 1|Assignment 1 out|", "Week 2 Tue Sep 8||Assignment 1 due", headings="Date|Events|Deadlines")
        assignment = _read(page, _ScriptedGroq([["Assignment 1", "homework", "9/8", "9/1", None]]))[0]
        self.assertEqual((assignment["due"], assignment["release"], assignment.get("review_reasons")), ("2026-09-08", "2026-09-01", None))

    LONG_NAMES = _table(
        "Wed Aug 26|Lab 1|<a href='/hw/1'>Coding HW2: Java Intro</a> (due Tue Sep 1)",
        "Mon Nov 16|Lab 13: No lab|<a href='/proj/5'>Design Project 5A: BYOW Design</a> (due Wed Nov 18)",
        "Mon Nov 23|Lab 14 (cancelled)|", headings="Date|Lab|Work",
    )

    def test_the_topic_has_a_place_of_its_own(self):
        client = _ScriptedGroq([["Homework 2", "Java Intro", "homework", "9/1", "8/26", None], ["Lab 1", None, "lab", None, "8/26", None],
                                ["Project 5A", "homework", "project", "11/18", "11/16", None]])
        found = _read(self.LONG_NAMES, client)
        self.assertEqual([(a["title"], a["type"], a["due"], a.get("release")) for a in found], [
            ("Homework 2", "homework", "2026-09-01", "2026-08-26"), ("Lab 1", "lab", None, "2026-08-26"),
            ("Project 5A", "project", "2026-11-18", "2026-11-16"),
        ])
        self.assertNotIn("topic", found[0])

    def test_a_long_name_keeps_its_number_and_is_not_added_twice(self):
        client = _ScriptedGroq([["Coding HW2 Java Intro", "homework", "9/1", "8/26", None], ["Lab 1", "lab", None, None, None],
                                ["Design Project 5A BYOW Design", "project", "11/18", "11/16", None]])
        found = _read(self.LONG_NAMES, client)
        self.assertEqual(_dues(found), {
            "Coding Homework 2 Java Intro": "2026-09-01", "Lab 1": None, "Design Project 5A BYOW Design": "2026-11-18",
        })
        self.assertEqual(found[0]["html_url"], "https://course.example.edu/hw/1")
        self.assertTrue(all("review_reasons" not in a for a in found))

    def test_the_model_is_not_asked_for_work_the_page_says_there_is_none_of(self):
        client = _ScriptedGroq([["Homework 2", None, "homework", "9/1", None, None]])
        _read(self.LONG_NAMES, client)
        names = client.requests[0]["messages"][1]["content"].split("names: ")[1]
        self.assertEqual(names, "Lab 1, Homework 2, Project 5")

    def test_shouted_words_are_calmed_and_acronyms_kept(self):
        for title, shown in (("MIDTERM 2 RETAKE", "Midterm 2 Retake"), ("PROJECT 3 HTTP Server", "Project 3 HTTP Server"),
                             ("Project 5 BYOW", "Project 5 BYOW"), ("HW 3", "Homework 3"), ("LAB 4", "Lab 4"),
                             ("Lab1a", "Lab 1A"), ("Quiz3", "Quiz 3"), ("PSet4", "Problem Set 4"), ("lab0", "Lab 0"), ("Colab3", "Colab 3"), ("CS61A Survey", "CS61A Survey")):
            self.assertEqual(website_import._same_spelling(title), shown)

    def test_a_number_the_model_gave_a_named_project_is_dropped(self):
        page = _table("Aug 31|<a href='/sql'>SQL</a> (due 9/10)", "Sep 14|<a href='/trees'>B+ Trees</a> (due 9/24)", headings="Date|Project")
        assignments = _read(page, _ScriptedGroq([["Project 1 SQL", "project", "9/10", None, None], ["Project 2 B+ Trees", "project", "9/24", None, None]]))
        self.assertEqual([(a["title"], a.get("review_reasons")) for a in assignments], [("Project SQL", None), ("Project B+ Trees", None)])

    def test_work_is_called_what_the_site_mostly_calls_it(self):
        page = _table("Fri 10/30|Final Projects Released", "Mon 12/7|Final Project Due", "Fri 11/6|Lab Reports Due") + "<p>The Final Project, in groups of two, is worth 60 points.</p>"
        items = [["Final Projects", None, "project", None, "10/30", None], ["Final Project", None, "project", "12/7", None, None], ["Lab Reports", None, "lab", "11/6", None, None]]
        for answer in (items, [["Final Projects", None, "project", "12/7", "10/30", None], items[2]]):
            found = _read(page, _ScriptedGroq(answer))
            self.assertEqual([(a["title"], a.get("release"), a["due"]) for a in found], [("Final Project", "2026-10-30", "2026-12-07"), ("Lab Reports", None, "2026-11-06")])
        page = _table("Fri 10/30|Term Papers Released", "Mon 12/7|Term Paper Due") + "<p>The Term Paper is worth 60 points.</p>"
        found = _read(page, _ScriptedGroq([["Term Papers", None, "project", None, "10/30", None], ["Term Paper", None, "project", "12/7", None, None]]))
        self.assertEqual([(a["title"], a.get("release"), a["due"]) for a in found], [("Term Paper", "2026-10-30", "2026-12-07")])

    def test_meetings_on_several_days_are_one_item_without_another_question(self):
        days = ("Mon 11/9", "Tue 11/10", "Thu 11/12")
        client = _ScriptedGroq([["Final Project Meetings", None, "other", day[4:], None, None] for day in days])
        found = _read(_table(*(f"{day}|Final Project Meetings" for day in days)), client)
        self.assertEqual([(a["title"], a.get("release"), a["due"], a.get("review_reasons")) for a in found], [("Final Project Meetings", "2026-11-09", "2026-11-12", None)])
        self.assertFalse(any("same title" in asked for asked in client.second_looks))

    def test_a_review_of_an_exam_is_no_work_unless_it_is_due(self):
        page = _table("Fri 10/23|Midterm 1|", "Fri 10/30|Midterm 1 Review|", "Wed 11/18|Postterm Practice|", "Fri 11/20|Postterm 1|", "Mon 11/23||Quiz 2 Review due 11/23",
                      headings="Date|Lecture|Work")
        items = [["Midterm 1", "midterm", "10/23", None, None], ["Midterm 1 Review", "midterm", "10/30", None, None], ["Postterm Practice", "final", None, "11/18", None],
                 ["Postterm 1", "final", "11/20", None, None], ["Quiz 2 Review", "homework", "11/23", None, None]]
        self.assertEqual(_dues(_read(page, _ScriptedGroq(items))), {"Midterm 1": "2026-10-23", "Postterm 1": "2026-11-20", "Quiz 2 Review": "2026-11-23"})
        # Its deadline is its own, not the day of the quiz it is for.
        for cell, name in (("Quiz 2 Review Worksheet due 11/16", "Quiz 2 Review Worksheet"), ("Due: Quiz 2 Review", "Quiz 2 Review")):
            page = _table("Fri 11/20|Quiz 2|", f"Mon 11/16||{cell}", headings="Date|Lecture|Work")
            found = _read(page, _ScriptedGroq([["Quiz 2", "quiz", "11/20", None, None], [name, "homework", "11/16", None, None]]))
            self.assertEqual({a["title"]: (a["due"], a.get("review_reasons")) for a in found}, {"Quiz 2": ("2026-11-20", None), name: ("2026-11-16", None)})

    def test_one_thing_named_twice_is_listed_once(self):
        page = _table("Sat 11/21|Release HW6: Raft", "Mon 11/30|Homework 6: Gradescope Raft Quiz", "Fri 12/11|HW 6 Due", headings="Date|Homework")
        client = _ScriptedGroq([["Homework 6", "homework", "12/11", "11/21", None], ["Homework 6 Gradescope Raft Quiz", "quiz", "11/30", None, None],
                                ["Homework 6 Quiz", "quiz", "11/30", None, None]])
        self.assertEqual(_dues(_read(page, client)), {"Homework 6": "2026-12-11", "Homework 6 Gradescope Raft Quiz": "2026-11-30"})
        # Two entries on the page that day are two things.
        page = _table("Mon 11/30|Project 2 Report due|Project 2 Peer Report due", headings="Date|Work|Group")
        client = _ScriptedGroq([["Project 2 Report", "project", "11/30", None, None], ["Project 2 Peer Report", "project", "11/30", None, None]])
        self.assertEqual(len(_read(page, client)), 2)

    def test_a_number_the_page_never_gives_is_dropped_from_an_exam(self):
        page = _table("Mon Oct 19|Midterm (7-9pm)", headings="Date|Lecture")
        self.assertEqual(_dues(_read(page, _ScriptedGroq([["Midterm 1", "midterm", "10/19", None, None]]))), {"Midterm": "2026-10-19"})

    def test_discussions_and_answers_without_a_title_are_left_out(self):
        client = _ScriptedGroq([["Discussion 5", "other", None, None, None], [None, "lab", None, None, None], "Lab 1",
                                ["HW 4", "homework", "10/8", None, None]])
        self.assertEqual(_dues(_read(SCHEDULE_PAGE, client))["Homework 4"], "2026-10-08")
        self.assertNotIn("Discussion 5", _dues(_read(SCHEDULE_PAGE, client)))

    def test_a_topic_name_is_matched_through_its_links_address(self):
        page = _table("Fri 9/18|<b class='label'>Homework 3</b> <a href='/hw/hw03/'>Recursion (due Thu 9/24)</a>",
                      "Mon 9/21|<a href='/projects/proj02/'>Maze</a> due 10/2", headings="Date|Work")
        assignments = _read(page, _ScriptedGroq([
            ["Homework 3", "homework", "9/24", "9/18", None], ["Project 2", "project", "10/2", "9/21", None],
        ]))
        self.assertEqual([(a["title"], a["due"], a["html_url"]) for a in assignments], [
            ("Homework 3", "2026-09-24", "https://course.example.edu/hw/hw03/"),
            ("Project 2", "2026-10-02", "https://course.example.edu/projects/proj02/"),
        ])

    def test_each_item_keeps_the_type_the_model_reads_from_the_page(self):
        page = "<p>Problem Set 3 (due Thu 9/24)</p><p>Mid-semester survey (due Fri 9/25)</p>"
        assignments = _read(page, _ScriptedGroq([
            ["Problem Set 3", "homework", "9/24", None, None],
            # A type outside the shared list is not kept; the title says what it is.
            ["Mid-semester survey", "feedback", "9/25", None, None],
        ]))
        self.assertEqual([(a["title"], a["type"]) for a in assignments],
                         [("Problem Set 3", "homework"), ("Mid-semester survey", "survey")])

    def test_a_title_that_says_what_the_work_is_decides_its_type(self):
        for title, said, kind in (
            ("Final Project", "other", "project"), ("Project 4 Peer Comments", "other", "project"), ("Milestone 1 Check-In", "other", "project"),
            ("Postterm 1", "other", "postterm"), ("Midterm Part 1", "exam", "midterm"), ("Final Exam", "midterm", "exam"),
            ("Final Report", "project", "project"), ("Assignment 1", "homework", "homework"), ("Vitamin 2", "homework", "vitamin"),
            ("Homework 5 RPC Lab", "lab", "lab"), ("Homework 6 Raft Quiz", "other", "quiz"),
            ("Quest 1", "quiz", "quiz"), ("Quest", "exam", "exam"), ("Survey 1", "other", "survey"), ("Survey 1", "feedback", "survey"),
            ("Midterm Survey", "other", "survey"), ("Homework 5 Survey", "homework", "survey"), ("Survey Project", "other", "project"),
            ("Course Reflection", "feedback", None),
        ):
            self.assertEqual(website_import._type(title, said), kind, (title, said))

    # --- names and dates as other sites write them ---

    def test_look_alike_characters_are_the_ones_people_type(self):
        lines, _links = page_lines("<p>Midterm\u00a0Oct\u00a05\u202f\u2011\u202f7, Ex\u20101, home\u00adwork, 👩\u200d💻</p>", "https://course.example.edu/")
        self.assertEqual(lines, ["Midterm Oct 5 - 7, Ex-1, homework, 👩\u200d💻"])

    def test_short_names_and_topics_become_the_plain_name(self):
        page = _table("Mon 9/14|Ex-1 Recurrences Out|", "Mon 9/21|EX2 Out|Ex-1 Due", "Mon 9/28||EX2 Due", headings="Date|Out|In")
        found = _read(page, _ScriptedGroq([["Exercise 1 Recurrences", "homework", "9/21", "9/14", None], ["Ex-2", "homework", "9/28", "9/21", None]]))
        self.assertEqual([(a["title"], a["due"], a.get("release"), a["type"]) for a in found], [
            ("Exercise 1", "2026-09-21", "2026-09-14", "homework"), ("Exercise 2", "2026-09-28", "2026-09-21", "homework")])
        # What follows a project's number is a part of it, and two of one number are told apart by it.
        page = _table("Fri 11/13|Project 4 Artifact due", "Fri 9/25|Lab 3 Heaps due", "Fri 10/2|Lab 3 Tries due", headings="Date|Work")
        self.assertEqual(set(_dues(_read(page, _ScriptedGroq([
            ["Project 4 Artifact", "project", "11/13", None, None], ["Lab 3 Heaps", "lab", "9/25", None, None],
            ["Lab 3 Tries", "lab", "10/2", None, None]])))), {"Project 4 Artifact", "Lab 3 Heaps", "Lab 3 Tries"})

    def test_a_number_written_with_a_zero_is_the_same_work(self):
        page = _table("Fri 9/18|Quiz 01", "Fri 9/25|Quiz 02", headings="Date|Exam")
        found = _read(page, _ScriptedGroq([["Quiz 1", "quiz", "9/18", None, None], ["Quiz 02", "quiz", "9/25", None, None]]))
        self.assertEqual(_dues(found), {"Quiz 1": "2026-09-18", "Quiz 2": "2026-09-25"})

    def test_two_days_are_a_window_only_when_the_page_joins_them(self):
        for text, due in {
            "Midterm: Mon 10/5 - Fri 10/9": "2026-10-09",
            "Midterm: Oct 5 to 9": "2026-10-09",
            "Midterm: Mon 10/5 (801L) / Tue 10/6 (802L)": "2026-10-06",
            "Midterm: Mon 10/5. Makeup requests are open from 10/9": "2026-10-05",
            "Midterm: Mon 10/5, 7-9 PM. Final Exam: Wed 12/9": "2026-10-05",
        }.items():
            with self.subTest(text):
                found = _read(f"<p>{text}</p>", _ScriptedGroq([["Midterm", "midterm", "10/5", None, None], ["Final Exam", "exam", "12/9", None, None]]))
                self.assertEqual(_dues(found)["Midterm"], due)

    def test_weekdays_may_be_two_letters_or_one(self):
        for day in ("9/21 Mo", "M 9/21", "Mo, Sep 21"):
            with self.subTest(day):
                page = f"<h3>{day}</h3><p>Lab 2 due</p>"
                self.assertEqual(_dues(_read(page, _ScriptedGroq([["Lab 2", "lab", "9/21", None, None]]))), {"Lab 2": "2026-09-21"})

    def test_an_exam_is_on_the_day_its_line_is_under(self):
        page = "<h3>Thu 9/24</h3><p>LEC 07 x86 Programming + Quiz 1</p><h3>Tue 9/29</h3><p>LEC 08 Procedures</p>"
        self.assertEqual(_dues(_read(page, _ScriptedGroq([["Quiz 1", "quiz", None, None, None]]))), {"Quiz 1": "2026-09-24"})

    def test_an_exam_called_a_test_is_an_exam(self):
        page = _table("Thu 10/8|Test 1", "Thu 11/12|Test 2", headings="Date|Topic")
        found = _read(page, _ScriptedGroq([["Test 1", "exam", "10/8", None, None], ["Test 2", "other", "11/12", None, None]]))
        self.assertEqual([(a["title"], a["type"], a["due"]) for a in found], [("Test 1", "exam", "2026-10-08"), ("Test 2", "exam", "2026-11-12")])

    def test_exams_of_past_terms_are_not_this_terms(self):
        page = "<p>Final Exam: Wed 12/9</p>" + _table("Spring 2025|Midterm 1|Midterm 2", "fa24|Midterm 1|Midterm 3", headings="Term|First|Second")
        client = _ScriptedGroq([["Final Exam", "exam", "12/9", None, None]])
        self.assertEqual(list(_dues(_read(page, client))), ["Final Exam"])
        self.assertFalse(client.second_looks)

    def test_an_empty_note_is_no_doubt(self):
        page = _table("Fri 9/25|Homework 1 due", headings="Date|Work")
        for note in ("null", "None", "n/a", "", None):
            self.assertNotIn("review_reasons", _read(page, _ScriptedGroq([["Homework 1", "homework", "9/25", None, note]]))[0], note)

    def test_a_name_is_not_the_time_or_the_grades_next_to_it(self):
        page = _table("Fri 9/25|18:00 Lab Partner Form due", "Mon 9/28|Lab 1 Grades released", headings="Date|Work")
        client = _ScriptedGroq([["Lab Partner Form", "other", "9/25", None, None]], second=[["Lab 1 Grades", "lab", "9/28", None, None]])
        self.assertEqual(_dues(_read(page, client)), {"Lab Partner Form": "2026-09-25"})

    # --- the release and due columns, also of exams ---

    EXAMS = _table("Quest 1|Friday, 9/25|Sunday, 9/27", "Midterm 1|Friday, 10/23|Sunday, 10/25", "Final Project|Friday, 10/30|Monday, 12/7",
                   "Final Project Proposal Meetings|Monday, 11/9|Friday, 11/13", headings="Work|Release Date|Due Date")

    def test_an_exam_opens_on_the_day_in_its_release_column(self):
        items = [["Quest 1", "quiz", "9/27", None, None], ["Midterm 1", "midterm", "10/25", None, None],
                 ["Final Project", "project", "12/7", "10/30", None], ["Final Project Proposal Meetings", "project", "11/13", "10/30", None]]
        self.assertEqual({a["title"]: (a.get("release"), a["due"]) for a in _read(self.EXAMS, _ScriptedGroq(items))}, {
            "Quest 1": ("2026-09-25", "2026-09-27"), "Midterm 1": ("2026-10-23", "2026-10-25"),
            "Final Project": ("2026-10-30", "2026-12-07"), "Final Project Proposal Meetings": ("2026-11-09", "2026-11-13")})

    def test_the_link_is_the_one_that_names_just_this_work(self):
        page = _table("Fri 11/6|<a href='/proposals'>Final Project Proposal Instructions</a>|", "Mon 12/7|<a href='/final'>Final Project Instructions</a>|",
                      "Fri 12/11|Final Project Oral Exams due|", "Mon 10/19|Practice Midterm due|<a href='/disc'>Midterm Discussion</a>", headings="Date|Work|Section")
        items = [["Final Project", "project", "12/7", None, None], ["Final Project Proposal", "project", "11/6", None, None],
                 ["Final Project Oral Exams", "exam", "12/11", None, None]]
        links = {a["title"]: a["html_url"].rsplit("/", 1)[1] for a in _read(page, _ScriptedGroq(items))}
        self.assertEqual(links, {"Final Project": "final", "Final Project Proposal": "proposals", "Final Project Oral Exams": ""})

    # --- practice exams ---

    PRACTICE = _table("Mon 10/19|<a href='/p1'>Practice Midterm (no code)</a>", "Wed 10/21|<a href='/p2'>Practice Midterm (fractal)</a>",
                      "Fri 10/23|Midterm 1", headings="Date|Work")

    def test_practice_exams_are_asked_about_only_where_the_site_says_they_count(self):
        second = [["Practice Midterm", "lab", None, "10/19", None], ["Practice Midterm Fractal", "lab", None, "10/21", None]]
        for sentence, counts in {
            "The Practice Midterm will count towards your lab grade.": True,
            "Practice midterms are not graded.": False,
            "The Practice Midterm is optional but counts as extra credit.": False,
            "Good luck!": False,
        }.items():
            with self.subTest(sentence):
                client = _ScriptedGroq([["Midterm 1", "midterm", "10/23", None, None]], second=second)
                found = {a["title"]: a for a in _read(f"<p>{sentence}</p>{self.PRACTICE}", client)}
                self.assertEqual(len(client.second_looks), counts)
                self.assertEqual(found.pop("Midterm 1")["due"], "2026-10-23")
                # Each by its whole name on the page, out on its day, as the lab the site says it is.
                self.assertEqual([(title, a["type"], a.get("release"), a["html_url"].rsplit("/", 1)[1]) for title, a in found.items()], [
                    ("Practice Midterm (No Code)", "lab", "2026-10-19", "p1"), ("Practice Midterm (Fractal)", "lab", "2026-10-21", "p2")] if counts else [])

    def test_a_long_page_is_read_in_parts_that_know_what_came_before(self):
        page = "".join(f"<h3>Mon Sep {day}</h3><p>Homework {day} {'x' * 1500}</p>" for day in range(1, 21))
        lines, _links = page_lines(page, "https://course.example.edu/")
        parts = _page_parts(lines)
        self.assertGreater(len(parts), 1)
        self.assertEqual([end for _start, end in parts[:-1]], [start for start, _end in parts[1:]])
        self.assertTrue(all(sum(map(len, lines[start:end])) <= PART_CHARS for start, end in parts))
        self.assertTrue(all(lines[start].startswith("Mon Sep") for start, _end in parts))  # split before a day

        client = _ScriptedGroq([["Homework 1", "homework", None, "9/1", None]])
        _read(page, client)
        self.assertEqual(len(client.requests), len(parts))
        second = client.requests[1]["messages"][1]["content"]
        self.assertIn(f"This is part 2 of {len(parts)}", second)
        self.assertIn("layout, from an earlier part: Rows are days.", second)
        self.assertIn("already listed: Homework 1", second)

    def test_a_request_groq_calls_too_large_is_tried_once_more_and_then_split(self):
        page = "".join(f"<p>Homework {n} due 9/{n}</p>" for n in range(1, 5))
        item = lambda n: [f"Homework {n}", "homework", f"9/{n}", None, None]
        too_large = _ProviderError(413, "rate_limit_exceeded", "Request too large")

        waits = []
        client = _ScriptedGroq(too_large, [item(n) for n in range(1, 5)])
        self.assertEqual(len(_read(page, client, sleep=waits.append)), 4)
        self.assertEqual(sum(waits), 20)

        client = _ScriptedGroq(too_large, too_large, [item(1), item(2)], [item(3), item(4)])
        self.assertEqual(list(_dues(_read(page, client))), ["Homework 1", "Homework 2", "Homework 3", "Homework 4"])

        # An answer that ran out of room is asked for in smaller parts too.
        unfinished = _ProviderError(400, "json_validate_failed", "Failed to validate JSON")
        client = _ScriptedGroq(unfinished, unfinished, [item(1), item(2)], [item(3), item(4)])
        self.assertEqual(len(_read(page, client)), 4)

    def test_invalid_model_json_is_an_error(self):
        class BadJson(_ScriptedGroq):
            def create(self, **kwargs):
                message = type("Message", (), {"content": "not json"})()
                choice = type("Choice", (), {"message": message, "finish_reason": "stop"})()
                return type("Completion", (), {"choices": [choice]})()

        with self.assertRaisesRegex(RuntimeError, "WEBSITE_IMPORT_LLM_ERROR"):
            _read(SCHEDULE_PAGE, BadJson())


class ReleaseTests(unittest.TestCase):
    """A release date is saved only when the page makes it certain; otherwise it is a suggestion."""

    def releases(self, page, *items):
        found = _read(page, _ScriptedGroq([[*item, None] for item in items]))
        return {a["title"]: (a.get("release"), (a.get("release_suggestion") or {}).get("date")) for a in found}

    def test_work_listed_on_a_day_with_its_own_later_due_date_is_released_that_day(self):
        page = _table("Mon 9/14|Homework 3 Recursion (due Thu 9/24)", "Fri 10/2|Proj 2 Due", headings="Date|Work")
        self.assertEqual(self.releases(page, ("Homework 3", "homework", "9/24", "9/14"), ("Project 2", "project", "10/2", "10/2")),
                         {"Homework 3": ("2026-09-14", None), "Project 2": (None, None)})

    def test_work_listed_by_itself_under_a_day_is_released_that_day(self):
        page = "<h3>Fri Sep 18</h3><p>Homework 2</p><h3>Fri Sep 25</h3><p>Homework 2 due</p>"
        self.assertEqual(self.releases(page, ("Homework 2", "homework", "9/25", "9/18")), {"Homework 2": ("2026-09-18", None)})

    def test_a_day_the_page_leaves_open_is_only_suggested_with_its_words(self):
        page = _table("Mon 9/7|Start Homework 1 Trees", "Fri 9/18|Homework 1 Due", headings="Date|Assignment")
        assignment = _read(page, _ScriptedGroq([["Homework 1", "homework", "9/18", "9/7", None]]))[0]
        self.assertNotIn("release", assignment)
        self.assertEqual(assignment["release_suggestion"],
                         {"date": "2026-09-07", "text": "Mon 9/7 | Assignment: Start Homework 1 Trees"})

    def test_the_row_that_lists_the_work_decides_over_a_wrong_day(self):
        page = _table("Mon 9/14|Homework 3 (due 9/24)|Midterm 1", "Wed 9/16|Homework 3 Party|", headings="Date|Work|Exam")
        for wrong in ("9/24", "9/30", "9/16", "12/1", "soon", None):  # its due date, later, a party, not on the page, no date
            self.assertEqual(self.releases(page, ("Homework 3", "homework", "9/24", wrong), ("Midterm 1", "midterm", None, "9/14")),
                             {"Homework 3": ("2026-09-14", None), "Midterm 1": (None, None)}, wrong)

    def test_work_without_a_due_date_is_released_on_the_day_of_its_row(self):
        page = _table("Mon 8/31|<a href='/l2'>Lab 2. Build Your Own Blocks</a>", "Wed 9/2|<a href='/l3'>Lab 3. What Is a Loop?</a>",
                      "Mon 9/14|<a href='/l4'>Lab 4. Iteration</a> + Project 1 Party", "Mon 9/21|Lab 5: No lab", "Mon 9/28|Lab 6 (cancelled)",
                      headings="Date|Lab")
        labs = lambda *out: [(f"Lab {n}", "lab", None, day) for n, day in enumerate(out, start=2)]
        rows = {"Lab 2": ("2026-08-31", None), "Lab 3": ("2026-09-02", None), "Lab 4": ("2026-09-14", None)}
        # A lab the page says there is none of is not work, also when the model lists it.
        self.assertEqual(self.releases(page, *labs("8/31", "9/2", "9/14", "9/21", "9/28")), rows)
        # A day the model left out, or got wrong, is the row's as well.
        self.assertEqual(self.releases(page, *labs("8/31", None, "9/16")), rows)
        # When it gave none of them a day, the rows may be something else, so nothing is filled in.
        self.assertEqual(self.releases(page, *labs(None, None, None)), dict.fromkeys(rows, (None, None)))

    def test_a_release_day_in_words_comes_before_the_day_of_the_row(self):
        page = _table("Wed 9/16|<a href='/p2'>Project 2</a> (due 9/22) Released Mon 9/14", headings="Date|Work")
        self.assertEqual(self.releases(page, ("Project 2", "project", "9/22", "9/16")), {"Project 2": ("2026-09-14", None)})

    def test_lettered_parts_come_out_with_the_work_they_are_parts_of(self):
        page = _table("Tue 2/17|Assigned: <a href='/l3'>Lab 3: Raft</a>|", "Fri 2/27||DUE: <a href='/l3'>Lab 3A</a>",
                      "Fri 3/6||DUE: <a href='/l3'>Lab 3B</a>", headings="Date|Tuesday|Friday")
        found = _read(page, _ScriptedGroq([["Lab 3A", "lab", "2/27", "2/17", None], ["Lab 3B", "lab", "3/6", None, None]]), term="Spring 2026")
        self.assertEqual([(a["title"], a.get("release")) for a in found], [("Lab 3A", "2026-02-17"), ("Lab 3B", "2026-02-17")])

    def test_an_announcement_about_the_work_is_not_its_release(self):
        page = ("<h3>Fri 12/4</h3><p>Homework 9 is due Sunday 12/13.</p><p>Please start Homework 9 (due 12/13) early.</p>"
                "<h3>Mon 12/7</h3><p>Homework 9 solutions will be released later.</p>")
        for out in ("12/4", None):
            self.assertIsNone(self.releases(page, ("Homework 9", "homework", "12/13", out))["Homework 9"][0])

    def test_a_part_comes_out_with_its_project(self):
        page = _table("Fri 9/4|Project 1 (due 9/17; checkpoint 9/10)", headings="Date|Work")
        self.assertEqual(
            self.releases(page, ("Project 1", "project", "9/17", "9/4"), ("Project 1 Checkpoint", "project", "9/10", None)),
            {"Project 1": ("2026-09-04", None), "Project 1 Checkpoint": ("2026-09-04", None)},
        )

    def test_a_follow_up_due_after_the_homework_does_not_get_its_release_day(self):
        page = _table("Mon 11/16|Homework 6 (due 11/20)", "Wed 12/2|Homework 6 self-response due", headings="Date|Work")
        self.assertEqual(
            self.releases(page, ("Homework 6", "homework", "11/20", "11/16"), ("Homework 6 Self-Response", "homework", "12/2", None)),
            {"Homework 6": ("2026-11-16", None), "Homework 6 Self-Response": (None, None)})

    def test_a_quiz_that_is_part_of_a_homework_comes_out_with_it(self):
        # As on CS 162.
        page = _table("Sat 11/21|Release HW6: Raft", "Mon 11/30|Homework 6: Gradescope Raft Quiz", "Fri 12/11|HW 6 Due", headings="Date|Homework")
        whole, quiz = ("Homework 6", "homework", "12/11", "11/21"), ("Homework 6 Quiz", "quiz", "11/30", None)
        self.assertEqual(self.releases(page, whole, quiz), dict.fromkeys(("Homework 6", "Homework 6 Quiz"), ("2026-11-21", None)))
        # A quiz of its own, and one held after the homework is in, have no release day.
        page = _table("Mon 9/14|Release Homework 2", "Mon 9/21|Quiz 2", "Fri 9/25|HW 2 Due", "Mon 9/28|Homework 2 Quiz", headings="Date|Work")
        self.assertEqual(self.releases(page, ("Homework 2", "homework", "9/25", "9/14"), ("Quiz 2", "quiz", "9/21", None), ("Homework 2 Quiz", "quiz", "9/28", None)),
                         {"Homework 2": ("2026-09-14", None), "Quiz 2": (None, None), "Homework 2 Quiz": (None, None)})

    def test_a_final_report_is_not_a_final_exam(self):
        page = _table("Sat 9/12|Release Project 1: User Programs", "Sun 9/20|Project 1: Design Document Due",
                      "Thu 10/8|Project 1: Code and Final Report Due", "Fri 10/9|Project 1 grades released", headings="Date|Project")
        for out in ("9/12", None):  # also when the model leaves it out: the page says it
            self.assertEqual(
                self.releases(page, ("Project 1 Design Document", "project", "9/20", "9/12"),
                              ("Project 1 Code and Final Report", "project", "10/8", out)),
                {"Project 1 Design Document": ("2026-09-12", None), "Project 1 Code and Final Report": ("2026-09-12", None)})
        self.assertTrue(all(_is_exam(title) for title in ("Final", "Final Exam", "Final Retake", "Midterm 2", "Homework 6 Raft Quiz")))
        self.assertFalse(any(_is_exam(title) for title in ("Final Report", "Final Project", "Project 2 Final Presentation", "Final Paper")))

    def test_lettered_parts_that_come_out_separately_are_left_alone(self):
        page = _table("Mon 9/21|Release Project 3A", "Fri 10/2|Project 3A Due", "Fri 10/16|Project 3B Due", headings="Date|Project")
        self.assertEqual(self.releases(page, ("Project 3A", "project", "10/2", "9/21"), ("Project 3B", "project", "10/16", None)),
                         {"Project 3A": ("2026-09-21", None), "Project 3B": (None, None)})

    def test_a_release_day_the_page_does_not_back_gives_way_to_the_one_it_states(self):
        page = _table("Fri 10/30|Release HW5: Map Reduce", "Sat 11/7|Homework 5: RPC Lab Deadline",
                      "Fri 11/13|Homework 5: Checkpoint Deadline", "Fri 11/20|HW 5 Due", headings="Date|Homework")
        for wrong in ("11/7", "11/20"):  # a step's deadline, its own due date
            self.assertEqual(
                self.releases(page, ("Homework 5", "homework", "11/20", wrong), ("Homework 5 RPC Lab", "homework", "11/7", None),
                              ("Homework 5 Checkpoint", "homework", "11/13", "11/7")),
                dict.fromkeys(("Homework 5", "Homework 5 RPC Lab", "Homework 5 Checkpoint"), ("2026-10-30", None)), wrong)

    def test_release_lines_the_model_passed_over_are_shown_again(self):
        page = _table("Thu 10/15|Release Homework 4: Memory", "Thu 10/29|HW 4 Due", headings="Date|Homework")
        client = _ScriptedGroq([["Homework 4", "homework", "10/29", None, None]],
                               second=[["Homework 4", "homework", None, "10/15", None]])
        self.assertEqual([(a["due"], a.get("release")) for a in _read(page, client)], [("2026-10-29", "2026-10-15")])


class _ProviderError(Exception):
    def __init__(self, status_code, code="", message="", headers=None):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.response = type("Response", (), {"headers": headers or {}})()


class ImportTests(unittest.TestCase):
    URL = "https://cs61a.org/fa26/"
    ITEMS = [
        ["Homework 3", "homework", "9/24", "9/18", None], ["Homework 1 Part 2", "homework", "9/25", None, None],
        ["Homework 4", "homework", "10/8", None, None],
    ]

    def run_import(self, client, term="Fall 2026", page=SCHEDULE_PAGE, sleep=lambda _s: None, clock=None):
        with (
            patch("website_import.fetch_page", return_value=(page, self.URL)),
            patch.dict("website_import.os.environ", {}, clear=True),
            patch("website_import._log"), patch("website_import._progress"),
            # The site's other pages and its resources have tests of their own.
            patch("website_pages.menu_links", return_value=[]),
            patch("website_resources.add_resources", return_value=True) as self.add_resources,
        ):
            return import_course_website(self.URL, term, client=client, sleep=sleep, **({"clock": clock} if clock else {}))

    def test_import_output_matches_what_the_server_expects(self):
        client = _ScriptedGroq(self.ITEMS)
        imported = self.run_import(client)
        self.assertEqual(imported["course_url"], self.URL)
        # The schedule, and the pages of the two assignments it links to.
        self.assertEqual((imported["pages_crawled"], imported["pages_skipped"]), (3, 0))
        self.assertEqual(imported["candidates_reviewed"], 3)
        first = imported["assignments"][0]
        self.assertTrue(re.fullmatch(r"[0-9a-f]{32}", first.pop("id")))
        for source in (first.pop("due_source"), first.pop("release_source")):  # what the review page links to
            self.assertEqual((source["page"], source["url"]), ("Home Page", self.URL))
            self.assertIn("Homework 3", source["text"])
        self.assertEqual(first, {
            "title": "Homework 3", "due": "2026-09-24", "html_url": "https://cs61a.org/hw/hw03/", "source": "website",
            "resources": [], "type": "homework", "release": "2026-09-18",
        })
        self.assertEqual(_dues(imported["assignments"][1:]), {"Homework 1 Part 2": "2026-09-25", "Homework 4": "2026-10-08"})
        self.assertEqual(len(client.requests), 1)
        self.assertIs(imported["resources_finished"], True)
        self.assertEqual(self.add_resources.call_args.args[0], imported["assignments"])

    def test_the_website_decides_when_the_course_runs_over_a_mistyped_term(self):
        page = "<html><head><title>Home | CS 61A Fall 2026</title></head><body><p>Homework 3 (due Thu 9/24)</p></body></html>"
        client = _ScriptedGroq([["Homework 3", "homework", "9/24", None, None]])
        imported = self.run_import(client, term="Spring 2029", page=page)
        self.assertEqual(imported["website_term"], "Fall 2026")
        self.assertEqual(_dues(imported["assignments"]), {"Homework 3": "2026-09-24"})
        self.assertIn("course_term: Fall 2026", client.requests[0]["messages"][1]["content"])

    def test_the_weekdays_on_the_page_settle_the_year(self):
        days = "".join(f"<p>{day}: Lecture</p>" for day in ("Tue Jan 6", "Thu Jan 8", "Tue Jan 13", "Thu Jan 15", "Tue Jan 20"))
        page = f"<p>Winter 2026</p><p>Videos from Spring 2024.</p><p>Archive: Spring 2024</p>{days}<p>Assignment 1 due Tue Jan 20</p>"
        # Named most often on the page, but January 6 was a Saturday in 2024.
        self.assertEqual(page_term(page, "https://web.example.edu/class/nlp/"), "Winter 2026")
        # Without weekdays: the term typed for the course, when the page mentions it.
        plain = "<p>Winter 2026</p><p>Videos from Spring 2024.</p><p>Archive: Spring 2024</p>"
        self.assertEqual(page_term(plain, "https://web.example.edu/class/nlp/", "Winter 2026"), "Winter 2026")
        self.assertEqual(page_term(plain, "https://web.example.edu/class/nlp/", "Fall 2030"), "Spring 2024")
        imported = self.run_import(_ScriptedGroq([["Assignment 1", "homework", "1/20", None, None]]), term="Winter 2026", page=page)
        self.assertEqual(_dues(imported["assignments"]), {"Assignment 1": "2026-01-20"})

    def test_groq_auth_and_model_errors_are_distinguished(self):
        for status_code, marker, detail in (
            (401, "WEBSITE_IMPORT_GROQ_AUTH_ERROR:", "invalid_api_key"),
            (404, "WEBSITE_IMPORT_GROQ_MODEL_ERROR:", "model_not_found"),
        ):
            with self.subTest(status_code=status_code):
                client = _ScriptedGroq(_ProviderError(status_code, detail, "provider response"))
                with self.assertRaisesRegex(RuntimeError, marker) as raised:
                    self.run_import(client)
                self.assertIn(f"HTTP {status_code}", str(raised.exception))
                self.assertIn(detail, str(raised.exception))

    def test_groq_rate_limit_retries_after_provider_delay(self):
        delays = []
        client = _ScriptedGroq(
            _ProviderError(429, "rate_limit_exceeded", "Rate limit exceeded", {"retry-after": "5"}), self.ITEMS,
        )
        imported = self.run_import(client, sleep=delays.append)
        self.assertEqual(len(client.requests), 2)
        self.assertEqual(delays, [5])
        self.assertEqual(len(imported["assignments"]), 3)

    def test_groq_daily_quota_returns_reset_wait_without_retries(self):
        delays = []
        client = _ScriptedGroq(_ProviderError(
            429, "rate_limit_exceeded",
            "Rate limit reached on tokens per day. Please retry after 1278 seconds.",
        ))
        with self.assertRaisesRegex(RuntimeError, r"WEBSITE_IMPORT_DAILY_QUOTA_ERROR:.*1278 seconds"):
            self.run_import(client, sleep=delays.append)
        self.assertEqual(delays, [])

    def test_a_daily_quota_that_is_back_in_a_minute_is_waited_for(self):
        delays = []
        client = _ScriptedGroq(_ProviderError(
            429, "rate_limit_exceeded", "Rate limit reached on tokens per day. Please try again in 1m20s.", {"retry-after": "80"}), self.ITEMS)
        self.assertEqual(len(self.run_import(client, sleep=delays.append)["assignments"]), 3)
        self.assertEqual(sum(delays), 80)

    def test_groq_stops_before_a_request_that_cannot_finish_in_the_time_budget(self):
        client = _ScriptedGroq()
        with self.assertRaisesRegex(RuntimeError, "WEBSITE_IMPORT_TIME_BUDGET_ERROR"):
            _read(SCHEDULE_PAGE, client, deadline=110, clock=lambda: 100)
        self.assertEqual(client.requests, [])

    def test_groq_rate_limit_wait_past_the_time_budget_fails_without_waiting(self):
        delays = []
        client = _ScriptedGroq(_ProviderError(429, "rate_limit_exceeded", "Rate limit exceeded", {"retry-after": "60"}))
        with self.assertRaisesRegex(RuntimeError, "WEBSITE_IMPORT_RATE_LIMIT_ERROR"):
            _read(SCHEDULE_PAGE, client, sleep=delays.append, deadline=130, clock=lambda: 100)
        self.assertEqual(delays, [])


class TokenPacingTests(unittest.TestCase):
    """Requests wait so the tokens Groq reported in the last minute stay under the limit."""

    def setUp(self):
        self.now = 1000.0
        self.waits = []
        self.sent_at = []
        self.totals = []
        for name in ("_log", "_progress"):
            patcher = patch(f"website_import.{name}")
            patcher.start()
            self.addCleanup(patcher.stop)

    def create(self, **_kwargs):
        self.sent_at.append(self.now)
        total = self.totals.pop(0)
        usage = type("Usage", (), {"total_tokens": total, "prompt_tokens": total - 500})()
        return type("Completion", (), {"usage": usage})()

    def client(self, *totals):
        self.totals = list(totals)
        chat = type("Chat", (), {"completions": self})()
        return _PacedClient(type("Client", (), {"chat": chat})(), 8000)

    def sleep(self, seconds):
        self.waits.append(seconds)
        self.now += seconds

    def send(self, client, tokens, deadline=None):
        # One character per token once the first reported usage is known.
        return _groq_request(client, "", "x" * (tokens - 500), sleep=self.sleep, deadline=deadline,
                             clock=lambda: self.now, max_completion_tokens=4096)

    def test_waits_only_until_enough_of_the_limit_is_back(self):
        client = self.client(3000, 3000, 3000, 3000)
        self.send(client, 3000)
        self.now += 10
        self.send(client, 3000)
        self.now += 10
        self.send(client, 3000)
        self.assertEqual(self.waits, [])
        # 9000 tokens in 20 seconds, of which 2667 are back: 6333 still count, and the next
        # request needs 3500. The 1833 too many come back in 14 seconds, not a whole minute.
        self.send(client, 3000)
        self.assertEqual(sum(self.waits), 14)

    def test_a_wait_keeps_the_current_step_on_screen_and_ends_with_it(self):
        self.doCleanups()  # the real _progress, writing to stderr
        output, step = io.StringIO(), "Web sync is reading the page (part 2 of 3). 14 found so far"
        with patch("website_import.sys.stderr", output):
            website_import._progress(step)
            website_import._wait_visibly(11, self.sleep)
        shown = [line.removeprefix("[progress] ") for line in output.getvalue().splitlines()]
        self.assertEqual(shown, [
            step, f"{step}. Continuing in 11 seconds", f"{step}. Continuing in 6 seconds",
            f"{step}. Continuing in 1 second", step,
        ])
        self.assertEqual(sum(self.waits), 11)

    def test_requests_older_than_a_minute_do_not_count(self):
        client = self.client(7000, 7000)
        self.send(client, 7000)
        self.now += 61
        self.send(client, 7000)
        self.assertEqual(self.waits, [])

    def test_a_request_larger_than_the_limit_goes_out_when_nothing_else_counts(self):
        client = self.client(3000, 9000)
        self.send(client, 3000)
        self.send(client, 9000)
        self.assertEqual(sum(self.waits), 23)  # until the first 3000 are back
        self.assertEqual(len(self.sent_at), 2)

    def test_a_wait_past_the_time_budget_stops_without_waiting(self):
        client = self.client(7000)
        self.send(client, 7000)
        with self.assertRaisesRegex(_NoTimeToWait, "WEBSITE_IMPORT_TIME_BUDGET_ERROR"):
            self.send(client, 7000, deadline=self.now + 60)
        self.assertEqual(self.waits, [])

    def test_a_key_with_a_higher_limit_sets_it(self):
        for value, limit in (("30000", 30000), ("", 8000), ("0", 8000), ("lots", 8000)):
            with patch.dict("website_import.os.environ", {"GROQ_TOKENS_PER_MINUTE": value}):
                self.assertEqual(website_import._tokens_per_minute(), limit)

    def test_repeated_refusals_outlast_the_minute_when_groqs_hint_is_too_short(self):
        # Groq said 6 seconds three times in a row on a real run; that was too short.
        refusal = _ProviderError(429, "rate_limit_exceeded", "Rate limit reached. Retry after 6 seconds.")
        client = _ScriptedGroq(refusal, refusal, refusal, refusal, [])
        _groq_request(client, "", "page", sleep=self.sleep, deadline=None, clock=lambda: self.now, max_completion_tokens=4096)
        self.assertGreater(self.now - 1000, 60)


if __name__ == "__main__":
    unittest.main()
