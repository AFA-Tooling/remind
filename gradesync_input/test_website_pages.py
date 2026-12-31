"""Reading a course website beyond its home page, with a scripted model and no network."""

import json
import os
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import website_import as reader
import website_pages as pages

URL = "https://course.example.edu/fa26/"


def _table(headings, *rows):
    cells = lambda row, tag: "".join(f"<{tag}>{cell}</{tag}>" for cell in row.split("|"))
    return f"<table><tr>{cells(headings, 'th')}</tr>{''.join(f'<tr>{cells(row, chr(116) + chr(100))}</tr>' for row in rows)}</table>"


def _menu(*links):
    return "<nav>" + "".join(f'<a href="{href}">{text}</a> ' for text, href in links) + "</nav>"


class _Model:
    """Answers the three kinds of request; keeps what it was asked."""

    def __init__(self, picks=None, items=(), second=()):
        self.picks, self.items, self.second = picks or {}, list(items), list(second)
        self.asked = {"pages": [], "reading": [], "second": []}

    def __call__(self, _client, system_prompt, content, **_limits):
        if system_prompt == pages.PAGES_SYSTEM_PROMPT:
            kind, answer = "pages", self.picks(content) if callable(self.picks) else self.picks
        elif system_prompt.startswith(reader.SECOND_LOOK_SYSTEM_PROMPT):
            kind, answer = "second", {"items": self.second}
        else:
            kind, answer = "reading", {"layout": "Rows are days.", "items": self.items}
        self.asked[kind].append(content)
        if isinstance(answer, Exception):
            raise answer
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=json.dumps(answer)))])


