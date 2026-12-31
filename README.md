# AutoRemind

**Automated reminders for students, powered by a single source of truth.**

AutoRemind is a modular notification system that sends personalized assignment reminders via Email, Discord, and SMS. It integrates with GradeSync (Google Sheets) for class-wide deadline tracking and bCourses (Canvas LMS) for per-student assignment sync.

## Features

- **Multi-channel reminders** — Email, SMS (Twilio), and Discord DMs
- **bCourses integration** — Students connect their bCourses account via OAuth; upcoming assignments are synced automatically
- **Google Calendar Tasks integration** — Students can connect Google Tasks to sync assignments and due dates into a dedicated task list visible in Google Calendar
- **Instructor course imports** — Instructors sync assignments from Gradescope or have a language model read a course website; new assignments and resource links are staged for review before adding them to a course
- **GradeSync integration** — Shared class deadlines ingested from Google Sheets
- **Student dashboard** — Configure reminder channels, preferred name, and how many days before a deadline to be notified
- **Admin dashboard** — View all students, deadlines, resources, and message delivery logs; manage assignment resources via a CRUD interface
- **Daily pipeline** — Cloud Run Job syncs bCourses data and sends reminders on a schedule

## Quick Start

### 1. Install dependencies

```bash
pip install -r services/requirements.txt
npm install
```

### 2. Configure environment

```bash
cp .env.example .env.local
# Fill in your credentials (see env var reference below)
```

### 3. Run locally

```bash
npm run dev        # Web server at http://localhost:3000
```

### 4. Run the reminder pipeline manually

```bash
python3 services/gradesync_input/main.py
```

This runs three steps in order:
1. **Canvas sync** — refreshes bCourses assignments for all connected students
2. **Reminder generation** — computes which students are within their notification window and drafts messages
3. **Discord + Email delivery** — sends the drafted messages

---

## Architecture

### Node.js Web Server (`src/`)

Serves the student dashboard and REST API. All Firestore access goes through `src/api/firestore.js`.

| Route | Method | Description |
|---|---|---|
| `GET /api/config` | GET | Firebase client credentials |
| `GET /api/reminders/get` | GET | Fetch student settings |
| `POST /api/reminders/register` | POST | Create student doc on first login |
| `POST /api/reminders/settings` | POST | Save reminder preferences |
| `/api/account/role` | GET/PUT/POST | Read or save the signed-in user's student/instructor role; POST asks an admin for instructor access |
| `/api/instructor/courses` | GET/POST/PUT/DELETE | List, create, edit, review, finalize, and delete instructor courses |
| `/api/instructor/people` | GET/POST/DELETE | A course's staff and students; add or remove instructors, TAs and hand-added students |
| `POST /api/reminders/unsubscribe` | POST | Disable notification channels |
| `GET /api/deadlines` | GET | Student's GradeSync deadlines |
| `GET /api/resources` | GET | Resources for an assignment |
| `GET /api/canvas/auth` | GET | Start bCourses OAuth flow |
| `GET /api/canvas/callback` | GET | bCourses OAuth callback |
| `POST /api/canvas/sync` | POST | On-demand bCourses assignment sync |
| `GET /api/canvas/deadlines` | GET | Student's synced bCourses assignments |
| `POST /api/canvas/disconnect` | POST | Remove bCourses connection |
| `POST /api/google-calendar/auth` | POST | Start Google Tasks OAuth |
| `GET /api/google-calendar/callback` | GET | Google Tasks OAuth callback |
| `GET /api/google-calendar/status` | GET | Check the current user's Google Tasks connection |
| `POST /api/google-calendar/sync` | POST | Create or update Google Tasks for assignments |
| `POST /api/google-calendar/disconnect` | POST | Disconnect Google Tasks |
| `/api/admin/instructors` | GET/POST/DELETE | Who may create courses, and requests for access (admin only) |
| `GET /api/admin/students` | GET | All registered students (admin only) |
| `GET /api/admin/deadlines` | GET | All deadlines (admin only) |
| `GET /api/admin/resources` | GET/POST/PUT/DELETE | Assignment resources CRUD (admin only) |
| `GET /api/admin/delivery-logs` | GET | Message delivery history (admin only) |

### Python Daily Pipeline (`services/`)

Orchestrated by `services/gradesync_input/main.py`:

1. **Canvas sync** (`services/canvas_sync/canvas_sync.py`) — refreshes `canvas_deadlines` in Firestore for all connected users
2. **Reminder generation** (`services/gradesync_input/db_fetch.py`) — reads `deadlines`, `canvas_deadlines`, and `students`; outputs Discord and Gmail CSVs
3. **Discord delivery** (`services/discord_service/send_discord_reminders.py`)
4. **Email delivery** (`services/email-service/main.py`)

