"""Finding resources for assignments, with a scripted model and no network."""

import json
import os
import re
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import requests

import website_import as reader
import website_pages as pages
import website_resources as resources

URL = "https://bio.example.edu/fa26/"
PAGE = """
<nav><a href="/fa26/">Home</a> <a href="/fa26/readings/">Readings</a> <a href="/fa26/staff/">Staff</a>
<a href="https://other.example.com/">Elsewhere</a></nav>
<table><tr><th>Date</th><th>Topic</th><th>Material</th></tr>
<tr><td>9/1</td><td>Lecture 1: Cells</td><td><a href="/fa26/l1.pdf">Slides</a> <a href="https://youtu.be/one">Recording</a> <a href="/fa26/text/1.html">1.1</a></td></tr>
<tr><td>9/8</td><td>Lecture 2: Genetics</td><td><a href="https://youtu.be/two">Recording</a> <a href="/fa26/text/2.html">2.1</a>
  <a href="/fa26/hw/hw1-sol.pdf">HW 1 Solutions</a> <a href="/fa26/mice.csv">mice</a></td></tr>
<tr><td>9/29</td><td>Lecture 3: Evolution</td><td><a href="https://youtu.be/three">Recording</a></td></tr></table>
<p><a href="/fa26/hw/hw1/">Homework 1: Punnett Squares</a> due 9/15</p>
<p>Field Report due 9/20 <a href="/fa26/field-guide.pdf">Field Guide</a></p>
"""


def _item(title, due, url=URL, kind="homework", **more):
    return {"title": title, "due": due, "html_url": url, "type": kind, "resources": [], **more}


SECOND_LOOK = "A first catalog of the pages left these lines out"


class _Model:
    """Answers each kind of request from a script; a callable gets the request's text."""

    def __init__(self, study=(), catalog=None, use=()):
        self.answers = {
            pages.PAGES_SYSTEM_PROMPT: {"work": [], "study": list(study)},
            resources.CATALOG_SYSTEM_PROMPT: catalog or {},
            resources.MATCH_SYSTEM_PROMPT: {"use": list(use)},
        }
        self.requests = []

    def __call__(self, _client, system_prompt, content, **_limits):
        self.requests.append((system_prompt, content))
        answer = self.answers[system_prompt]
        if callable(answer):
            answer = answer(content)
        if isinstance(answer, Exception):
            raise answer
        text = answer if isinstance(answer, str) else json.dumps(answer)
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=text))])

    def asked(self, system_prompt):
        return [content for prompt, content in self.requests if prompt == system_prompt]


def _number_of(content, words):
    """The number a link has in the request, found by words next to it."""
    return int(content.split(words, 1)[1].split("#", 1)[1].split("]")[0].split()[0])