class SiteTests(unittest.TestCase):
    def read(self, model, home, others=None, url=URL, typed=""):
        """The assignments an import finds, by title."""
        self.loaded = []

        def fetch_page(address, **_options):
            self.loaded.append(address)
            if address not in (others or {}):
                raise RuntimeError("HTTP 404")
            return others[address], address

        with (
            patch("website_import._groq_request", side_effect=model), patch("website_import.fetch_page", side_effect=fetch_page),
            patch("website_import.fetch_course_page", return_value=(home, url)), patch("website_resources.add_resources", return_value=True),
            patch("website_import._log"), patch("website_import._progress"),
        ):
            self.result = reader.import_course_website(url, typed, client=SimpleNamespace(chat=None), sleep=lambda _s: None)
        return {a["title"]: a for a in self.result["assignments"]}

    # --- the menu ---

    def test_the_menu_holds_the_sites_other_pages_about_the_whole_course(self):
        page = _menu(
            ("Home", "/fa26/"), ("Labs", "/fa26/labs/"), ("&#128220; Syllabus", "/fa26/syllabus/"), ("Labs again", "/fa26/labs/index.html#top"),
            ("Ed", "https://edstem.org/"), ("Slides", "/fa26/slides.pdf"), ("Spring 2025", "/sp25/"), ("Course catalog", "/"),
        ) + '<script>document.write(\'<a href="/fa26/made-up/">Script</a>\')</script>'
        links = pages.menu_links(page, URL, term="Fall 2026")
        self.assertEqual([text for text, _url in links], ["Labs", "📜 Syllabus"])

    def test_the_menu_leaves_out_pages_of_a_single_assignment(self):
        page = _menu(
            ("Assignments", "/fa26/assignments/"), ("Project schedule", "/fa26/projects/schedule/"), ("Lab 1", "/fa26/labs/lab01/"),
            ("Story", "/fa26/proj2/story/"), ("Policies", "/fa26/proj2/policies/"), ("Linked Lists", "/fa26/hw/lists/"), ("The Game of Hog (due Thu 9/17)", "/fa26/hog/"),
            ("page", "/fa26/unit1/"), ("page", "/fa26/unit2/"), ("Week 5 notes", "/fa26/week5/"),
        )
        self.assertEqual([text for text, _url in pages.menu_links(page, URL)], ["Assignments", "Project schedule"])

    def test_pages_named_after_the_work_are_read_without_the_models_help(self):
        home = _menu(("Staff", "/fa26/staff/"), ("Calendar", "/fa26/calendar/"), ("Past exams", "/fa26/exams/"),
                     ("Office Hours Calendar", "/fa26/oh/")) + "<p>Welcome to Fall 2026</p>"
        with patch("website_import._log"):
            for answer in (RuntimeError("model is down"), {"work": "none"}, {"work": [99, "x", None]}, ["no"]):
                with self.subTest(answer=answer), patch("website_import._groq_request", side_effect=_Model(answer)):
                    site = pages.Site(home, URL, "Fall 2026")
                    site.choose(object(), sleep=None, deadline=None, clock=None)
                    self.assertEqual([name for name, _url in site.work], ["Calendar"])
                    self.assertEqual(site.study, [])

    def test_the_model_picks_pages_with_other_names(self):
        home = _menu(("Staff", "/fa26/staff/"), ("What you will do", "/fa26/todo/"), ("Readings", "/fa26/text/")) + "<p>Fall 2026</p>"
        model = _Model({"work": ["2"], "study": [3]}, items=[["Essay 1", None, "homework", None, None, None]],
                       second=[["Essay 1", None, "homework", "9/18", "9/4", None]])
        found = self.read(model, home + "<p>Essay 1</p>", {
            URL + "todo/": _table("Work|Out|Due", "Essay 1|Fri 9/4|Fri 9/18"), URL + "text/": "<p>Chapter 1</p>",
        })
        self.assertIn("2. What you will do (/fa26/todo/)", model.asked["pages"][0])
        self.assertEqual((found["Essay 1"]["due"], found["Essay 1"]["release"]), ("2026-09-18", "2026-09-04"))
        self.assertEqual(self.result["pages_crawled"], 3)

    # --- which page is read in full ---

    SCHEDULE = _table("Date|Lecture|Work", "Tue 9/1|Intro|HW 1 released", "Tue 9/15|Trees|HW 1 due, HW 2 released", "Tue 9/29|Heaps|HW 2 due, HW 3 released",
                      "Tue 10/13|Graphs|HW 3 due, HW 4 released", "Tue 10/27|Sorting|HW 4 due")

    def test_a_schedule_on_a_page_of_its_own_is_the_one_read_in_full(self):
        items = [[f"Homework {n}", None, "homework", due, out, None]
                 for n, (due, out) in enumerate((("9/15", "9/1"), ("9/29", "9/15"), ("10/13", "9/29"), ("10/27", "10/13")), 1)]
        model = _Model(items=items)
        found = self.read(model, _menu(("Schedule", "/fa26/schedule/")) + "<p>Fall 2026. Welcome! HW 1 is out, due 9/15.</p>",
                          {URL + "schedule/": self.SCHEDULE})
        self.assertEqual(len(model.asked["reading"]), 1)
        self.assertIn("Heaps", model.asked["reading"][0])
        self.assertNotIn("Welcome!", model.asked["reading"][0])
        self.assertEqual([a["due"] for a in found.values()], ["2026-09-15", "2026-09-29", "2026-10-13", "2026-10-27"])
        self.assertEqual(found["Homework 2"]["release"], "2026-09-15")

    def test_the_home_page_stays_the_one_read_in_full_when_it_has_the_schedule(self):
        model = _Model(items=[])
        self.read(model, _menu(("Assignments", "/fa26/hw/")) + self.SCHEDULE, {URL + "hw/": "<ul><li>HW 1 Trees (due 9/15)</li></ul>"})
        self.assertIn("Heaps", model.asked["reading"][0])
        self.assertNotIn("(due 9/15)", model.asked["reading"][0])

    def test_a_page_kept_from_another_term_is_not_read_for_dates(self):
        old = {"weekdays": "<p>Tue 9/3 HW 1 out</p><p>Tue 9/10 HW 1 due</p><p>Tue 9/17 HW 2 due</p>",
               "its title": "<title>Fall 2024 Schedule</title><p>HW 1 due 9/10</p>"}
        for how, page in old.items():
            with self.subTest(how):
                model = _Model(items=[["Homework 1", None, "homework", None, None, None]])
                found = self.read(model, _menu(("Schedule", "/fa26/schedule/")) + "<p>Fall 2026</p><p>HW 1</p>", {URL + "schedule/": page})
                self.assertEqual((found["Homework 1"]["due"], found["Homework 1"].get("release")), (None, None))
                self.assertFalse(any("9/10" in text for text in model.asked["second"]))

    def test_a_page_that_cannot_be_read_is_only_skipped(self):
        found = self.read(_Model(items=[["Homework 1", None, "homework", "9/15", None, None]]),
                          _menu(("Syllabus", "/fa26/syllabus/")) + "<p>Fall 2026</p><p>HW 1 due 9/15</p>")
        self.assertEqual(found["Homework 1"]["due"], "2026-09-15")
        self.assertEqual((self.result["pages_crawled"], self.result["pages_skipped"]), (1, 1))

    def test_the_term_can_come_from_another_page(self):
        found = self.read(_Model(items=[["Lab 1", None, "lab", "2/12", "2/5", None]]),
                          _menu(("Schedule", "/schedule/")) + "<p>Welcome to Biology!</p>",
                          {"https://course.example.edu/schedule/": "<title>Schedule | Spring 2026</title>" + _table("Date|Lab", "Thu 2/5|Lab 1 (due 2/12)", "Tue 2/10|Cells", "Thu 2/12|Genes")},
                          url="https://course.example.edu/")
        self.assertEqual((self.result["website_term"], found["Lab 1"]["due"]), ("Spring 2026", "2026-02-12"))

    # --- what the other pages add ---

    HOME = _menu(("Labs", "/fa26/labs/"), ("Projects", "/fa26/projects/")) + "<p>Fall 2026</p>" + _table(
        "Date|Lecture|Lab|Work", "Mon 9/14|Lists|Lab 1: Welcome|", "Wed 9/16|Trees|Lab 2: Trees|Project 1 due", "Mon 9/21|Heaps|Lab 3: Heaps|",
        "Wed 9/23|Graphs|Lab 4: Graphs (Optional)|")
    LABS = """<h1>Labs</h1><p>Labs are graded, with the exception of Lab 1. Monday labs are due the following Thursday at 11:59 PM, and
        Wednesday labs are due the following Tuesday. No late labs are accepted.</p>"""
    FIRST = [*([f"Lab {n}", None, "lab", None, day, None] for n, day in enumerate(("9/14", "9/16", "9/21", "9/23"), 1)),
             ["Project 1", None, "project", "9/16", None, None]]

    def test_a_rule_for_every_lab_gives_no_due_dates(self):
        model = _Model(items=self.FIRST)
        found = self.read(model, self.HOME, {URL + "labs/": self.LABS})
        self.assertEqual({title: (a.get("release"), a["due"], a.get("review_reasons")) for title, a in found.items()}, {
            "Lab 1": ("2026-09-14", None, None), "Lab 2": ("2026-09-16", None, None), "Lab 3": ("2026-09-21", None, None),
            "Lab 4": ("2026-09-23", None, None), "Project 1": (None, "2026-09-16", None)})
        self.assertFalse(any("Monday labs" in asked for asked in model.asked["second"]))

    def test_nor_does_a_date_that_the_model_worked_out_from_it(self):
        home = _menu(("Policies", "/fa26/policies/")) + "<p>Fall 2026</p>" + _table(
            "Date|Topic|Homework", "Tue 9/1|Sets|HW 1", "Thu 9/3|Proofs|", "Tue 9/8|Induction|HW 2", "Thu 9/10|Trees|", "Tue 9/15|Graphs|HW 3", "Thu 9/17|Paths|")
        items = [[f"Homework {n}", None, "homework", due, out, None] for n, (due, out) in enumerate((("9/3", "9/1"), ("9/10", "9/8"), ("9/17", "9/15")), 1)]
        released = ("2026-09-01", "2026-09-08", "2026-09-15")
        for policies, dues in (("Homework is assigned after lecture on Tuesday of each week. It is due the following Thursday at 6:00pm.", (None, None, None)),
                               ("Homework is worth 20% of the grade.", ("2026-09-03", "2026-09-10", "2026-09-17"))):
            with self.subTest(policies):
                found = self.read(_Model(items=items), home, {URL + "policies/": f"<p>{policies}</p>"})
                self.assertEqual([(a["release"], a["due"]) for a in found.values()], list(zip(released, dues)))

    def test_a_quiz_with_a_line_of_its_own_is_not_lost(self):
        policies = "<p>Quiz 1: Thursday, 9/24/2026</p><p>Quiz 2: Tuesday, 12/1/2026</p><p>Quiz 3: more on 12/8 in lecture</p>"
        found = self.read(_Model(items=[["Homework 1", None, "homework", "9/15", None, None]]),
                          _menu(("Policies", "/fa26/policies/")) + "<p>Fall 2026</p><p>HW 1 due 9/15</p>", {URL + "policies/": policies})
        self.assertEqual({title: a["due"] for title, a in found.items()}, {"Homework 1": "2026-09-15", "Quiz 1": "2026-09-24", "Quiz 2": "2026-12-01"})
        self.assertNotIn("review_reasons", found["Quiz 1"])  # the page states its day

    def test_another_page_fills_in_dates_the_schedule_leaves_out(self):
        projects = _table("Title|Spec|Release Date|Due Date", "Project 1: Maze|Spec|Friday, 9/4|Wednesday, 9/16",
                          "Project 2: Artifact|Project 2 Artifact Instructions|Wednesday, 9/16|Friday, 10/2",
                          "Project 2: Talk|Project 2 Presentation Instructions|Wednesday, 9/16|Monday, 10/5 and Tuesday, 10/6 during lab",
                          "Project 2 Party|Room 1|Wednesday, 9/16|Friday, 9/25")
        second = [["Project 1", None, "project", "9/16", "9/4", None], ["Project 2 Artifact", None, "project", "10/2", "9/16", None],
                  ["Project 2 Presentation", None, "project", "10/5", "9/16", None], ["Project 2 Party", None, "project", "9/25", None, None]]
        found = self.read(_Model(items=self.FIRST, second=second), self.HOME, {URL + "projects/": projects})
        self.assertEqual({title: (a["release"], a["due"]) for title, a in found.items() if title.startswith("Project")}, {
            "Project 1": ("2026-09-04", "2026-09-16"), "Project 2 Artifact": ("2026-09-16", "2026-10-02"),
            "Project 2 Presentation": ("2026-09-16", "2026-10-06"),  # due on the last of its days
        })

    def test_a_stated_deadline_comes_before_the_day_of_a_row(self):
        home = _menu(("Syllabus", "/fa26/syllabus/")) + "<p>Fall 2026</p>" + _table("Date|Exam", "Fri 9/25|Quest 1", "Fri 10/2|Quest 2")
        syllabus = _table("Exam|Opens|Due", "Quest 1|Fri 9/25, 5 PM|Sun 9/27, 11:59 PM", "Quest 2|Fri 10/2, 5 PM|Sun 10/4, 11:59 PM")
        found = self.read(_Model(items=[["Quest 1", None, "quiz", "9/25", None, None], ["Quest 2", None, "quiz", "10/2", None, None]]),
                          home, {URL + "syllabus/": syllabus})
        self.assertEqual({title: a["due"] for title, a in found.items()}, {"Quest 1": "2026-09-27", "Quest 2": "2026-10-04"})

    def test_two_names_for_one_project_become_one_item(self):
        home = _menu(("Projects", "/fa26/projects/")) + "<p>Fall 2026</p>" + _table("Date|Work", "Fri 10/30|Final Project released", "Mon 12/7|Final Project due")
        projects = _table("Title|Release Date|Due Date", "Project 5: Final Project|Friday, 10/30|Monday, 12/7", "Project 5: Oral Exams|Monday, 12/7 to Friday, 12/11|Friday, 12/11")
        items = [["Project 5", None, "project", "12/7", "10/30", None], ["Final Project", None, "other", "12/7", "10/30", None]]
        model = _Model(items=items, second=[["Final Project Oral Exams", None, "exam", "12/11", None, None]])
        found = self.read(model, home, {URL + "projects/": projects})
        self.assertNotIn("Project 5", model.asked["second"][0])
        self.assertEqual({title: a["due"] for title, a in found.items()}, {"Final Project": "2026-12-07", "Final Project Oral Exams": "2026-12-11"})
        self.assertEqual((found["Final Project"]["type"], found["Final Project"]["release"]), ("project", "2026-10-30"))

    PROJECTS = _table(
        "Title|Instructions / Spec|Release Date|Due Date",
        "Project 4: Tech in Context|Project 4 Research Document Instructions|Wednesday, 10/21|Wednesday, 10/28",
        "Project 4: Tech in Context|Project 4 Artifact Instructions|Wednesday, 10/21|Friday, 11/13",
        "Project 4: Tech in Context|Project 4 Peer Comments Instructions|Monday, 11/16|Friday, 11/20",
        "Project 5: Proposals|Project 5 Proposal Instructions|Friday, 10/30|Friday, 11/6",
        "Project 5: Proposal Meetings|Project 5 Proposal Instructions|Mon, Tue, Thu, Fri, 11/9–11/13|Friday, 11/13",
        "Project 5: Final Project|Project 5 Instructions|Friday, 10/30|Monday, 12/7", "Project 5: Oral Exams||RRR Week 12/7–12/11|Friday, 12/11")
    PARTS = {"Project 4 Research Document": "2026-10-28", "Project 4 Artifact": "2026-11-13", "Project 4 Peer Comments": "2026-11-20",
             "Final Project Proposals": "2026-11-06", "Final Project Proposal Meetings": "2026-11-13", "Final Project": "2026-12-07",
             "Final Project Oral Exams": "2026-12-11"}

    def test_the_parts_of_a_project_are_separate_items_however_the_model_names_them(self):
        home = _menu(("Projects", "/fa26/projects/"), ("Syllabus", "/fa26/syllabus/")) + "<p>Fall 2026</p>" + _table(
            "Date|Work", "Wed 10/21|Project 4 Released", "Fri 10/30|Final Project Released", "Fri 11/6|Final Project Proposals Due",
            "Fri 11/13|Project 4 Artifact Due", "Fri 11/20|Project 4 Peer Comments Due", "Mon 12/7|Final Project Due")
        syllabus = _table("Project|Weight", "Project 4: Tech in Context (Part 1: Research Document, Part 2: Artifact, Part 3: Peer Comments)|50 points")
        project = lambda name, due=None: [name, None, "project", due, None, None]
        final = [project("Final Project Proposals", "11/6"), project("Final Project", "12/7")]
        for answer, items, second in (
            ("two of one name", [project("Project 4", "11/13"), project("Project 4", "11/20"), *final], ()),
            ("the parts without their dates", [project("Project 4", "11/13"), project("Project 4", "11/20"), *final],
             [project(name) for name in ("Project 4 Research Document", "Project 4 Artifact", "Project 4 Peer Comments")]),
            ("only the project", [project("Project 4"), project("Project 5", "12/7")], ()),
            ("the first part", [project("Project 4", "10/28"), *final], [project("Project 4 Artifact", "11/13")]),
            ("the parts", [project(name, f"{int(day[5:7])}/{int(day[8:])}") for name, day in self.PARTS.items()], ()),
            ("the parts in other words", [project({"Project 4 Artifact": "Project 4 Artifacts", "Final Project Oral Exams": "Oral Exams"}.get(name, name),
                                                  f"{int(day[5:7])}/{int(day[8:])}") for name, day in self.PARTS.items()], ()),
        ):
            with self.subTest(answer):
                found = self.read(_Model(items=items, second=second), home, {URL + "projects/": self.PROJECTS, URL + "syllabus/": syllabus})
                self.assertEqual(len(self.result["assignments"]), len(found), "no name is there twice")
                self.assertEqual({title: a["due"] for title, a in found.items()}, self.PARTS)

    def test_practice_exams_that_count_are_listed_as_what_they_count_as(self):
        home = _menu(("Labs", "/fa26/labs/")) + "<p>Fall 2026</p>" + _table(
            "Date|Lab", "Mon 9/14|Lab 1. Lists", "Wed 9/16|Practice Midterm (no code)", "Mon 9/21|Practice Midterm (fractal)")
        labs = self.LABS + "<p>The graded labs include two practice exam labs, which are graded based on completion only.</p>"
        items = [["Lab 1", None, "lab", None, "9/14", None], ["Practice Midterm (No Code)", None, "midterm", "9/16", None, None]]
        found = self.read(_Model(items=items), home, {URL + "labs/": labs})
        self.assertEqual({title: (a["type"], a["release"], a["due"]) for title, a in found.items() if title != "Lab 1"}, {
            "Practice Midterm (No Code)": ("lab", "2026-09-16", None), "Practice Midterm (Fractal)": ("lab", "2026-09-21", None)})
        # Without that sentence they are only practice.
        found = self.read(_Model(items=items[:1]), home, {URL + "labs/": self.LABS})
        self.assertEqual(list(found), ["Lab 1"])

    def test_each_date_says_where_it_was_found_in_the_words_of_the_site(self):
        home = _menu(("Syllabus", "/fa26/syllabus/"), ("Labs", "/fa26/labs/")) + "<p>Fall 2026</p>" + _table(
            "Date|Lab|Exam", '9/14 Mon|<a href="/fa26/labs/lab01/">Lab 1. Lists &amp; HOFs</a>|', "9/21 Mon|Lab 2. Trees|", "9/25 Fri||QUEST 1")
        syllabus = _table("Exam|Release|Due", "Quest 1|FRI 9/25 @ 5 PM|SUN 9/27 @ 11:59 PM")
        items = [["Lab 1", None, "lab", None, "9/14", None], ["Lab 2", None, "lab", None, "9/21", None], ["Quest 1", None, "quiz", "9/25", None, None]]
        found = self.read(_Model(items=items), home, {
            URL + "syllabus/": syllabus, URL + "labs/": self.LABS, URL + "labs/lab01/": "<title>Lab 1</title><p>Due at: Friday, September 18th, 11:59PM</p>"})
        source = lambda title, key: (found[title][key]["page"], found[title][key]["url"], found[title][key]["text"])
        row = "Exam: Quest 1 | Release: FRI 9/25 @ 5 PM | Due: SUN 9/27 @ 11:59 PM"
        for key, day in (("due_source", "2026-09-27"), ("release_source", "2026-09-25")):
            self.assertEqual((found["Quest 1"][key[:-7]], source("Quest 1", key)), (day, ("Syllabus", URL + "syllabus/", row)))
        self.assertEqual(source("Lab 1", "due_source"), ("Assignment Page", URL + "labs/lab01/", "Friday, September 18th"))
        self.assertEqual(source("Lab 1", "release_source"), ("Home Page", URL, "Date: 9/14 Mon | Lab: Lab 1. Lists & HOFs"))
        self.assertEqual((found["Lab 2"]["due"], found["Lab 2"].get("due_source")), (None, None))

    def test_meetings_that_two_pages_name_differently_are_one_item(self):
        # The home page has "Final Project Meetings" on four days, the Projects page "Project 5: Proposal Meetings".
        home = _menu(("Projects", "/fa26/projects/")) + "<p>Fall 2026</p>" + _table("Date|Assignment", "Fri 11/6|Final Project Proposals Due",
            *(f"{day}|Final Project Meetings" for day in ("Mon 11/9", "Tue 11/10", "Thu 11/12")), "Fri 11/13|Final Project Meetings Proj 4 Artifact Due", "Mon 12/7|Final Project Due")
        projects = _table("Title|Release Date|Due Date", "Project 4: Tech|Wednesday, 10/21|Friday, 11/13", "Project 5: Proposals|Friday, 10/30|Friday, 11/6",
                          "Project 5: Proposal Meetings|Mon, Tue, Thu, Fri, 11/9–11/13|Friday, 11/13", "Project 5: Final Project|Friday, 10/30|Monday, 12/7")
        rest = [["Project 4 Artifact", None, "project", "11/13", "10/21", None], ["Final Project Proposals", None, "project", "11/6", None, None], ["Final Project", None, "project", "12/7", None, None]]
        meetings = lambda *days: [["Final Project Meetings", None, "other", *day, None] for day in days]
        for name, answer in {"given out": meetings((None, "11/9"), (None, "11/10"), (None, "11/12")), "due": meetings(("11/9", None), ("11/10", None), ("11/12", None), ("11/13", None)),
                             "once": meetings(("11/13", "11/9")), "the other name": [["Project 5 Proposal Meetings", None, "project", "11/13", "11/9", None]], "left out": []}.items():
            with self.subTest(name):
                found = self.read(_Model(items=rest + answer), home, {URL + "projects/": projects})
                self.assertEqual([(a.get("release"), a["due"], a.get("review_reasons")) for title, a in found.items() if "Meeting" in title],
                                 [("2026-11-09", "2026-11-13", None)])  # once, by either name
                self.assertEqual(len(self.result["assignments"]), 4)

    def test_projects_the_schedule_names_by_topic_get_the_numbers_of_the_projects_page(self):
        link = lambda n, text: f'<a href="/fa26/projects/{n}/">{text}</a>'
        home = _menu(("Projects", "/fa26/projects/")) + "<p>Fall 2026</p>" + _table(
            "Date|Lecture|Project", f"Mon 8/31|SQL II|{link(1, 'SQL')} (due 9/10)", "Wed 9/23|Buffers|" + link(3, "Joins + QO") + " (Part 1 due 10/10) (Part 2 due 10/15)")
        projects = "".join(f"<p>{link(n, text)}</p>" for n, text in ((1, "Project 1: SQL"), (3, "Project 3: Joins and Query Optimization")))
        items = [["SQL", None, "project", "9/10", "8/31", None], ["Joins + QO", None, "project", "10/15", "9/23", None]]
        found = self.read(_Model(items=items), home, {URL + "projects/": projects})
        self.assertEqual({title: (a.get("release"), a["due"], a.get("review_reasons")) for title, a in found.items()}, {
            "Project 1": ("2026-08-31", "2026-09-10", None), "Project 3 Part 1": ("2026-09-23", "2026-10-10", None),
            "Project 3 Part 2": ("2026-09-23", "2026-10-15", None)})
        self.assertEqual(found["Project 1"]["due_source"]["text"], "Date: Mon 8/31 | Project: SQL (due 9/10)")
        # One name in common is no numbering: then the schedule's own names stay.
        found = self.read(_Model(items=items), home, {URL + "projects/": f"<p>{link(1, 'Project 1: SQL')}</p>"})
        self.assertIn("SQL", found)

    def test_a_project_is_not_named_after_its_proposals(self):
        # The model lists "Project 5" and the "Final Project Proposals", but no "Final Project".
        home = _menu(("Syllabus", "/fa26/syllabus/")) + "<p>Fall 2026</p><p>Project 5 is due on Monday, 12/7.</p>" + _table(
            "Date|Work", "Fri 11/6|Final Project Proposals Due", "Mon 12/7|Final Project Due")
        syllabus = _table("Project|Submission Deadline", "Project 5: Final Project Proposals|Fri 11/6", "Project 5: Final Project|Mon 12/7")
        items = [["Final Project Proposals", None, "project", "11/6", None, None], ["Project 5", None, "project", "12/7", None, None]]
        found = self.read(_Model(items=items), home, {URL + "syllabus/": syllabus})
        self.assertEqual({title: a["due"] for title, a in found.items()}, {"Final Project Proposals": "2026-11-06", "Final Project": "2026-12-07"})

    # --- what the assignments' own pages say ---

    LINKED = _menu(("Labs", "/fa26/labs/"), ("Projects", "/fa26/projects/")) + "<p>Fall 2026</p>" + _table(
        "Date|Lab|Work", *(f'{day}|<a href="/fa26/labs/lab0{n}/">Lab {n}: {topic}</a>|{work}' for n, (day, topic, work) in enumerate((
            ("Mon 9/14", "Welcome", ""), ("Wed 9/16", "Trees", ""), ("Mon 9/21", "Heaps", ""),
            ("Wed 9/23", "Graphs", '<a href="/fa26/projects/maps/">Project 1</a> due')), 1)))
    LINKED_ITEMS = [*([f"Lab {n}", None, "lab", None, day, None] for n, day in enumerate(("9/14", "9/16", "9/21", "9/23"), 1)),
                    ["Project 1", None, "project", "9/23", None, None]]

    def with_own_pages(self, says, items=None, home=None, **answers):
        """The assignments found when their own pages say this: {"lab03": "Due at: Tuesday, September 29th"}."""
        own = {f"{URL}labs/{name}/": f"<title>Lab {int(name[3:])} | Course Fall 2026</title><h2>Lab {int(name[3:])}: Topic</h2><p>{text}</p>"
               for name, text in says.items() if name.startswith("lab")}
        own.update({f"{URL}projects/{name}/": page for name, page in says.items() if not name.startswith("lab")})
        return self.read(_Model(items=items or self.LINKED_ITEMS, **answers), home or self.LINKED,
                         {URL + "labs/": self.LABS, **own})

    def test_the_due_date_on_an_assignments_own_page_is_its_due_date(self):
        found = self.with_own_pages({
            "lab01": "Due at: No Submission", "lab02": "Due at: Tuesday, September 22nd, 2359 hrs", "lab03": "Due at: Tuesday, September 29th, 11:59PM"})
        self.assertEqual({title: (a.get("release"), a["due"], a.get("review_reasons")) for title, a in found.items()}, {
            "Lab 1": ("2026-09-14", None, None), "Lab 2": ("2026-09-16", "2026-09-22", None), "Lab 3": ("2026-09-21", "2026-09-29", None),
            "Lab 4": ("2026-09-23", None, None),  # no page of its own that can be read
            "Project 1": (None, "2026-09-23", None)})
        self.assertEqual(found["Lab 3"]["due_source"], {"page": "Assignment Page", "url": URL + "labs/lab03/", "text": "Tuesday, September 29th"})

    def test_it_is_used_as_it_stands_there(self):
        # September 29 was a Friday in 2023 and September 21 a Thursday: that is for the instructor to notice.
        for says, day in (("Friday September 29th", "2026-09-29"), ("Thursday, September 21st", "2026-09-21")):
            with self.subTest(says):
                lab = self.with_own_pages({"lab03": f"Due at: {says}, 23:59"})["Lab 3"]
                self.assertEqual((lab["release"], lab["due"], lab["due_source"]["text"], lab.get("review_reasons")), ("2026-09-21", day, says, None))

    def test_it_comes_before_the_schedules_due_date(self):
        page = "<title>Project 1: Maps</title><p>Due: {} @ 11:59pm</p>"
        for says, day, where in (("Friday, 9/25", "2026-09-25", "Assignment Page"), ("Wednesday, 9/23", "2026-09-23", "Assignment Page"),
                                 ("Thursday, 9/25", "2026-09-23", "Home Page")):  # no such day, and the schedule has one
            with self.subTest(says):
                project = self.with_own_pages({"maps": page.format(says)})["Project 1"]
                self.assertEqual((project.get("release"), project["due"], project["due_source"]["page"], project.get("review_reasons")), (None, day, where, None))

    def test_each_part_gets_its_own_deadline_from_the_projects_page(self):
        home = "<p>Fall 2026</p><p>" + "</p><p>".join(f'<a href="/fa26/projects/maps/">{name}</a>' for name in (
            "Project 1", "Project 1 Checkpoint", "Project 2A", "Project 2B")) + "</p>"
        # A long spec keeps its text in tables, which as rows would be cut short.
        code = "<table><tr><td>" + "<p>def draw(self): pass</p>" * 400 + "<p>Be sure to submit before the checkpoint deadline of Friday 9/11.</p></td></tr></table>"
        page = f"<title>Maps | Course</title><h2>Project 1: Maps</h2><p>Due: Friday 9/18 @ 11:59pm</p>{code}<p>Survey due Monday 9/21.</p>"
        items = [[name, None, "project", None, None, None] for name in ("Project 1", "Project 1 Checkpoint", "Project 2A", "Project 2B")]
        found = self.with_own_pages({"maps": page}, items, home)
        self.assertEqual((found["Project 1"]["due"], found["Project 1 Checkpoint"]["due"]), ("2026-09-18", "2026-09-11"))
        page = "<title>Project 2 | Course</title><h1>Project 2: Classify</h1><p>Part A Deadline: Friday, September 25, 11:59 PM</p><p>Part B Deadline: Thursday, October 8</p>"
        found = self.with_own_pages({"maps": page}, items, home)
        self.assertEqual([found[name]["due"] for name in ("Project 1", "Project 2A", "Project 2B")], [None, "2026-09-25", "2026-10-08"])

    def test_a_due_date_that_only_the_page_of_other_work_states(self):
        home = '<p>Fall 2026</p>' + _table("Date|Lab|Project", "Mon 9/21|Lab 3|", 'Wed 9/23||<a href="/fa26/projects/maps/">Project 1</a> (due 9/30)')
        items = [["Lab 3", None, "lab", None, "9/21", None], ["Project 1", None, "project", "9/30", "9/23", None]]
        page = "<title>Project 1: Maps</title>" + _table("Deliverable|Due Date", "Lab 3|{day} 11:59pm", "Code|Wed, Sep 30 11:59pm")
        lab = self.with_own_pages({"maps": page.replace("{day}", "Fri, Sep 25")}, items, home)["Lab 3"]
        self.assertEqual((lab["due"], lab.get("review_reasons")), ("2026-09-25", None))
        self.assertEqual(lab["due_source"], {"page": "Project 1 Page", "url": URL + "projects/maps/", "text": "Deliverable: Lab 3 | Due Date: Fri, Sep 25 11:59pm"})
        # September 25 was a Thursday last year, and a lab is not due before it comes out.
        for day in ("Thu, Sep 25", "Fri, Sep 18", "Sep 25"):
            self.assertIsNone(self.with_own_pages({"maps": page.replace("{day}", day)}, items, home)["Lab 3"]["due"], day)

    def test_a_page_about_other_work_gives_no_due_date(self):
        home = '<p>Fall 2026</p><p>Mon 9/21: <a href="/fa26/labs/lab03/">Project 4</a></p>'
        items = [["Project 4", None, "project", None, "9/21", None]]
        self.assertIsNone(self.with_own_pages({"lab03": "Due at: Tuesday, September 29th"}, items, home)["Project 4"]["due"])

    def test_an_assignments_page_that_cannot_be_read_changes_nothing(self):
        found = self.with_own_pages({})
        self.assertEqual((found["Lab 3"]["due"], found["Project 1"]["due"], self.result["pages_skipped"] > 0), (None, "2026-09-23", True))
        self.assertIn(URL + "labs/lab03/", self.loaded)


if __name__ == "__main__":
    unittest.main()
