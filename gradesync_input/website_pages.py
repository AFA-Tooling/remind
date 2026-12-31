"""The other pages of a course website: which there are, and what they say about graded work.

A home page often leaves things out. The Labs page says "Monday labs are due the following
Thursday", the Projects page has a table of release and due dates, or the whole schedule has a
page of its own. The model picks the pages from the site's menus. The one that says the most is
read in full like a home page (website_import.py); the lines of the others are added below it, so
that dates are looked up and checked on all of them.
"""

import html as html_lib
import json
import re
from concurrent.futures import ThreadPoolExecutor, wait
from typing import NamedTuple
from urllib.parse import unquote, urlsplit

import requests

import website_import as reader

MAX_MENU_LINKS = 60
MAX_WORK_PAGES = 6
MAX_STUDY_PAGES = 3
MAX_PAGE_LINES = 400
# The assignments' own pages: how many are loaded side by side, and how long that may take in all.
PAGES_AT_ONCE = 8
OWN_PAGES_SECONDS = 25
MAX_OWN_PAGES = 80
MIN_DATED_WORK = 3
PAGES_MAX_COMPLETION_TOKENS = 800
# The home page is the one read in full unless another gives a day to many more pieces of work.
HOME_SHARE = 0.65

PAGES_SYSTEM_PROMPT = """You help the staff of a university course read their own website. You get the numbered links of its menus, each with its address. Choose two lists of pages:
- "work": those most likely to say what students are graded on and when it is given out or due, the most useful first: deadlines, schedule or calendar of the course, assignments, homework, labs, projects, exams, syllabus, course information, policies. At most 5.
- "study": those most likely to list material students use to do their work: lectures, readings, textbook, notes, slides, videos, resources, projects, labs. At most 3.
A page can be in both. Leave out the page the links came from, office hours, staff, forums, forms, sign-in tools, a single assignment or lecture, answers to common questions, and pages of past terms. A list is empty if no page fits.
Return only JSON: {"work":[3,1],"study":[4,7]}"""

ANCHOR = re.compile(r"(?is)<a\b([^>]*)>(.*?)</a\s*>")
NOT_TEXT = re.compile(r"(?is)<(script|style|template|noscript|svg)\b.*?</\1\s*>")
FILE_ADDRESS = re.compile(r"\.(?!html?$|php$|aspx?$|jsp$)[a-z][a-z0-9]{1,4}$", re.IGNORECASE)
# Pages that by their name alone are worth reading for deadlines, whatever the model says.
WORK_PAGE = re.compile(
    r"(?:(?:course|class|weekly|tentative|assignment|lab|graded|the)\s+)*"
    r"(?:deadlines?|due dates|(?:course\s+)?(?:schedule|calendar|syllabus|information|info|policies|structure)|labs?|homeworks?|hws?|"
    r"(?:mini-?)?projects?|assignments?|problem sets?|psets?|tasks|exams?|quizzes|midterms?|coursework)"
    r"(?:\s+(?:schedule|calendar|deadlines|dates|page|policies|directory|list|overview|logistics))?", re.IGNORECASE)
NOT_A_WORK_PAGE = re.compile(
    r"\b(?:past|old|previous|prior|archives?|sample|practice|solutions?|office hours|oh|staff|faqs?|machines?|setup|honor|"
    r"integrity|misconduct|ai|regrades?|extensions?|lateness|incompletes?)\b", re.IGNORECASE)
# "/proj2/policies/": a page about one piece of work. So is "/projects/cats/", but not "/projects/schedule/".
ONE_WORKS_PAGE = re.compile(r"/(?:proj(?:ect)?|p|hw|homework|lab|assign(?:ment)?|a|ps(?:et)?)[-_]?\d+[a-z]?/", re.IGNORECASE)
AMONG_THE_WORK = re.compile(r"/(?:proj(?:ect)?s?|hws?|homeworks?|labs?|assign(?:ment)?s?|psets?)/[^/]+(?:/|$)", re.IGNORECASE)


class Page(NamedTuple):
    name: str  # what the site's menu calls it
    url: str
    html: str
    lines: list
    links: list


def page_key(url):
    """The same for every way a site writes one page's address: "/labs/lab01", "/labs/lab01/"."""
    parts = urlsplit(url)
    path = re.sub(r"/(?:index\.html?)?$", "", parts.path)
    return (re.sub(r"^www\.", "", parts.hostname or ""), path, parts.query)