class ResourceTests(unittest.TestCase):
    def find(self, model, items, page=PAGE, other_pages=None, dead=()):
        fetched = []

        def fetch_page(url, **_options):
            fetched.append(url)
            if url not in (other_pages or {}):
                raise RuntimeError("HTTP 404")
            return other_pages[url], url

        limits = {"sleep": lambda _s: None, "deadline": None, "clock": lambda: 0}
        with (
            patch("website_import._groq_request", side_effect=model),
            patch("website_import.fetch_page", side_effect=fetch_page),
            patch("website_import._log"), patch("website_import._progress"),
            patch("website_resources._opens", side_effect=lambda url, _session: url not in dead),
        ):
            site = pages.Site(page, URL, "Fall 2026")
            site.choose(object(), **limits)
            finished = resources.add_resources(items, site, site.home.lines, site.home.links, object(), session=None, **limits)
        self.fetched = fetched
        return finished, {item["title"]: [(r["resource_type"], r["resource_name"], r["link"]) for r in item["resources"]]
                          for item in items}

    @staticmethod
    def catalog(content):
        """What the page above has, by the numbers the request gave its links."""
        slides, one, text = (_number_of(content, words) for words in ("[Slides", "Cells", "[1.1"))
        return {"topics": [
            ["9/1", "Lecture 1", "Cells", [[slides, "Slides", None], [one + 1, "Video", None], [text, "Reading", "Ch 1.1: The Cell"]]],
            ["9/8", "Lecture 2", "Genetics", [[_number_of(content, "Genetics"), "Video", None], [str(_number_of(content, "[2.1")), "Reading", "2.1"]]],
            ["9/29", "Lecture 3", "Evolution", [[_number_of(content, "Evolution"), "Video", None]]],
        ], "extras": [[_number_of(content, "Field Report"), "Reading", "Field Report Guide"]]}

    def test_each_assignment_gets_its_page_then_readings_then_the_lecture(self):
        items = [_item("Homework 1", "2026-09-15", "https://bio.example.edu/fa26/hw/hw1/"),
                 _item("Field Report", "2026-09-20"), _item("Survey", None)]
        model = _Model(catalog=self.catalog, use=[
            [1, "genetics", ["AB"], []], ["2", "field work", ["ab"], ["XA"]], [3, "survey", [], []],
        ])
        finished, found = self.find(model, items)
        self.assertTrue(finished)
        self.assertEqual(found, {
            "Homework 1": [
                ("Link", "Assignment Link", "https://bio.example.edu/fa26/hw/hw1/"),
                ("Reading", "Ch 2.1: Genetics", "https://bio.example.edu/fa26/text/2.html"),
                ("Video", "Lecture 1: Cells", "https://youtu.be/one"),  # taught since the last homework
                ("Slides", "Lecture 1: Cells (Slides)", "https://bio.example.edu/fa26/l1.pdf"),
                ("Video", "Lecture 2: Genetics", "https://youtu.be/two"),
            ],
            "Field Report": [
                ("Reading", "Field Report Guide", "https://bio.example.edu/fa26/field-guide.pdf"),
                ("Reading", "Ch 2.1: Genetics", "https://bio.example.edu/fa26/text/2.html"),
                ("Video", "Lecture 2: Genetics", "https://youtu.be/two"),
            ],
            "Survey": [],
        })
        # The request says what the site calls the work, so it is matched by subject.
        work = model.asked(resources.MATCH_SYSTEM_PROMPT)[0]
        self.assertIn("1. Homework 1 (Homework 1: Punnett Squares) | due 9/15", work)
        self.assertIn("AB. 9/8 Lecture 2: Genetics", work)

    def test_the_model_never_sees_solutions_or_an_assignments_own_page_as_material(self):
        model = _Model(catalog=self.catalog)
        self.find(model, [_item("Homework 1", "2026-09-15", "https://bio.example.edu/fa26/hw/hw1/")])
        text = model.asked(resources.CATALOG_SYSTEM_PROMPT)[0]
        self.assertIn("[HW 1 Solutions]", text)
        self.assertNotIn("Solutions #", text)
        self.assertNotIn("Punnett Squares #", text)

    def test_only_real_links_of_the_site_are_used(self):
        def catalog(content):
            answer = self.catalog(content)
            answer["topics"][1][3] += [[999, "Reading", "Made Up"], ["https://evil.example/", "Reading", "Address"],
                                       [_number_of(content, "[mice"), "Reading", "Data"], [None, "Video", None]]
            answer["extras"] += [[998, "Slides", "Made Up"], "nonsense"]
            return answer
        _finished, found = self.find(
            _Model(catalog=catalog, use=[[1, "genetics", ["AB", "ZZ", 7], ["XZ"]]]), [_item("Homework 1", "2026-09-15")],
        )
        self.assertEqual([link for _kind, _name, link in found["Homework 1"]],
                         ["https://bio.example.edu/fa26/text/2.html", "https://youtu.be/one", "https://bio.example.edu/fa26/l1.pdf", "https://youtu.be/two"])

    def test_a_lecture_brings_its_recording_its_pdf_and_named_materials(self):
        # As on UW's CSE 123, where the model may give only the PowerPoint file and "Materials".
        row = lambda n, day, topic, video: (
            f'<tr><td>{day}</td><td><span class="badge">LES 0{n}</span> {topic} <span class="badge">pre-class:</span> <a href="https://ed.example/{n}1">materials</a> '
            f'<span class="badge">in-class:</span> <a href="/fa26/l/{n}.pdf">pdf</a> <a href="/fa26/l/{n}.pptx">pptx</a> <a href="https://ed.example/{n}2">materials</a> '
            f'<a href="/fa26/l/{n}.zip">code</a>{video}</td></tr>')
        video = ' <a href="https://uw.hosted.panopto.com/Viewer.aspx?id=a">Lecture A</a> <a href="https://uw.hosted.panopto.com/Viewer.aspx?id=b">Lecture B</a>'
        page = f"<table><tr><th>Date</th><th>Topic</th></tr>{row(1, '9/1', 'Inheritance', video)}{row(2, '9/3', 'Polymorphism', '')}</table>"

        def catalog(content):
            lines = [line for line in content.split("\n") if "LES 0" in line]
            return {"topics": [[None, None, subject, [[_number_of(line, "[pptx"), "Slides", None], [_number_of(line, "[materials"), "Reading", "Materials"],
                                                      [_number_of(line.rsplit("[materials", 1)[1].join(["[materials", ""]), "[materials"), "Reading", "Materials"]]]
                               for line, subject in zip(lines, ("Inheritance", "Polymorphism"))], "extras": []}
        _finished, found = self.find(_Model(catalog=catalog, use=[[1, "classes", ["AB", "AA"], []]]), [_item("Homework 1", "2026-09-08")], page=page)
        self.assertEqual(found["Homework 1"], [
            ("Video", "LES 01: Inheritance", "https://uw.hosted.panopto.com/Viewer.aspx?id=a"),
            ("Slides", "LES 01: Inheritance (Slides)", "https://bio.example.edu/fa26/l/1.pdf"),
            ("Reading", "LES 01 Pre-Class Materials: Inheritance", "https://ed.example/11"),
            ("Reading", "LES 01 In-Class Materials: Inheritance", "https://ed.example/12"),
            ("Slides", "LES 02: Polymorphism", "https://bio.example.edu/fa26/l/2.pdf"),
            ("Reading", "LES 02 Pre-Class Materials: Polymorphism", "https://ed.example/21"),
            ("Reading", "LES 02 In-Class Materials: Polymorphism", "https://ed.example/22"),
        ])

    def test_a_recording_on_a_second_site_is_listed_too(self):
        # As on CS 61A; the model is asked for only one of them.
        page = ('<table><tr><th>Date</th><th>Lecture</th><th>Links</th></tr><tr><td>9/1</td><td>Lecture 1 <a href="/fa26/l1/">Functions</a></td>'
                '<td>Videos: <a href="https://www.askademia.org/bio1/playlists/functions">Askademia</a>, <a href="https://youtu.be/one">YouTube</a>, '
                '<a href="https://www.ted.com/talks/cells">A talk on cells</a></td></tr></table>')
        for first, second in ((("[YouTube", "https://youtu.be/one"), ("Askademia", "https://www.askademia.org/bio1/playlists/functions")),
                              (("[Askademia", "https://www.askademia.org/bio1/playlists/functions"), ("YouTube", "https://youtu.be/one"))):
            def catalog(content, text=first[0]):
                line = next(line for line in content.split("\n") if "[YouTube" in line)
                return {"topics": [["9/1", "Lecture 1", "Functions", [[_number_of(line, text), "Video", None]]]], "extras": []}
            _finished, found = self.find(_Model(catalog=catalog, use=[[1, "functions", ["AA"], []]]), [_item("Homework 1", "2026-09-08")], page=page)
            self.assertEqual(found["Homework 1"], [("Video", "Lecture 1: Functions", first[1]), ("Video", f"Lecture 1: Functions ({second[0]})", second[1])])

    def test_the_link_to_all_recordings_helps_lectures_without_their_own(self):
        # As on CS 10 and CS 162 (Askademia) and Data 8 ("Lecture Recordings").
        row = '<table><tr><th>Date</th><th>Lecture</th></tr><tr><td>9/1</td><td>Lecture 1: Cells <a href="/fa26/l1.pdf">Slides</a>{}</td></tr></table>'

        def catalog(content):
            line = next(line for line in content.split("\n") if "[Slides" in line)
            return {"topics": [["9/1", "Lecture 1", "Cells", [[_number_of(line, "[Slides"), "Slides", None]]]], "extras": []}

        def videos(link, own=""):
            _finished, found = self.find(_Model(catalog=catalog, use=[[1, "cells", ["AA"], []]]), [_item("Homework 1", "2026-09-08")], page=link + row.format(own))
            return [(name, url) for kind, name, url in found["Homework 1"] if kind == "Video"]
        askademia = "https://www.askademia.org/bio1/fa26"
        self.assertEqual(videos(f'<p>Lecture Recordings: <a href="{askademia}">Askademia</a></p>'), [("Lecture Recordings (Askademia)", askademia)])
        self.assertEqual(videos('<p><a href="https://canvas.example/courses/1/external_tools/2">Lecture Recordings</a></p>'),
                         [("Lecture Recordings", "https://canvas.example/courses/1/external_tools/2")])
        # The lecture's own recording is there already, or the link is just some channel.
        self.assertEqual(videos(f'<p><a href="{askademia}">Askademia</a></p>', ' <a href="https://www.askademia.org/bio1/fa26/1">Recording</a>'),
                         [("Lecture 1: Cells", "https://www.askademia.org/bio1/fa26/1")])
        self.assertEqual(videos('<p>Follow us: <a href="https://www.youtube.com/@bio">YouTube</a></p>'), [])

    def test_a_lecture_after_the_deadline_is_left_out(self):
        _finished, found = self.find(
            _Model(catalog=self.catalog, use=[[1, "evolution", ["AC", "AB"], []]]), [_item("Homework 1", "2026-09-15")],
        )
        self.assertNotIn("https://youtu.be/three", [link for _kind, _name, link in found["Homework 1"]])
        self.assertIn("https://youtu.be/two", [link for _kind, _name, link in found["Homework 1"]])

    def test_links_that_no_longer_open_are_dropped(self):
        _finished, found = self.find(
            _Model(catalog=self.catalog, use=[[1, "genetics", ["AB"], []]]),
            [_item("Homework 1", "2026-09-15", "https://bio.example.edu/fa26/hw/hw1/")],
            dead={"https://bio.example.edu/fa26/hw/hw1/", "https://youtu.be/two"},
        )
        self.assertEqual(found["Homework 1"], [("Reading", "Ch 2.1: Genetics", "https://bio.example.edu/fa26/text/2.html"),
                                               ("Video", "Lecture 1: Cells", "https://youtu.be/one"),
                                               ("Slides", "Lecture 1: Cells (Slides)", "https://bio.example.edu/fa26/l1.pdf")])

    def test_pages_from_the_menu_and_project_pages_are_read_too(self):
        project = _item("Project 1", "2026-09-30", "https://bio.example.edu/fa26/projects/1/", "project")
        model = _Model(study=[1], catalog={})
        self.find(model, [project], other_pages={
            "https://bio.example.edu/fa26/readings/": '<p>Week 2: <a href="/fa26/text/mendel.pdf">Mendel’s Paper</a></p>',
            "https://bio.example.edu/fa26/projects/1/":
                '<p>Watch the <a href="https://youtu.be/start">getting started video</a>.</p><p><a href="/fa26/x/">Unrelated</a></p>',
        })
        # Only the site's own pages are offered.
        self.assertEqual(model.asked(pages.PAGES_SYSTEM_PROMPT)[0].split("\n\n")[1],
                         "1. Readings (/fa26/readings/)\n2. Staff (/fa26/staff/)")
        self.assertEqual(self.fetched, ["https://bio.example.edu/fa26/readings/", "https://bio.example.edu/fa26/projects/1/"])
        text = model.asked(resources.CATALOG_SYSTEM_PROMPT)[0]
        self.assertIn("== The page “Readings”", text)
        self.assertIn("== From the page of Project 1", text)
        self.assertIn("[getting started video #", text)
        self.assertNotIn("Unrelated", text)

    def test_a_failure_keeps_the_assignments_and_their_own_pages(self):
        items = lambda: [_item("Homework 1", "2026-09-15", "https://bio.example.edu/fa26/hw/hw1/")]
        own = {"Homework 1": [("Link", "Assignment Link", "https://bio.example.edu/fa26/hw/hw1/")]}
        limit = RuntimeError("WEBSITE_IMPORT_DAILY_QUOTA_ERROR: used up")
        self.assertEqual(self.find(_Model(catalog=lambda _content: limit), items()), (False, own))
        # Answers of any other shape are no crash either.
        for answer in ("not json", "[1, 2]", {"topics": "none", "extras": 4}, {"topics": [[None, None, None, 5], 3, []]}):
            with self.subTest(answer=answer):
                self.assertEqual(self.find(_Model(catalog=answer), items())[1], own)

    def test_a_thin_catalog_is_asked_for_again(self):
        page = "".join(
            f'<p>Lecture {n}: Topic {n} <a href="/fa26/s{n}.pdf">Slides</a> <a href="/fa26/r{n}.html">Reading {n}</a></p>' for n in range(1, 13))
        topic = lambda n: [None, f"Lecture {n}", f"Topic {n}", [[2 * n - 1, "Slides", None]]]
        answers = iter([{"topics": []}, {"topics": [topic(1)]}, {"topics": [topic(n) for n in range(2, 13)]}])
        model = _Model(catalog=lambda _content: next(answers), use=[[1, "topic", ["AA"], []]])
        finished, found = self.find(model, [_item("Homework 1", "2026-09-15")], page=page)
        self.assertTrue(finished)
        self.assertEqual(len(model.asked(resources.CATALOG_SYSTEM_PROMPT)), 3)
        self.assertEqual(found["Homework 1"], [("Slides", "Lecture 1: Topic 1", "https://bio.example.edu/fa26/s1.pdf")])

    def test_lectures_left_out_of_the_catalog_get_a_second_look(self):
        # As on a real run: the model stopped after lecture 24 of 38, and a homework of December
        # was sent the readings of October, the newest ones it knew.
        days = ["8/26", "9/2", "9/9", "9/16", "9/23", "9/30", "10/7", "10/14", "10/21", "10/28", "11/4", "11/11"]
        page = "<h2>Schedule</h2>" + "".join(
            f'<p>{day} Lecture {n}: Topic {n} <a href="/fa26/l{n}/">Topic {n}</a> <a href="https://text.example.com/{n}/Cells_of_{n}.html">{n}.1</a></p>'
            for n, day in enumerate(days, 1))
        topic = lambda n: [days[n - 1], f"Lecture {n}", f"Topic {n}", [[2 * n - 1, "Page", None], [2 * n, "Reading", None]]]
        homework = _item("Homework 9", "2026-11-18", release="2026-11-12")

        def run(first, second):
            model = _Model(catalog=lambda content: {"topics": [topic(n) for n in (second if SECOND_LOOK in content else first)]}, use=[[1, "?", [], []]])
            finished, found = self.find(model, [homework], page=page)
            return finished, [name for _kind, name, _link in found["Homework 9"]], model.asked(resources.CATALOG_SYSTEM_PROMPT)

        finished, names, asked = run(range(1, 7), range(7, 13))
        self.assertTrue(finished)
        self.assertEqual(names, ["Ch 11.1: Cells of 11", "Ch 12.1: Cells of 12", "Lecture 11: Topic 11", "Lecture 12: Topic 12"])
        self.assertEqual(len(asked), 2)
        shown = asked[1].split("== End")[0]
        self.assertIn("Lecture 7:", shown)
        self.assertNotIn("Lecture 6:", shown)

        # Left out again: the instructor is told, and lectures of weeks ago don't stand in for the newest.
        finished, names, asked = run(range(1, 7), ())
        self.assertEqual((finished, names, len(asked)), (False, [], 2))

        # Even one is asked for again, but one or two the model leaves out twice are no loss.
        finished, names, asked = run([n for n in range(1, 13) if n != 8], ())
        self.assertEqual((finished, len(names), len(asked)), (True, 4, 2))
        self.assertEqual(asked[1].split("== End")[0].count("Lecture "), 1)
        self.assertEqual(len(run(range(1, 13), ())[2]), 1)

    def test_notes_picked_for_a_lecture_of_another_week_go_with_it(self):
        page = self.SCHEDULE + '<h2>Notes</h2><p><a href="/fa26/n/rows.pdf">Rows</a></p>'
        topics = [[day, f"Lecture {n}", name, [(name, 0, "Page", None)]]
                  for n, day, name in ((2, "9/4", "Tables"), (3, "9/16", "Functions"), (5, "9/23", "Groups"))]
        for lecture, expected in (("AA", ["Lecture 3: Functions", "Lecture 5: Groups"]), ("AC", ["Rows Notes", "Lecture 3: Functions", "Lecture 5: Groups"])):
            found = self.scheduled(topics, [[1, "tables", [lecture], ["XA"]]], [_item("Lab 6", "2026-09-29", kind="lab", release="2026-09-24")],
                                   [("Rows", "Reading", "Rows")], page)
            self.assertEqual([name for name, _link in found["Lab 6"]], expected)

    def test_a_last_lecture_without_readings_brings_the_one_before(self):
        # "Conclusion" alone helps nobody with the last homework.
        topics = [["9/16", "Lecture 3", "Functions", [("Functions", 0, "Page", None), ("8.1", 0, "Reading", None)]],
                  ["9/18", "Lecture 4", "Conclusion", [("Midterm 1 Review", 0, "Page", None)]]]
        found = self.scheduled(topics, [[1, "conclusion", ["AB"], []]], [_item("Homework 12", "2026-09-23", release="2026-09-18")])
        self.assertEqual([name for name, _link in found["Homework 12"]],
                         ["Ch 8: Functions and Tables", "Ch 8.1: Applying a Function", "Lecture 3: Functions", "Lecture 4: Conclusion"])

    def test_a_part_too_large_for_one_request_is_split(self):
        page = "".join(f'<p>Lecture {n}: Topic {n} <a href="/fa26/s{n}.pdf">Slides</a></p>' for n in range(1, 13))
        def catalog(content):
            if content.count("#") > 7:
                return reader._RequestTooLarge("too large")
            return {"topics": [[None, line.split(":")[0], line.split(": ")[1].split(" [")[0], [[_number_of(line, "["), "Slides", None]]]
                               for line in content.split("\n") if line.startswith("Lecture")]}
        model = _Model(catalog=catalog, use=[[1, "topic", ["AL"], []]])
        finished, found = self.find(model, [_item("Homework 1", "2026-09-15")], page=page)
        self.assertTrue(finished)
        self.assertEqual(found["Homework 1"], [("Slides", "Lecture 12: Topic 12", "https://bio.example.edu/fa26/s12.pdf")])

    def test_one_link_for_every_lecture_is_the_recording_of_none(self):
        page = "".join(f'<p>Lecture {n}: Topic {n} <a href="https://youtu.be/all">Videos</a> <a href="/fa26/r{n}.html">Reading {n}</a></p>' for n in range(1, 5))
        model = _Model(
            catalog=lambda content: {"topics": [
                [None, f"Lecture {n}", f"Topic {n}", [[_number_of(content, "[Videos"), "Video", None], [_number_of(content, f"[Reading {n}"), "Reading", f"Ch {n}"]]]
                for n in range(1, 5)]},
            use=[[1, "topic", ["AB"], []]])
        _finished, found = self.find(model, [_item("Homework 1", "2026-09-15")], page=page)
        self.assertEqual(found["Homework 1"], [("Reading", "Ch 2: Topic 2", "https://bio.example.edu/fa26/r2.html")])

    def test_extras_go_to_the_work_they_name_and_nothing_else_is_an_extra(self):
        names = ("HW1 Starter Guide", "HW2 Rust Version", "Discussion 0 Slides", "Course Policies", "Lecture 4 Slides",
                 "Microscope Reference Card", "Homework 1 Solutions", "Notes")
        page = "".join(f'<p>{name} <a href="/fa26/e{n}">Open</a></p>' for n, name in enumerate(names))
        model = _Model(catalog={"extras": [[n + 1, "Link", name] for n, name in enumerate(names)]},
                       # The model gives Homework 2's to the midterm, and leaves Homework 2 without.
                       use=[[1, "cells", [], ["XC"]], [2, "cells", [], []], [3, "midterm", [], ["XB"]]])
        _finished, found = self.find(model, [_item("Homework 1", None), _item("Homework 2", None), _item("Midterm 1", None)], page=page)
        self.assertEqual({title: [name for _kind, name, _link in links] for title, links in found.items()}, {
            "Homework 1": ["HW1 Starter Guide", "Microscope Reference Card"], "Homework 2": ["HW2 Rust Version"], "Midterm 1": [],
        })
        self.assertEqual(model.asked(resources.MATCH_SYSTEM_PROMPT)[0].split("EXTRAS\n")[1].split("\n\n")[0],
                         "XA. HW1 Starter Guide (Link)\nXB. HW2 Rust Version (Link)\nXC. Microscope Reference Card (Link)")

    def test_work_without_a_page_gets_its_handout_or_the_page_of_its_kind(self):
        page = """<nav><a href="/fa26/projects/">Projects</a> <a href="/fa26/exams/">Quizzes</a></nav>
            <p>Assignment 1 is due 9/15 <a href="/fa26/a1.pdf">handout</a></p>"""
        model = _Model(catalog=lambda content: {"extras": [[_number_of(content, "[handout"), "Reading", "Assignment 1 Handout"]]})
        _finished, found = self.find(model, [_item("Assignment 1", "2026-09-15"), _item("Project 2", None, kind="project"),
                                             _item("Final Project", None, kind="project"),
                                             _item("Quiz 1", None, kind="quiz")], page=page)
        self.assertEqual(found, {
            "Assignment 1": [("Link", "Assignment Link", "https://bio.example.edu/fa26/a1.pdf")],
            "Project 2": [("Link", "Projects Page", "https://bio.example.edu/fa26/projects/")],
            "Final Project": [("Link", "Projects Page", "https://bio.example.edu/fa26/projects/")],
            "Quiz 1": [],
        })

    def test_readings_listed_by_week_go_with_the_weeks_the_work_is_out(self):
        page = "".join(f'<p>Week {n} | {day}</p><p>Main: <a href="/fa26/w{n}.html">Essay {n}</a></p>'
                       for n, day in ((1, "8/31"), (2, "9/7"), (3, "9/14"), (4, "9/21"), (5, "9/28")))
        model = _Model(catalog=lambda content: {"topics": [
            [None, f"Week {n}", f"Topic {n}", [[_number_of(content, f"[Essay {n}"), "Reading", f"Essay {n}"]]] for n in range(1, 6)]})
        _finished, found = self.find(model, [
            _item("Project 1", "2026-09-25", kind="project", release="2026-09-10"), _item("Homework 1", "2026-09-04"),
            _item("Lab 1", None, kind="lab"), _item("Midterm 1", "2026-09-22", kind="exam"),
        ], page=page)
        self.assertEqual({title: [name for _kind, name, _link in links] for title, links in found.items()}, {
            "Project 1": ["Week 2 Reading: Essay 2", "Week 3 Reading: Essay 3"], "Homework 1": ["Week 1 Reading: Essay 1"],
            "Lab 1": [], "Midterm 1": [],
        })

    # --- material listed by week, as on CS 10's Readings page ---

    WEEKS = "<h1>Readings</h1>" + "".join(f"<h2>{week} Reading</h2>{body}" for week, body in (
        ("Week 2", '<p>Main: <a href="https://youtu.be/w2">Learning to Code</a></p>'),
        ("Week 4", '<p>Main:</p><p><a href="https://x.example.com/a">What Is an Algorithm?</a></p><p><a href="https://youtu.be/w4">Algorithms Shape Our World</a></p>'
                   '<p>Optional:</p><p><a href="https://x.example.com/b">Ten Famous Algorithms</a></p>'),
        ("Week 9", '<p>Main:</p><p><a href="https://x.example.com/c">Why Python Is a Great Language</a></p>'),
    ))

    def weekly(self, *rows, days=(("Week 2", "8/31"), ("Week 4", "9/14"), ("Week 9", "10/19")), items=()):
        """What work gets when the model catalogs the page above in `rows`: (week, subject, [(link, kind, name)])."""
        page = "".join(f"<p>{week} | {day}</p>" for week, day in days) + self.WEEKS
        def catalog(content):
            number = lambda text: int(re.split(r"\D", content.split(f"[{text} #", 1)[1], maxsplit=1)[0])
            return {"topics": [[None, week, subject, [[number(text), kind, name] for text, kind, name in material]] for week, subject, material in rows]}
        self.model = _Model(catalog=catalog)
        _finished, found = self.find(self.model, list(items), page=page)
        return {title: [(kind, name) for kind, name, _link in links] for title, links in found.items()}

    def test_a_week_with_links_on_several_lines_is_one_topic(self):
        found = self.weekly(
            ("Week 2", "Learning to Code", [("Learning to Code", "Video", None)]),
            ("Week 4", "What Is an Algorithm?", [("What Is an Algorithm?", "Reading", None), ("Algorithms Shape Our World", "Video", None),
                                                 ("Ten Famous Algorithms", "Reading", "Reading")]),
            ("Week 9", "Week 9", [("Why Python Is a Great Language", "Video", None)]),  # an article: nothing on the page calls it a video
            items=[_item("Project 1", "2026-09-18", kind="project", release="2026-09-10"), _item("Project 2", "2026-10-30", kind="project", release="2026-10-20")])
        # Each week's own links, by their names on the page, and the answer is not asked for again.
        self.assertEqual(len(self.model.asked(resources.CATALOG_SYSTEM_PROMPT)), 1)
        self.assertEqual(found, {
            "Project 1": [("Reading", "Week 4 Reading: What Is an Algorithm?"), ("Reading", "Week 4 Reading: Ten Famous Algorithms"),
                          ("Video", "Week 4: Algorithms Shape Our World")],
            "Project 2": [("Reading", "Week 9 Reading: Why Python Is a Great Language")],
        })

    def test_a_page_that_is_cut_keeps_the_headings_of_its_lines(self):
        lines = ["Readings", "Week 2 Reading", "Main:", "[A #1]", "Week 4 Reading", "Main:", "[B #2]", "[C #3]", "Optional:", "[D #4]",
                 "Project Videos", "[E #5]", "[F #6]", "Mon 9/14 | Lecture 5 [G #7]"]
        for place, over in {
            3: ["Week 2 Reading", "Main:"], 4: [], 5: ["Week 4 Reading"], 7: ["Week 4 Reading", "Main:"], 8: [], 9: ["Optional:"],
            10: [], 12: ["Project Videos"], 13: [],
        }.items():
            self.assertEqual(resources._headings_over(lines, place), over, lines[place])
        with patch("website_resources.PART_CHARS", 60):
            parts = resources._parts([("The page “Readings”", lines)])
        self.assertEqual(parts[1].split("\n")[:3], ["== The page “Readings”", "Week 4 Reading", "Main:"])

    def test_a_part_that_is_split_keeps_its_week(self):
        def catalog(content):
            return reader._RequestTooLarge("too large") if content.count(" #") > 3 else {}
        model = _Model(catalog=catalog)
        self.find(model, [_item("Project 1", "2026-09-18", kind="project")], page=self.WEEKS)
        halves = [content for content in model.asked(resources.CATALOG_SYSTEM_PROMPT) if content.count(" #") <= 3]
        self.assertTrue(any(re.search(r"Week 4 Reading\n(?:Main:|Optional:)?\n?\[", content) for content in halves))
        self.assertTrue(all("Reading" in content.split("\n", 2)[1] or content.split("\n")[1] == "Optional:" for content in halves))

    # --- guides, and practice exams ---

    def test_a_guide_goes_only_to_work_on_its_subject(self):
        names = ("Ana’s Guide to Solving Recursion Problems", "Bo’s For-Loop Guide", "Useful Sorting Blocks", "Python Cheat Sheet")
        page = "".join(f'<p>{name} <a href="/fa26/g{n}">Open</a></p>' for n, name in enumerate(names)) + "".join(
            f'<p>Lecture {n}: {name} <a href="/fa26/s{n}.pdf">Slides</a></p>' for n, name in ((1, "Recursion"), (2, "Sorting")))
        def use(content):  # the model hands them out in turn
            code = lambda name: re.search(rf"(X\w)\. {re.escape(name)}", content).group(1)
            return {"use": [[1, "lab", ["AA"], [code(names[0]), code(names[2])]], [2, "lab", ["AB"], [code(names[0]), code(names[1]), code(names[3])]]]}
        model = _Model(catalog=lambda content: {
            "topics": [[None, f"Lecture {n}", name, [[_number_of(content, name + " ["), "Slides", None]]] for n, name in ((1, "Recursion"), (2, "Sorting"))],
            "extras": [[n + 1, "Reference", name] for n, name in enumerate(names)]})
        model.answers[resources.MATCH_SYSTEM_PROMPT] = use
        _finished, found = self.find(model, [_item("Lab 1", "2026-09-15", kind="lab"), _item("Lab 2", "2026-09-22", kind="lab")], page=page)
        self.assertEqual({title: [name for _kind, name, _link in links] for title, links in found.items()}, {
            "Lab 1": ["Ana’s Guide to Solving Recursion Problems", "Useful Sorting Blocks", "Lecture 1: Recursion"],
            "Lab 2": ["Python Cheat Sheet", "Lecture 2: Sorting"],
        })

    def test_a_practice_exam_gets_only_what_is_on_its_subject(self):
        days = (("9/14", "Loops"), ("9/21", "Fractals"), ("9/28", "Writing Code"))
        page = "".join(f'<p>{day} Lecture {n}: {name} <a href="/fa26/s{n}.pdf">Slides</a></p>' for n, (day, name) in enumerate(days, 1))
        model = _Model(catalog=lambda content: {"topics": [
            [day, f"Lecture {n}", name, [[_number_of(content, f"{name} ["), "Slides", None]]] for n, (day, name) in enumerate(days, 1)]})
        _finished, found = self.find(model, [
            _item("Practice Midterm (Fractal)", "2026-10-06", kind="lab", release="2026-09-30"),
            _item("Practice Midterm (No Code)", "2026-10-06", kind="lab", release="2026-09-30")], page=page)
        self.assertEqual({title: [name for _kind, name, _link in links] for title, links in found.items()}, {
            "Practice Midterm (Fractal)": ["Lecture 2: Fractals"], "Practice Midterm (No Code)": []})

    def test_the_courses_video_tool_is_no_recording_of_a_single_lecture(self):
        # A sign-in page that every lecture links to: the slides say more.
        tool = "https://bcourses.example.edu/courses/12/external_tools/34"
        page = "".join(f'<p>Lecture {n}: {name} <a href="{tool}{more}">Video</a> <a href="/fa26/s{n}.pdf">Slides</a></p>'
                       for n, name, more in ((1, "Trees", ""), (2, "Heaps", "")))
        model = _Model(catalog=lambda content: {"topics": [
            [None, f"Lecture {n}", name, [[_number_of(content, "[Video"), "Video", None], [n + 1, "Slides", None]]]
            for n, name in ((1, "Trees"), (2, "Heaps"))]}, use=[[1, "trees", ["AA"], []]])
        _finished, found = self.find(model, [_item("Lab 1", "2026-09-15", kind="lab")], page=page)
        self.assertEqual(found["Lab 1"], [("Slides", "Lecture 1: Trees", "https://bio.example.edu/fa26/s1.pdf")])

    def test_names_are_titles_and_lecture_pages_are_not_readings(self):
        def named(name, text, address, line="[]", others=()):
            links = resources._Links()
            url = f"https://text.example.com/{address}"
            line = line.replace("[]", f"[{text}]")
            links.mark(line, sorted([(text, url), *others], key=lambda link: line.find(f"[{link[0]}]")), None)
            number = links.numbers[pages.page_key(url)]
            return resources._reading_name(name, text, url, links.chapter(number))

        for (name, text, address), expected in {
            ("Confidence_Intervals", "13.3", "chapters/13/3/Confidence_Intervals.html"): "Ch 13.3: Confidence Intervals",
            ("Ch 1.4: Designing Functions", "1.4", "14-designing.html"): "Ch 1.4: Designing Functions",
            ("Self-Study", "notes", "a.html"): "Self-Study", ("DPV 2.3-2.5", "§2.3", "dpv.pdf"): "DPV 2.3-2.5",
            # Only a number: the address says the rest, unless it is an ID or says no more.
            ("13.4", "[13.4]", "13/4/Using_Confidence_Intervals.html"): "Ch 13.4: Using Confidence Intervals",
            ("1.2 index", "1.2", "01/2/why-data-science/index.html"): "Ch 1.2: Why data science",
            ("8.3", "8.3", "08/3/Cross-Classifying_by_More_than_One.html"): "Ch 8.3: Cross-Classifying by More than One",
            ("1.6", "1.6", "16-higher-order-functions.html"): "Ch 1.6: Higher order functions",
            ("13.4", "13.4", "d/1dUlUg_4BUZrQ-t0aKLIFu9f2e3nh/view"): "Ch 13.4", ("13.4", "13.4", "13/4.html"): "Ch 13.4",
            ("Notes", "Notes", "fa26-lecture-three-slides.html"): "Notes",
            # A whole chapter, and the other ways pages write a number.
            ("programming-in-python", "3", "chapters/03/programming-in-python.html"): "Ch 3: Programming in python",
            ("Recursion", "Chapter 3", "a.html"): "Ch 3: Recursion", ("Chapter 3", "Chapter 3", "ch3/recursion.html"): "Ch 3: Recursion",
            ("Ch. 3", "Ch. 3", "ch3.html"): "Ch 3", ("Recursion", "Ch3", "a.html"): "Ch 3: Recursion",
            ("Recursion", "Sec. 4.2", "a.html"): "Sec 4.2: Recursion", ("Recursion", "3.1 – 3.4", "a.html"): "Ch 3.1–3.4: Recursion",
            ("Recursion", "Chapters 3 & 4", "a.html"): "Ch 3 & 4: Recursion", ("Recursion", "3.1 Recursion", "a.html"): "Ch 3.1: Recursion",
            ("3.1 Recursion", "3.1 Recursion", "a.html"): "Ch 3.1: Recursion", ("Recursion", "Textbook Ch. 3", "a.html"): "Ch 3: Recursion",
            ("Recursion", "Recursion", "chapters/03/recursion.html"): "Ch 3: Recursion", ("Trees", "Trees", "book/ch3.2.html"): "Ch 3.2: Trees",
            # The title has a number of its own.
            ("Python 3 Basics", "8.2", "a.html"): "Ch 8.2: Python 3 Basics", ("2-SAT", "8.2", "a.html"): "Ch 8.2: 2-SAT",
            ("Blown to Bits: Chapter 1", "Blown to Bits: Chapter 1", "btb/chapter1.pdf"): "Blown to Bits: Chapter 1",
            ("1.1, 1.2", "1.1", "a.pdf"): "1.1, 1.2",  # sections that share a link
            # Numbers that are no chapter's.
            ("Attention Is All You Need", "3", "abs/1706"): "Attention Is All You Need", ("L02 Notes", "L02 Notes", "number-rep/"): "L02 Notes",
            ("Section 3 Notes", "Section 3 Notes", "a.pdf"): "Section 3 Notes", ("Raft", "Raft, Section 7 to end", "raft.pdf"): "Raft",
            ("Ten Algorithms", "10 Algorithms That Rule", "a"): "Ten Algorithms", ("Intro", "6.033 Intro", "a"): "Intro",
        }.items():
            with self.subTest(text=text, address=address):
                self.assertEqual(named(name, text, address), expected)
        # What the page has beside the link counts too, if it can't be about another one.
        for line, expected in {
            "9/8 | Read Ch. 3: []": "Ch 3: Recursion", "9/8 | «Reading» 3.1 []": "Ch 3.1: Recursion", "[] (Chapter 3)": "Ch 3: Recursion",
            "[] Ch. 3 | Lab 1": "Ch 3: Recursion", "[] Ch. 3 [Trees]": "Recursion", "9.8 []": "Recursion", "Section 3 []": "Recursion", "Week 3 []": "Recursion",
        }.items():
            with self.subTest(line=line):
                self.assertEqual(named("Recursion", "Recursion", "a.html", line, [("Trees", "https://text.example.com/b.html")]), expected)
        third = [("3", "https://text.example.com/c")]
        self.assertEqual(named("Trees", "4", "b", "«Chapters» [3], [] and [5]", third), "Ch 4: Trees")
        self.assertEqual(named("Trees", "4", "b", "«Papers» [3], [] and [5]", third), "Trees")
        self.assertEqual(named("Trees", "4", "b", "«Reading» [], [4.1]", [("4.1", "https://text.example.com/c")]), "Ch 4: Trees")
        self.assertEqual(named("Trees", "4", "b", "«Reading» [], [4.1]", [("4.1", "https://other.example.com/c")]), "Trees")

        page = """<p>Lecture 1: Cells <a href="/fa26/lectures/cells/">Cells</a> <a href="/fa26/disc/disc01/">Cell Worksheet</a>
            <a href="https://text.example.com/1/2/The_Cell.html">1.2</a> <a href="https://drive.google.com/drive/folders/1a">Drive</a></p>"""
        model = _Model(catalog={"topics": [["", "Lecture 1", "Cells", [
            [1, "Reading", "Cells"], [2, "Reading", "Cell Worksheet"], [3, "Reading", "The_Cell"],
            [4, "Reading", "Course Drive"]]]]}, use=[[1, "cells", ["AA"], []]])
        _finished, found = self.find(model, [_item("Homework 1", None)], page=page)
        self.assertEqual(found["Homework 1"], [
            ("Reading", "Ch 1.2: The Cell", "https://text.example.com/1/2/The_Cell.html"),
            ("Link", "Lecture 1: Cells", "https://bio.example.edu/fa26/lectures/cells/"),
        ])

    # A schedule like many: each row has work, a lecture with its own page, and textbook sections.
    SCHEDULE = "<table>" + "".join(
        f'<tr><td>{day}</td><td>Lecture {n} <a href="/fa26/lectures/{page}/">{name}</a> <a href="/fa26/disc/disc0{n}/">Worksheet {n}</a></td><td>'
        + ", ".join(f'<a href="https://text.example.com/chapters/{address}">{section}</a>' for section, address in sections) + "</td></tr>"
        for n, (day, page, name, sections) in enumerate([
            ("8/26", "intro", "Introduction", [("1.1", "01/1/intro/index.html"), ("1.2", "01/2/why-study-cells/index.html"), ("1.3", "01/3/The_First_Cells.html")]),
            ("9/4", "tables", "Tables", [("6.1", "06/1/Sorting_Rows.html"), ("6.2", "06/2/Selecting_Rows.html")]),
            ("9/16", "functions", "Functions", [("8", "08/Functions_and_Tables.html"), ("8.1", "08/1/Applying_a_Function.html")]),
            ("9/18", "review", "Midterm 1 Review", []),
            ("9/23", "groups", "Groups", [("8.2", "08/2/Classifying_by_One.html"), ("8.3", "08/3/Cross-Classifying_by_More.html")]),
        ], 1)) + "</table>"

    def scheduled(self, topics, use, items, extras=(), page=None):
        """What each item gets on that schedule; links in the answer are given by their text."""
        def catalog(content):
            if SECOND_LOOK in content:
                return {}  # these tests list only the lectures they are about
            number = lambda text: int(re.split(r"\D", content.split(f"[{text} #", 1)[1], maxsplit=1)[0])
            return {"topics": [[day, label, subject, [[number(at) + off, kind, name] for at, off, kind, name in material]]
                               for day, label, subject, material in topics],
                    "extras": [[number(at), kind, name] for at, kind, name in extras]}
        _finished, found = self.find(_Model(catalog=catalog, use=use), items, page=page or self.SCHEDULE)
        return {title: [(name, link.split("/fa26/")[-1].split("/chapters/")[-1]) for _kind, name, link in links] for title, links in found.items()}

    def test_a_miscounted_link_number_is_corrected_by_its_name(self):
        # As on a real run: the lecture's own page passed over, and every section one or two links too early.
        found = self.scheduled([["9/4", "Lecture 2", "Tables", [("Tables", 0, "Reading", "Sorting_Rows"), ("Worksheet 2", 0, "Reading", "Selecting_Rows")]]],
                               [[1, "tables", ["AA"], []]], [_item("Homework 1: Tables", "2026-09-09")])
        self.assertEqual(found["Homework 1: Tables"], [
            ("Ch 6.1: Sorting Rows", "06/1/Sorting_Rows.html"), ("Ch 6.2: Selecting Rows", "06/2/Selecting_Rows.html"),
            ("Lecture 2: Tables", "lectures/tables/")])

    def test_lectures_that_share_a_recording_keep_their_own_days(self):
        # One "Video" link for every lecture: its first row must not date them all.
        page = "<table>" + "".join(
            f'<tr><td>{day}</td><td>Lecture {n}: {name} <a href="https://youtu.be/all">Video</a> <a href="/fa26/l{n}.pdf">{name} Slides</a></td></tr>'
            for n, (day, name) in enumerate((("8/26", "Cells"), ("9/14", "Genetics"), ("9/23", "Evolution")), 1)) + "</table>"
        topics = [[day, f"Lecture {n}", name, [("Video", 0, "Video", None), (f"{name} Slides", 0, "Slides", None)]]
                  for n, day, name in ((1, "8/26", "Cells"), (2, "9/14", "Genetics"), (3, "9/23", "Evolution"))]
        found = self.scheduled(topics, [[1, "?", ["AC", "AB"], []]], [_item("Project 1", "2026-09-16", kind="project")], page=page)
        self.assertEqual([name for name, _link in found["Project 1"]], ["Lecture 2: Genetics"])  # not the one after it is due

    def test_a_lecture_mixed_up_with_the_one_before_keeps_its_own_page_and_day(self):
        found = self.scheduled([["9/16", "Lecture 3", "Functions", [("6.2", 0, "Reading", None), ("8.1", 0, "Reading", None)]]],
                               [], [_item("Lab 3", "2026-09-22", kind="lab", release="2026-09-17")])
        self.assertIn(("Lecture 3: Functions", "lectures/functions/"), found["Lab 3"])

    def test_one_page_under_two_addresses_is_one_link(self):
        # The schedule links "/labs/lab01/", the site's Labs page "/labs/lab01": still only Lab 1's own page.
        page = self.SCHEDULE + '<h2>Labs</h2><p><a href="/fa26/labs/lab01">Lab 1: Cells</a> <a href="/fa26/labs/lab01/index.html">Lab 1</a> <a href="/fa26/tips/">Tips</a></p>'
        model = _Model(catalog={"extras": []}, use=[])
        self.find(model, [_item("Lab 1", "2026-09-22", url=URL + "labs/lab01/", kind="lab")], page=page)
        self.assertIn("[Lab 1: Cells] [Lab 1] [Tips #", model.asked(resources.CATALOG_SYSTEM_PROMPT)[0])  # no number: not material
        for same in ("https://www.x.edu/a/", "https://x.edu/a", "http://x.edu/a/index.html"):
            self.assertEqual(pages.page_key(same), pages.page_key("https://x.edu/a/"))
        self.assertNotEqual(pages.page_key("https://x.edu/a?id=1"), pages.page_key("https://x.edu/a?id=2"))

    def test_names_are_in_title_case(self):
        for name, expected in (
            ("Ch 1.3: Plotting the classics", "Ch 1.3: Plotting the Classics"),
            ("Programming in python", "Programming in Python"),
            ("Big O — a gentle intro", "Big O — A Gentle Intro"),
            ("Raft (extended), to end of Section 5", "Raft (Extended), to End of Section 5"),
            ("state-of-the-art models", "State-of-the-Art Models"),
            ("Raft2 faq", "Raft2 FAQ"),
            # Names with capitals of their own, files and addresses are left alone.
            ("LaTeX, pH, x86-64 and OOP", "LaTeX, pH, x86-64 and OOP"),
            ("Intro to lab1.py", "Intro to lab1.py"),
            ("", ""),
        ):
            self.assertEqual(resources._resource("Reading", name, URL)["resource_name"], expected)

    def test_every_section_in_a_lectures_row_is_its_reading(self):
        everything = [("Ch 1.1: Intro", "01/1/intro/index.html"), ("Ch 1.2: Why Study Cells", "01/2/why-study-cells/index.html"),
                      ("Ch 1.3: The First Cells", "01/3/The_First_Cells.html"), ("Lecture 1: Introduction", "lectures/intro/")]
        page = ("Introduction", 0, "Page", None)
        sections = [("1.1", "Reading", "1.1 index"), ("1.2", "Reading", "1.2 index"), ("1.3", "Reading", "1.3")]
        for material, extras in ([page, ("1.2", 0, "Reading", "1.2")], []), ([page], sections):  # one listed; all under extras
            found = self.scheduled([["8/26", "Lecture 1", "Introduction", material]], [[1, "intro", ["AA"], []]],
                                   [_item("Lab 1", "2026-08-28", kind="lab")], extras)
            self.assertEqual(found["Lab 1"], everything)

    def test_work_on_two_lectures_gets_the_readings_of_both(self):
        topics = [["9/16", "Lecture 3", "Functions", [("Functions", 0, "Page", None), ("8", 0, "Reading", "8"), ("8.1", 0, "Reading", "8.1")]],
                  ["9/23", "Lecture 5", "Groups", [("Groups", 0, "Page", None), ("8.2", 0, "Reading", "8.2"), ("8.3", 0, "Reading", "8.3")]]]
        found = self.scheduled(topics, [[1, "both", ["AA", "AB"], []]], [_item("Homework 4: Functions and Groups", "2026-09-30")])
        self.assertEqual([name for name, _link in found["Homework 4: Functions and Groups"]], [
            "Ch 8: Functions and Tables", "Ch 8.1: Applying a Function", "Ch 8.2: Classifying by One",
            "Ch 8.3: Cross-Classifying by More", "Lecture 3: Functions", "Lecture 5: Groups"])

    def test_a_review_lecture_goes_with_its_exam(self):
        found = self.scheduled([["9/18", "Lecture 4", "Midterm 1 Review", [("Midterm 1 Review", 0, "Page", None)]]], [],
                               [_item("Midterm 1", "2026-09-21", kind="midterm"), _item("Midterm 2", "2026-11-04", kind="midterm"),
                                _item("Lab 4", "2026-09-22", kind="lab", release="2026-09-18")])
        self.assertEqual(found, {"Midterm 1": [("Lecture 4: Midterm 1 Review", "lectures/review/")], "Midterm 2": [], "Lab 4": []})

    def test_notes_listed_by_subject_are_offered(self):
        page = self.SCHEDULE + '<h2>Notes</h2><p><a href="/fa26/n/sampling.pdf">Sampling</a></p><h2>Support</h2><p><a href="/fa26/tutors/">Tutoring</a></p>'
        extras = [("Sampling", "Link", "Sampling"), ("Tutoring", "Link", "Tutoring")]
        found = self.scheduled([], [[1, "sampling", [], ["XA", "XB"]]], [_item("Homework 5: Sampling", "2026-10-14")], extras, page)
        self.assertEqual(found["Homework 5: Sampling"], [("Sampling Notes", "n/sampling.pdf")])

    def test_the_models_lecture_stays_unless_a_weeks_work_gets_one_of_another_week(self):
        topics = [[day, f"Lecture {n}", name, [(name, 0, "Page", None)]]
                  for n, day, name in ((1, "8/26", "Introduction"), (2, "9/4", "Tables"), (3, "9/16", "Functions"), (5, "9/23", "Groups"))]
        lab = lambda release, due, kind="lab": _item("Lab 1" if kind == "lab" else "Project 1", due, kind=kind, release=release)
        for item, choice, expected in (
            (lab("2026-09-17", "2026-09-22"), ["AB"], ["Tables", "Functions"]),  # one of the last two before it
            (lab("2026-09-24", "2026-09-29"), ["AA"], ["Functions", "Groups"]),  # weeks older
            (lab("2026-09-17", "2026-10-08"), ["AA"], ["Introduction", "Tables", "Functions"]),  # three weeks of work can be about anything
            (lab("2026-09-24", "2026-10-08", "project"), ["AA"], ["Introduction", "Functions", "Groups"]),
            (lab("2026-09-24", "2026-10-08", "project"), [], ["Functions", "Groups"]),
            (lab(None, "2026-09-24", "project"), [], ["Functions", "Groups"]),
        ):
            found = self.scheduled(topics, [[1, "?", choice, []]], [item])
            self.assertEqual([name.split(": ")[1] for name, _link in found[item["title"]]], expected, (item["title"], item.get("release"), choice))

    def test_the_room_left_goes_to_the_lectures_since_the_last_work_of_its_kind(self):
        topics = [[day, f"Lecture {n}", name, [(name, 0, "Page", None)]]
                  for n, day, name in ((1, "8/26", "Introduction"), (2, "9/4", "Tables"), (3, "9/16", "Functions"), (4, "9/18", "Midterm 1 Review"), (5, "9/23", "Groups"))]
        items = [_item("Homework 1", "2026-09-02", release="2026-08-27"), _item("Homework 2", "2026-09-16", release="2026-09-10"),
                 _item("Homework 3", "2026-09-30", release="2026-09-24"), _item("Lab 1", "2026-09-30", kind="lab", release="2026-09-24")]
        found = self.scheduled(topics, [[1, "?", ["AA"], []], [2, "?", ["AB"], []], [3, "groups", ["AE"], []], [4, "?", ["AE"], []]], items)
        names = {title: [name.split(": ")[1] for name, _link in links] for title, links in found.items()}
        self.assertEqual(names, {
            "Homework 1": ["Introduction"], "Homework 2": ["Tables"],
            "Homework 3": ["Functions", "Groups"],  # not Tables, which Homework 2 had, and no exam review
            "Lab 1": ["Functions", "Groups"],
        })

    def test_every_subject_the_site_names_gets_its_lecture(self):
        page = self.SCHEDULE + "<p>Homework 2: Tables and Groups (due 9/30)</p><p>Lab 7: Functions (due 9/30)</p><p>Lab 8: Volcanoes (due 9/30)</p>"
        topics = [[day, f"Lecture {n}", name, [(name, 0, "Page", None)]] for n, day, name in ((2, "9/4", "Tables"), (3, "9/16", "Functions"), (5, "9/23", "Groups"))]
        items = [_item("Homework 2", "2026-09-30", release="2026-09-04"), _item("Lab 7", "2026-09-30", kind="lab", release="2026-09-04"),
                 _item("Lab 8", "2026-09-30", kind="lab", release="2026-09-01")]
        found = self.scheduled(topics, [[1, "tables", ["AA"], []], [2, "?", [], []], [3, "volcanoes", [], []]], items, page=page)
        self.assertEqual([name for name, _link in found["Homework 2"]], ["Lecture 2: Tables", "Lecture 5: Groups"])
        self.assertEqual([name for name, _link in found["Lab 7"]][-1], "Lecture 3: Functions")  # the model gave none, one is called that
        self.assertEqual(found["Lab 8"], [])

    def test_a_checkpoint_gets_what_its_project_gets(self):
        topics = [[day, f"Lecture {n}", name, [(name, 0, "Page", None)]] for n, day, name in ((2, "9/4", "Tables"), (5, "9/23", "Groups"))]
        items = [_item("Project 1", "2026-10-09", kind="project", release="2026-09-04"), _item("Project 1 Checkpoint", "2026-09-10", kind="project")]
        found = self.scheduled(topics, [[1, "tables", ["AA", "AB"], []], [2, "?", [], []]], items)
        self.assertEqual([name for name, _link in found["Project 1 Checkpoint"]], ["Lecture 2: Tables"])  # Groups is taught after it is due

    def slipping(self, by, times, rows=12):
        """A catalog whose link numbers are off by one from the fourth lecture on, in its first answers."""
        page = "<h2>Schedule</h2>" + "".join(
            f'<p>9/{n} Lecture {n}: Topic {chr(64 + n) * 6} <a href="https://youtu.be/v{n}">Recording</a> <a href="/fa26/s{n}.pdf">Slides</a></p>' for n in range(1, rows + 1))
        answers = []

        def catalog(content):
            answers.append(content)
            off = by if len(answers) <= times else 0
            return {"topics": [[f"9/{n}", f"Lecture {n}", f"Topic {chr(64 + n) * 6}",
                                [[2 * n - 1 + (off if n > 3 else 0), "Video", None], [2 * n + (off if n > 3 else 0), "Slides", None]]] for n in range(1, rows + 1)]}
        model = _Model(catalog=catalog, use=[[1, "?", ["AJ"], []]])
        finished, found = self.find(model, [_item("Homework 1", "2026-09-16", release="2026-09-10")], page=page)
        return finished, found["Homework 1"], answers

    def test_an_answer_whose_link_numbers_slipped_is_asked_for_again(self):
        for by in (1, -1):
            finished, links, answers = self.slipping(by, times=1)
            self.assertTrue(finished)
            self.assertEqual(len(answers), 2)
            self.assertIn("read each number off the text", answers[1])
            self.assertEqual(links[-2:], [("Video", "Lecture 10: Topic JJJJJJ", "https://youtu.be/v10"),
                                          ("Slides", "Lecture 10: Topic JJJJJJ (Slides)", "https://bio.example.edu/fa26/s10.pdf")])
        self.assertEqual(len(self.slipping(0, times=0)[2]), 1)

    def test_when_the_numbers_slip_twice_no_link_is_under_the_wrong_lecture(self):
        for by in (1, -1, 2):
            finished, links, _answers = self.slipping(by, times=9)
            self.assertFalse(finished)  # the instructor is told
            for _kind, name, link in links:
                number = name.split(":")[0].split()[1]
                self.assertIn(link.rsplit("/", 1)[-1], (f"v{number}", f"s{number}.pdf"))

    def test_lectures_on_other_subjects_are_asked_for_again(self):
        subjects = ["Tables", "Functions", "Groups", "Sampling", "Regression", "Classification"]
        page = "".join(f'<p>9/{n} Lecture {n}: {name} <a href="/fa26/s{n}.pdf">Slides</a></p><p>Homework {n}: {name} (due 9/{n + 14})</p>' for n, name in enumerate(subjects, 1))
        catalog = {"topics": [[f"9/{n}", f"Lecture {n}", name, [[n, "Slides", None]]] for n, name in enumerate(subjects, 1)]}
        items = [_item(f"Homework {n}", f"2026-09-{n + 14}") for n in range(1, 7)]
        right, wrong = ([[n, "?", ["A" + chr(64 + (n if fits else 1))], []] for n in range(1, 7)] for fits in (True, False))
        for answers, expected in (([right], (True, 1)), ([wrong, right], (True, 2)), ([wrong, wrong], (False, 2))):
            model = _Model(catalog=catalog)
            left = iter(answers)
            model.answers[resources.MATCH_SYSTEM_PROMPT] = lambda _content, left=left: {"use": next(left)}
            finished, found = self.find(model, items, page=page)
            self.assertEqual((finished, len(model.asked(resources.MATCH_SYSTEM_PROMPT))), expected)
            # Wrong twice: the instructor is told, and the lectures' names decide.
            self.assertEqual([found[f"Homework {n}"][0][1] for n in range(1, 7)], [f"Lecture {n}: {name}" for n, name in enumerate(subjects, 1)])

    def test_a_lectures_own_page_adds_to_the_lecture(self):
        # The schedule says "Lecture 2: Tables"; its page, read too, is just called "Tables".
        found = self.scheduled([["9/4", "Lecture 2", "Tables", [("Tables", 0, "Page", None)]], [None, "Lecture", "Tables", [("6.1", 0, "Reading", None)]]],
                               [[1, "tables", ["AA"], []]], [_item("Homework 1", "2026-09-09", release="2026-09-04")])
        self.assertEqual([name for name, _link in found["Homework 1"]], ["Ch 6.1: Sorting Rows", "Ch 6.2: Selecting Rows", "Lecture 2: Tables"])

    def test_lectures_and_their_readings_are_listed_counting_up(self):
        def listed(topics):  # as chosen: the best match first, then the newest
            numbered = {n: SimpleNamespace(url=f"https://bio.example.edu/{n}") for n in range(1, 40)}
            made = [resources._Topic(label, subject, day, material) for label, subject, day, material in topics]
            return [resource["resource_name"] for resource in resources._choose(
                _item("Homework 5", None), [], made[:2], [], numbered, between=made[2:])]
        slides, ninth = lambda n: (n, "Slides", None), [(21, "Reading", "Ch 9.1"), (22, "Reading", "Ch 9.2"), (9, "Slides", None)]
        # By number, whatever the days say: one the site dates wrongly doesn't jump the queue.
        self.assertEqual(
            listed([("Lecture 10", "J", "2026-09-30", [(23, "Reading", "Ch 10.1"), slides(10)]), ("Lecture 9", "I", "2026-10-01", ninth),
                    ("Lecture 11", "K", None, [slides(11)]), ("Lecture 8", "H", "2026-09-23", [slides(8)])]),
            ["Ch 9.1: I", "Ch 9.2: I", "Ch 10.1: J", "Lecture 8: H", "Lecture 9: I", "Lecture 10: J", "Lecture 11: K"])
        # Without numbers by day, and without days as the website has them.
        self.assertEqual(listed([("", "Tables", "2026-09-16", [slides(1)]), ("", "Groups", "2026-09-09", [slides(2)]), ("", "Maps", "2026-09-14", [slides(3)])]),
                         ["Groups", "Maps", "Tables"])
        self.assertEqual(listed([("", "Tables", None, [slides(7)]), ("", "Groups", "2026-09-09", [slides(2)])]), ["Groups", "Tables"])
        self.assertEqual(listed([("Unit 2 Lecture 1", "C", None, [slides(3)]), ("Unit 1 Lecture 2", "B", None, [slides(2)]),
                                 ("Unit 1 Lecture 1", "A", None, [slides(1)])]),
                         ["Unit 1 Lecture 1: A", "Unit 1 Lecture 2: B", "Unit 2 Lecture 1: C"])

    def test_homework_that_names_no_subject_gets_the_lectures_before_it(self):
        days = ("9/1", "9/3", "9/8", "9/10", "9/15")
        page = "".join(f'<p><a href="/fa26/notes{n}.pdf">Lecture {n}</a> {day}</p>' for n, day in enumerate(days, 1))
        model = _Model(catalog={"topics": [[day, f"Lecture {n}", "Lecture", [[n, "Page", None]]] for n, day in enumerate(days, 1)]},
                       use=[[1, "homework", ["AE"], []]])  # held the day after it is due
        _finished, found = self.find(model, [
            _item("Homework Week Two", "2026-09-14"), _item("Homework 3", "2026-09-30", release="2026-09-04"),
            _item("Homework 4: Graph Theory", "2026-09-14"), _item("Project 1", "2026-09-14", kind="project"), _item("Homework 5", None),
        ], page=page)
        self.assertEqual({title: [(kind, name) for kind, name, _link in links] for title, links in found.items()}, {
            "Homework Week Two": [("Slides", "Lecture 1"), ("Slides", "Lecture 2"), ("Slides", "Lecture 3"), ("Slides", "Lecture 4")],
            "Homework 3": [("Slides", "Lecture 1"), ("Slides", "Lecture 2")],
            # No lecture has its subject, so it gets those held since Homework 3 came out.
            "Homework 4: Graph Theory": [("Slides", "Lecture 3"), ("Slides", "Lecture 4")],
            "Project 1": [("Slides", "Lecture 1"), ("Slides", "Lecture 2"), ("Slides", "Lecture 3"), ("Slides", "Lecture 4")],
            "Homework 5": [],
        })

    def test_other_work_and_a_link_on_every_lecture_are_no_help(self):
        page = '<p><a href="/fa26/retake.pdf">Midterm 1 Retake</a></p>' + "".join(
            f'<p>Lecture {n}: Topic {n} <a href="/drive/">Course Drive</a> <a href="/fa26/r{n}.html">Notes {n}</a></p>' for n in range(1, 7))
        model = _Model(
            catalog={"topics": [[None, f"Lecture {n}", f"Topic {n}", [[2, "Reading", "Course Drive"], [n + 2, "Reading", f"Notes on Topic {n}"]]]
                                for n in range(1, 7)], "extras": [[1, "Link", "Midterm 1 Retake"]]},
            use=[[1, "topic 1", ["AA"], []], [2, "midterm", [], ["XA"]], [3, "midterm", [], ["XA"]]])
        _finished, found = self.find(
            model, [_item("Homework 1", None), _item("Midterm 1", None, kind="exam"), _item("Midterm 1 Retake", None, kind="exam")], page=page)
        self.assertEqual({title: [name for _kind, name, _link in links] for title, links in found.items()}, {
            "Homework 1": ["Notes on Topic 1"], "Midterm 1": [], "Midterm 1 Retake": ["Assignment Link"],
        })

    def test_past_terms_are_not_read(self):
        page = PAGE + """<p>Fall 2026 <a href="/fa26/now.pdf">Formula Sheet</a></p><p>sp24 | <a href="/sp24/">Site</a> <a href="/sp24/v">Videos</a></p>
            <p>Spring 2025: <a href="/sp25/v">Videos</a></p><p>Old exams <a href="/old/1">Fall 2023 Midterm 1</a></p>"""
        model = _Model()
        self.find(model, [_item("Homework 1", "2026-09-15")], page=page)
        text = model.asked(resources.CATALOG_SYSTEM_PROMPT)[0]
        self.assertIn("[Formula Sheet #", text)
        for gone in ("sp24", "Spring 2025", "Midterm 1 #"):
            self.assertNotIn(gone, text)

    def test_long_names_end_at_a_word(self):
        self.assertEqual(resources._words("Cells, Tissues and Organs", 14), "Cells…")
        self.assertEqual(resources._words("Cells and Tissues", 40), "Cells and Tissues")

    def test_two_resources_never_share_a_name(self):
        numbered = resources._Links()
        for n in range(3):
            numbered.number(f"r{n}", f"https://bio.example.edu/r{n}", None)
        topic = resources._Topic("Lecture 1", "Cells", None, [(1, "Reading", "Notes"), (2, "Reading", "Notes")])
        chosen = resources._choose(_item("Homework 1", None), [], [topic], [], numbered)
        self.assertEqual([r["resource_name"] for r in chosen], ["Notes: Cells", "Notes: Cells (2)"])

    def test_answer_keys_are_recognized_by_the_text_or_the_file_name(self):
        for text, url in (("HW 2 Solutions", "https://x.edu/a"), ("Sols (PDF)", "https://x.edu/a"),
                          ("Homework 2", "https://x.edu/hw02-sol.pdf"), ("Lab", "https://x.edu/lab_solutions/")):
            self.assertTrue(resources._is_solution(text, url), (text, url))
        for text, url in (("Solutions of Linear Systems", "https://x.edu/l4"), ("Solids", "https://x.edu/solids.pdf"),
                          ("Lecture 3", "https://x.edu/resolution.html")):
            self.assertFalse(resources._is_solution(text, url), (text, url))