### Firestore Collections

| Collection | Key | Description |
|---|---|---|
| `students` | email | Student preferences and channel settings |
| `user_profiles` | Firebase UID | Account role selected after Google sign-in |
| `deadlines` | `{course}__{assignment}` | Shared GradeSync deadlines |
| `assignment_resources` | auto-id | Study resources linked to assignments |
| `assignment_submissions` | `{course}__{assignment}__{email}` (older docs: `{assignment}__{student}`) | Submission status from GradeSync |
| `canvas_tokens` | email | bCourses OAuth tokens (server-side only) |
| `canvas_deadlines` | `{email}__{assignment_id}` | Per-student synced bCourses assignments |
| `google_calendar_tokens` | email | Google OAuth tokens and task-list ID (server-side only) |
| `google_calendar_oauth_states` | hash | Short-lived, one-time OAuth state tied to the initiating student |
| `google_calendar_tasks` | hash | Maps a student's assignment to its Google Task |
| `instructor_courses` | `{firebase_uid}__{course_id}` | Instructor course details and linked assignment sources |
| `instructor_course_assignments` | `{uid}__{course_id}__{assignment_id}` | Assignments and available due dates for instructor courses |
| `instructor_course_assignment_reviews` | `{uid}__{course_id}__{assignment_id}` | Imported assignments awaiting instructor approval |
| `instructor_allowlist` | `{email}` | People who may create courses |
| `instructor_requests` | `{email}` | Requests for instructor access waiting for an admin |
| `instructor_course_staff` | `{course doc}__{email}` | Instructors and TAs added to a course |
| `instructor_course_students` | `{course doc}__{email}` | Students added by hand, kept when Gradescope is synced |
| `instructor_course_waiting_rosters` | `{course doc}` | Gradescope's students of a course not published yet; publishing enrolls them and deletes this |
| `message_delivery_logs` | auto-id | Record of every sent/failed reminder |

---

## bCourses Integration

Students can connect their bCourses account from the dashboard settings page.

1. Student clicks **Connect bCourses** and completes the OAuth flow on bcourses.berkeley.edu
2. Access and refresh tokens are stored in `canvas_tokens` (never exposed to the frontend)
3. Upcoming assignments are synced into `canvas_deadlines` immediately, then refreshed each time the daily pipeline runs
4. Assignments show up on the Assignments page with a **bCourses** badge
5. The reminder pipeline sends notifications for bCourses assignments the same way it does for GradeSync deadlines

**Setup:** Create a developer key in the bCourses admin panel, set the redirect URI to `https://your-domain/api/canvas/callback`, and add `CANVAS_CLIENT_ID`, `CANVAS_CLIENT_SECRET`, and `CANVAS_REDIRECT_URI` to `.env.local`.

## Google Calendar Tasks Integration

Students can opt in from the Assignments page by connecting Google Tasks. AutoRemind creates or updates tasks in a dedicated **AutoRemind Assignments** task list, including each assignment's due date; that list is visible from Google Calendar's Tasks view. Assignments without a due date are skipped. Sync runs when the assignments page loads and can also be started manually. Disconnecting revokes the app's Google authorization when possible and stops future syncing; tasks already created remain in the student's Google account.

**Local setup:** Enable the Google Tasks API in the Google Cloud project and create an OAuth client ID. Add `http://localhost:3000/api/google-calendar/callback` as an authorized redirect URI in Google Cloud, then put the client ID and secret in `.env.local` and set `GOOGLE_CALENDAR_REDIRECT_URI=http://localhost:3000/api/google-calendar/callback`. Start the app with `npm run dev`. These credentials should stay in `.env.local`, not `.env.example`.

## Instructor Dashboard

After Google sign-in, users choose **Student** or **Instructor**. The choice is saved to their account and can be changed from the account menu. Instructors manage their courses at `/my-courses`.

**Who can be an instructor:** people on the instructor list, which admins edit in the **Instructors** tab of `/admin.html` (type, paste, or upload a CSV); changes count right away. `INSTRUCTOR_EMAILS` still works too. Anyone else who picks Instructor can press **Request Access**, which an admin approves or declines in the same tab. Emails must be verified.