def menu_links(html, page_url, unusable=(), term=""):
    """The site's other pages, nearest to the course page first: [(text, address)]. Those the
    menu says are of another term than this one are left out."""
    host, here = urlsplit(page_url).hostname, urlsplit(page_url).path
    found = {}
    for attributes, inner in ANCHOR.findall(NOT_TEXT.sub(" ", reader.COMMENT.sub(" ", html or ""))):
        href = reader._attributes(attributes).get("href")
        if not href or href.startswith("#"):
            continue
        try:
            url = reader._canonical_url(html_lib.unescape(href), page_url)
        except ValueError:
            continue
        path = urlsplit(url).path
        if (urlsplit(url).hostname != host or url in unusable or url in found or FILE_ADDRESS.search(path)
                # The page itself and what it is part of ("/", "/fa26/").
                or here.rstrip("/").startswith(path.rstrip("/")) or page_key(url) == page_key(page_url)):
            continue
        text = reader.clean_text(html_lib.unescape(reader._plain(inner))) or path.rstrip("/").rsplit("/", 1)[-1]
        named = reader.TERM_PHRASE.search(text) if term else None
        if not named or reader._same_term(named.group(0), term):
            found[url] = text[:60]
    # One of a numbered series ("Lab 3", "/hw/hw03/") is a page of its own work, not one that lists work.
    shape = lambda url: re.sub(r"\d+", "#", urlsplit(url).path.rstrip("/"))
    alike = {}
    for url in found:
        alike[shape(url)] = alike.get(shape(url), 0) + 1
    numbered = lambda text, url: bool(re.search(r"\d", urlsplit(url).path.rstrip("/").rsplit("/", 1)[-1])) and (
        bool(re.search(r"\d", text)) or alike[shape(url)] > 1)
    # So is "The Game of Hog (due Thu 9/17)".
    dated = lambda text: bool(reader.DEADLINE_WORD.search(text) and reader.DATE_VALUE.search(text))
    one_works = lambda text, url: bool(ONE_WORKS_PAGE.search(urlsplit(url).path)) or (
        bool(AMONG_THE_WORK.search(urlsplit(url).path)) and not _names_work(text, url))

    def nearness(item):
        path = urlsplit(item[1]).path
        return -next((n for n, (a, b) in enumerate(zip(path, here)) if a != b), min(len(path), len(here)))

    return sorted(((text, url) for url, text in found.items() if not numbered(text, url) and not dated(text) and not one_works(text, url)),
                  key=nearness)[:MAX_MENU_LINKS]


def _names_work(text, url):
    """Whether a menu calls a page something like "Deadlines", "📜 Syllabus" or "/labs/".
    "Project 1" is one piece of work, not the page that lists the projects."""
    if reader.NUMBERED_NAME.search(text):
        return False
    last = unquote(urlsplit(url).path).rstrip("/").rsplit("/", 1)[-1]
    words = lambda name: " ".join(re.findall(r"[^\W\d_]+(?:-[^\W\d_]+)*", re.sub(r"\.\w{3,4}$", "", name)))
    return any(WORK_PAGE.fullmatch(words(name)) for name in (text, last))


def _is_work_page(text, url):
    """Whether a page by that name lists the work of the course, not of one assignment or an old term."""
    return _names_work(text, url) and not NOT_A_WORK_PAGE.search(text)