class LinkCheckTests(unittest.TestCase):
    def opens(self, *steps):
        """`steps`: statuses, (status, location) or exceptions, one for each request."""
        def get(_url, **_options):
            step = next(replies)
            if isinstance(step, Exception):
                raise step
            status, location = step if isinstance(step, tuple) else (step, None)
            return SimpleNamespace(status_code=status, headers={"Location": location} if location else {}, close=lambda: None)
        replies = iter(steps)
        with patch("website_import._assert_public_host", side_effect=self.public):
            return resources._opens("https://bio.example.edu/a", SimpleNamespace(get=get))

    @staticmethod
    def public(url):
        if "localhost" in url:
            raise RuntimeError("not public")

    def test_only_a_missing_page_is_dead(self):
        self.assertTrue(self.opens(200))
        self.assertTrue(self.opens(403))  # needs a sign-in
        self.assertTrue(self.opens(503))
        self.assertTrue(self.opens(requests.Timeout()))
        self.assertTrue(self.opens((302, "/b"), 200))
        self.assertFalse(self.opens(404))
        self.assertFalse(self.opens((301, "/b"), 404))

    def test_a_redirect_to_a_private_address_is_not_followed(self):
        self.assertFalse(self.opens((302, "http://localhost:3000/admin"), 200))


class KeyTests(unittest.TestCase):
    def clients(self, **settings):
        """The keys used to read the page and to find its resources."""
        with (
            patch.dict("website_import.os.environ", settings, clear=True),
            patch("website_import._groq_client", side_effect=lambda key: f"client {key}"),
            patch("website_import.fetch_page", return_value=(PAGE, URL)),
            patch("website_import.read_assignments", return_value=([], 0)) as read,
            patch("website_resources.add_resources", return_value=True) as add,
            patch("website_import._log"), patch("website_import._progress"),
        ):
            reader.import_course_website(URL, "Fall 2026")
        return read.call_args.args[4], add.call_args.args[4]

    def test_resources_can_have_a_key_of_their_own(self):
        self.assertEqual(self.clients(GROQ_API_KEY="a", GROQ_RESOURCES_API_KEY="b"), ("client a", "client b"))
        self.assertEqual(self.clients(GROQ_API_KEY="a", GROQ_RESOURCES_API_KEY=""), ("client a", "client a"))
        self.assertEqual(self.clients(GROQ_API_KEY="a"), ("client a", "client a"))


if __name__ == "__main__":
    unittest.main()