**People in a course** (the people icon in the course's row):

- **Staff:** a course's instructors add other instructors and TAs by email; they get in as soon as they sign in. An added instructor (`co_instructor` in the data) must be on the instructor list, and can do everything the creator can in that course (off the list, they lose it). A TA needn't be on the list, can't archive or delete the course or change its staff, and can't create courses unless they are on the list. New staff, and people an admin approves as instructors, get an email from AutoRemind's Gmail account (up to 50 at a time; `src/services/accessEmails.js`).
- **Students:** name, email, whether they came from Gradescope or were added by hand, and whether they have an account. Phone numbers, reminder settings and study groups are not shown.
- **Adding students by hand:** type or paste names and emails, or upload a CSV; a preview is shown before anything is saved. It makes no accounts and sends no emails. Students who already have an account get the course's reminders. Gradescope syncs keep hand-added students until they are removed here.

1. Instructor creates a course with a name and, optionally, a term, a numeric Gradescope course ID, and a course website URL. A course can also be created with no linked source.
2. AutoRemind imports assignments from the linked sources. When both are linked, items that describe the same deadline are combined into one, and Gradescope's name and due time win, except for placeholder dates outside the term (like 2050). Parts of a project that are due on different days stay separate, and so does a resubmission.
3. Imported assignments are staged for review. The instructor edits, removes, or adds assignments, attaches named resource links, and chooses **Publish Assignments**.
4. **Sync** re-reads the sources later. Assignments still in review are replaced with the fresh import, unless the instructor edited them; published assignments are never changed by a sync. New links found for them wait for the instructor's approval.

Each AutoRemind course has its own ID, separate from the Gradescope ID, so several terms can use the same Gradescope course. Courses can be edited, archived and restored, or deleted from the course actions menu. Assignments without a verified due date show "Due date not listed."

**Course website imports** read the course page and up to six more pages of the site that say when work is due, like Labs, Projects or Syllabus (`gradesync_input/website_import.py`, `gradesync_input/website_pages.py`). A Groq model picks those pages from the site's menu. It reads the page with the schedule whole: it decides what is graded work, when each item is due, and when it is released. A second, shorter request shows the model only the lines that are still open, on any of the pages. Code makes no decisions about a page's layout, and has no rules for particular courses. It checks the model's answers against the pages:

- A due date that is nowhere on the pages is dropped. Dates the page has, but not clearly for that item, are looked at a second time.
- Every deadline the page states ("Project 4 Peer Comments Due") must be on the list. One the model left out twice is added.
- Only due dates that the site gives are used. A general sentence ("Monday labs are due the following Thursday") gives none: that work is listed under "Missing Due Dates" until the instructor adds its date. A date that the model worked out from such a sentence is dropped.
- Each assignment's own page is opened as well. The due date it states ("Due at: Tuesday, November 17th") is the one used, also when the schedule gives another. Only if that page's weekday doesn't fit its date this year does a due date stay that the schedule states itself. A date the page gives other work ("Deliverable: Lab 12 | Due Date: Fri, Nov 13" on a project's page) is used when that work has none.
- Each part of a project that has its own due date, like "Project 4 Artifact", is its own assignment. Work with two names on the site ("Project 5" and "Final Project") is listed once, and projects that the schedule only names by topic ("Joins + QO") get their number when the projects page links the same address as "Project 3".
- Each date keeps the page it was found on and the words found there. In review, its name ("Syllabus") links to that page.
- When the site states exactly one deadline for an assignment, that is its due date, whatever the model read.
- A release date is the one the site states, or else the day of the row the assignment is listed in. It is saved only when the page makes it certain. Otherwise it is shown in review as a suggestion, and used when the instructor publishes the assignment without changing it. An exam has one only if the site states it or the exam is open for several days (the first of them).
- Practice exams are listed only if the site says that they count toward the grade, as the type of work they count as.
- The term comes from the website. When the page gives weekdays with its dates, they must be right in that year.
- Everything with a due date is under "Ready for Review", where the instructor checks all of it before publishing. "Missing Due Dates" lists only items without a due date. Under both headings a line warns that the AI can be wrong.
- Incomplete imports are not saved.

**Assignment resources** are found in the same import (`gradesync_input/website_resources.py`) and work on any course website. The model chooses up to three more pages of the site worth reading, catalogs what each lecture, week or unit has (readings, slides, recordings), then says which of them teach each assignment. An assignment gets at most eight links: its own page, material made for it, readings, then the lecture's recording, slides or page. Room that is left goes to the other lectures held since the last homework, lab or project of its kind. Discussion worksheets and solutions are left out.

The model answers with link numbers, never addresses, and the code checks its answers against the page: each link has to be in the row of its lecture, lectures it skipped are asked for again, and so is an answer whose numbers slipped or whose lectures don't fit the assignments' subjects. If that fails twice, Sync Status says some resources were not found.

- The model only picks from the site's numbered links, so it cannot make up an address. Links that no longer open, solutions, forms, past terms, and lectures held after the due date are left out.
- During review, each assignment shows how many resources it has. They can be opened, changed or removed like any others.
- For assignments already published, a sync lists newly found links under "New Resources Found". Students get them only once the instructor adds them. Links the instructor removes or discards are not offered again.
- If the search cannot finish, the assignments are imported anyway, and Sync Status says that some resources were not found yet.