class Site:
    """A course website, each of its pages loaded once: for reading its work, then for its material."""

    def __init__(self, html, page_url, term, *, session=None, sleep=None):
        self.home = Page("Home", page_url, html, *reader.page_lines(html, page_url))
        self.term, self.session, self.sleep = term, session, sleep
        self.menu = menu_links(html, page_url, term=term)
        self.pages = {page_key(page_url): self.home}
        self.work, self.study = [], []  # (name, address)
        self.main = self.home  # the page read in full

    def page(self, name, url):
        """A page of the site, or None if it can't be read."""
        key = page_key(url)
        if key not in self.pages:
            self.pages[key] = self._load(name, url)
        return self.pages[key]

    def _load(self, name, url):
        try:
            html, address = reader.fetch_page(url, session=self.session, **({"sleep": self.sleep} if self.sleep else {}))
            return Page(name, address, html, *reader.page_lines(html, address))
        except (RuntimeError, ValueError, requests.RequestException) as error:
            reader._log(f"skipped {url}: {str(error)[:120]}")
            return None

    def own_pages(self, named):
        """The assignments' own pages, {address: Page}, from [(title, address)]. Pages that list the
        work of the whole course are none, and neither are files or pages of another site."""
        lists_work = {page_key(url) for url in [self.home.url, self.main.url, *(url for _name, url in self.work),
                                                *(url for name, url in self.menu if _names_work(name, url))]}
        wanted = {}
        for name, url in named:
            if page_key(url) not in lists_work and _same_site(url, self.home.url) and not FILE_ADDRESS.search(urlsplit(url).path):
                wanted.setdefault(page_key(url), (name, url))
        missing = [one for key, one in wanted.items() if key not in self.pages][:MAX_OWN_PAGES]
        if missing:
            pool = ThreadPoolExecutor(PAGES_AT_ONCE)
            jobs = {pool.submit(self._load, name, url): page_key(url) for name, url in missing}
            for job in wait(jobs, timeout=OWN_PAGES_SECONDS).done:
                self.pages[jobs[job]] = job.result()
            pool.shutdown(wait=False, cancel_futures=True)
        found = {url: self.pages.get(page_key(url)) for _name, url in named if page_key(url) in wanted}
        return {url: page for url, page in found.items() if page}

    def choose(self, client, *, sleep, deadline, clock):
        """Has the model pick the pages to read, from the site's menus. Without its answer, the
        ones whose names say it are still read."""
        if not self.menu:
            return
        listing = "\n".join(f"{n}. {text} ({urlsplit(url).path})" for n, (text, url) in enumerate(self.menu, 1))
        answer = {}
        try:
            completion = reader._groq_request(
                client, PAGES_SYSTEM_PROMPT, f"The course page: {self.home.url}\n\n{listing}", sleep=sleep, deadline=deadline,
                clock=clock, max_completion_tokens=PAGES_MAX_COMPLETION_TOKENS)
            answer = json.loads(completion.choices[0].message.content)
        # Whatever is wrong with this answer, the page itself can still be read. An error that lasts,
        # like a used-up quota, comes back there.
        except Exception as error:  # pylint: disable=broad-exception-caught
            reader._log(f"choosing pages: {type(error).__name__}: {str(error)[:160]}")
        answer = answer if isinstance(answer, dict) else {}

        def picked(key, most):
            numbers = [int(value) for value in (answer.get(key) if isinstance(answer.get(key), list) else [])
                       if str(value).strip().isdigit()]
            return [self.menu[n - 1] for n in dict.fromkeys(numbers) if 0 < n <= len(self.menu)][:most]

        named = [(text, url) for text, url in self.menu if _is_work_page(text, url)]
        self.work = list(dict.fromkeys([*picked("work", MAX_WORK_PAGES - 1), *named]))[:MAX_WORK_PAGES]
        self.study = picked("study", MAX_STUDY_PAGES)

    @property
    def pages_read(self):
        return [page for page in self.pages.values() if page]

    def work_pages(self):
        """The pages chosen for the work they may list, without those that can't be read."""
        return [page for name, url in self.work for page in [self.page(name, url)] if page]

    def reading(self):
        """What to read for the course's work: (lines, links). Those of the main page, to read in
        full, come first, then those of the site's other pages about work."""
        pages = [page for name, url in dict.fromkeys([*self.work, *self.study])
                 for page in [self.page(name, url)] if page and is_current(page, self.term)]
        said = {page.url: dated_work(page, self.term) for page in [self.home, *pages]}
        # A page of readings or slides counts when it also gives work its days.
        work = {url for _name, url in self.work}
        pages = [page for page in pages if said[page.url] >= MIN_DATED_WORK or any(page_key(page.url) == page_key(url) for url in work)]
        most = max(said.values())
        self.main = self.home if said[self.home.url] >= HOME_SHARE * most else next(page for page in pages if said[page.url] == most)
        lines, links = list(self.main.lines), list(self.main.links)
        seen = set(lines)
        for page in [self.home, *pages]:
            if page.url == self.main.url:
                continue
            own = [n for n, line in enumerate(page.lines) if line not in seen][:MAX_PAGE_LINES]
            if own:
                lines += [f"{reader.PAGE_HEADING}“{page.name}” ({urlsplit(page.url).path})", *(page.lines[n] for n in own)]
                links += [[], *(page.links[n] for n in own)]
                seen.update(page.lines[n] for n in own)
        reader._log(f"pages read for work: {', '.join(f'{page.name} ({said[page.url]} dated)' for page in [self.home, *pages])}; "
                    f"in full: {self.main.name}")
        return lines, links


def _same_site(url, home):
    """Whether two addresses belong to one site: "fa26.cs161.org" and "fa26-hw.cs161.org" do."""
    site = lambda address: ".".join((urlsplit(address).hostname or "").removeprefix("www.").split(".")[-2:])
    return site(url) == site(home)


class SaidDue(NamedTuple):
    """A due date that an assignment's own page states."""

    label: str   # what stands before it: "", "Part A", "submit before the checkpoint"
    named: str   # the numbered work named last before it: "Lab 3", or ""
    day: str
    words: str   # "Thursday, September 14th"
    sound: bool  # whether that day has the weekday written with it