A sync takes about four to nine requests to Groq and one to three minutes. Groq's free plan allows 8,000 tokens a minute, and 200,000 tokens and 100 requests a day, which is about 8 to 12 syncs. Most of that goes to resources, so `GROQ_RESOURCES_API_KEY` can hold a second key for them. Groq counts usage per account, not per key: a second key from the same account does not raise the limits.

**Setup:** Add `autoremindberkeley@gmail.com` to each Gradescope course as a TA before importing. Set `GRADESCOPE_EMAIL`, `GRADESCOPE_PASSWORD`, and `GROQ_API_KEY` in `.env.local` (in production they come from Secret Manager). `GROQ_RESOURCES_API_KEY` is optional. Instructors are never asked for these credentials.

---

## Admin Dashboard

Accessible at `/admin.html`. Requires a Google account whose email is listed in `ADMIN_EMAILS`.

- **Overview** — student count, deadline count, resource count, delivery success rate
- **Students** — all registered students with channel preferences
- **Deadlines** — all GradeSync deadlines
- **Resources** — add, edit, and delete assignment resources; assignment name and course code are populated from existing deadlines and resources
- **Delivery Logs** — full message history filterable by channel and status

---

## Environment Variables

See `.env.example` for a full template. Key variables:

| Variable | Used by | Description |
|---|---|---|
| `FIREBASE_PROJECT_ID` | Node + Python | Firebase project ID |
| `FIREBASE_API_KEY` | Node | Client-side Firebase key |
| `FIREBASE_AUTH_DOMAIN` | Node | Firebase auth domain |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Node | JSON-encoded service account (for firebase-admin) |
| `FIREBASE_SERVICE_ACCOUNT_PATH` | Python | Path to service account JSON file |
| `DISCORD_BOT_TOKEN` | Python | Discord bot token |
| `DISCORD_GUILD_ID` | Python | Discord server ID |
| `TWILIO_ACCOUNT_SID` | Python | Twilio account SID |
| `TWILIO_AUTH_TOKEN` | Python | Twilio auth token |
| `TWILIO_MESSAGING_SERVICE_SID` | Python | Twilio messaging service SID |
| `CANVAS_CLIENT_ID` | Node + Python | bCourses OAuth developer key ID |
| `CANVAS_CLIENT_SECRET` | Node + Python | bCourses OAuth developer key secret |
| `CANVAS_REDIRECT_URI` | Node | OAuth callback URL |
| `CANVAS_DEFAULT_DOMAIN` | Node + Python | Canvas domain (default: `bcourses.berkeley.edu`) |
| `GOOGLE_CALENDAR_CLIENT_ID` | Node | Google OAuth client ID |
| `GOOGLE_CALENDAR_CLIENT_SECRET` | Node | Google OAuth client secret |
| `GOOGLE_CALENDAR_REDIRECT_URI` | Node | Google Tasks OAuth callback URL |
| `GRADESCOPE_EMAIL` | Node/Python | Shared Gradescope account email; configure locally in `.env.local` or in production from Secret Manager |
| `GRADESCOPE_PASSWORD` | Node/Python | Shared Gradescope account password; configure locally in `.env.local` or in production from Secret Manager |
| `GROQ_API_KEY` | Python | Groq API key for course website assignment extraction; configure locally or as the `GROQ_API_KEY` Secret Manager secret in production |
| `GROQ_RESOURCES_API_KEY` | Python | Optional second Groq key, from another Groq account, used only to find assignment resources. Without it `GROQ_API_KEY` is used. `deploy_web.sh` sets it in production; a deploy by `cloudbuild.yaml` alone leaves it out |
| `ADMIN_EMAILS` | Node | Comma-separated admin email allowlist |

---

## Project Structure

```
public/          Frontend (HTML/CSS/JS)
  index.html     Student dashboard
  assignments.html  Assignment list with bCourses + GradeSync merge
  admin.html     Admin dashboard
src/
  server.js      HTTP server and routing
  api/
    canvas/      bCourses OAuth + sync handlers
    admin/       Admin API handlers
    reminders/   Student settings handlers
    deadlines/   GradeSync deadlines handler
services/
  gradesync_input/   GradeSync ingestion and reminder pipeline
  canvas_sync/       bCourses API client and sync
  email-service/     Gmail delivery
  discord_service/   Discord DM delivery
  text-service/      SMS delivery
  shared/            Shared config (settings.py, delivery_logger.py)
```

## Deployment

See `docs/deployment.md` for full GCP Cloud Run deployment instructions.

```bash
bash deploy_job.sh           # Deploy the daily reminder job
bash deploy_job.sh --refresh-secrets  # Rotate secrets
```