# Where one statement ends and the next begins: "Released: 9/14. Due: 9/25", "Part A Deadline: ...: Part B Deadline: ...".
STATEMENT_END = re.compile(r"[\[\]«»|;:()•]|(?<=[a-z\d)])[.!?]\s+(?=[A-Z])")
DUE_REACH = 70  # "Due at: 11:59 PM Pacific Time on Wednesday, 9/16"


def _plain_lines(html):
    """A page's text without its tables. Those of a long spec hold code or whole sections, which
    as rows are cut short."""
    text = re.sub(r"\s+", " ", reader.DROPPED_ELEMENTS.sub(" ", reader.COMMENT.sub(" ", html or "")))
    breaks = reader.BLOCK_TAGS | set(reader.CELL_TAGS)
    text = html_lib.unescape(reader.TAG.sub(lambda tag: "\n" if tag.group(2).lower() in breaks else "", text))
    lines = [line for line in map(reader.clean_text, text.split("\n")) if line]
    return reader._join_dates(lines, [[] for _line in lines])[0]


def said_due(page, term):
    """Every due date a page states in words, with what it is said to be due."""
    found = []
    for line in dict.fromkeys([*page.lines, *_plain_lines(page.html)]):
        for cell in line.split(" | "):
            start = 0
            for match in reader.DEADLINE_WORD.finditer(cell):
                after = cell[match.end():match.end() + DUE_REACH]
                following = [found.start() for word in (reader.DEADLINE_WORD, reader.RELEASE_WORD) for found in word.finditer(after)]
                sentence = re.search(r"(?<=[a-z\d)])[.!?]\s+(?=[A-Z])", after)
                after = after[:min([*following, *([sentence.start()] if sentence else [])], default=len(after))]
                written = next((one for one in reader.DATE_VALUE.finditer(after) if reader._days_in(one.group(0), term)), None)
                if not written:
                    continue
                window = reader._window(after, term)
                day = window[1] if window else reader._days_in(written.group(0), term)[0]
                before = cell[start:match.start()]
                names = list(reader.NUMBERED_NAME.finditer(before))
                weekday = list(reader.WEEKDAY_WORD.finditer(after[:written.start()]))[-1:]
                words = after[weekday[0].start() if weekday and weekday[0].end() == written.start() else written.start():written.end()]
                found.append(SaidDue(
                    label=reader.clean_text(re.split(STATEMENT_END, before.rstrip(" :–—-"))[-1]) if before.strip(" :–—-") and not
                    re.search(r"[:;.\]»|]\s*$", before.rstrip(" ")) else "",
                    named=reader._name_of(names[-1]) if names else "",
                    day=day, words=reader.clean_text(words),
                    sound=not weekday or bool(window) or reader._fits_weekdays(term, reader._weekday_dates(words)),
                ))
                start = match.end() + written.end()
    return list(dict.fromkeys(found))


def headings(page):
    """What a page calls itself: its title and top headings."""
    texts = re.findall(r"(?is)<(?:title|h1)\b[^>]*>(.*?)</(?:title|h1)\s*>", NOT_TEXT.sub(" ", page.html))
    return [text for text in (reader.clean_text(html_lib.unescape(reader._plain(text))) for text in texts) if text]


def is_current(page, term):
    """Whether a page is about the course's own term, not kept from an earlier one."""
    text = "\n".join(page.lines)
    weekday_dates = reader._weekday_dates(text)
    if len(weekday_dates) >= 3:
        return reader._fits_weekdays(term, weekday_dates)
    title = re.search(r"(?is)<title[^>]*>(.*?)</title>", page.html)
    named = reader.TERM_PHRASE.search(html_lib.unescape(title.group(1))) if title else None
    if named:
        return reader._same_term(named.group(0), term)
    return not reader._address_names_term(page.url) or reader._same_term(reader._effective_term("", page.url), term)


def dated_work(page, term):
    """How many pieces of work the page gives a day."""
    names = set()
    for line, day in zip(page.lines, reader._line_days(page.lines, term)):
        for cell in line.split(" | "):
            if not day and not reader._days_in(cell, term):
                continue
            names |= {reader._name_of(match) for match in reader.NUMBERED_NAME.finditer(cell) if reader._is_the_work(match, cell)}
            rest = reader.NUMBERED_NAME.sub(" ", cell)
            names |= {match.group(0).lower() for match in reader.EXAM_WORD.finditer(rest) if reader._is_the_work(match, rest)}
    return len(names)
