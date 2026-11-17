#!/bin/bash
# deploy_roster_job.sh — Sets up the daily roster job for instructor-dashboard courses.
#
# Usage: bash deploy_roster_job.sh
#
# What the job does (src/jobs/syncInstructorRosters.js): every morning, for each
# published, unarchived course created in the instructor dashboard that has a
# Gradescope ID, it refreshes the course's students (class_roster) and their
# submission statuses (assignment_submissions) from Gradescope. Assignments are
# never touched — professors sync those themselves. Courses set up with Google
# Sheets (CS61A, CS10, CS61C) are left alone.
#
# What this script does:
#   1. Creates/updates the Cloud Run Job, using the web app's image
#      (it already has Node, Python and the Gradescope importer)
#   2. Gives it the web app's existing secrets (Firebase + Gradescope login)
#   3. Creates/updates the Cloud Scheduler rule: daily 8:30 AM Pacific, half an
#      hour before the reminder job (deploy_job.sh, 9:00 AM), so reminders use
#      that morning's roster and submissions
#
# Prerequisites:
#   - gcloud CLI installed and authenticated (`gcloud auth login`)
#   - The web app is deployed with the instructor-dashboard changes, so its image
#     (gcr.io/autoremind-480200/autoremind:latest) contains src/jobs/ and
#     gradesync_input/course_roster.py (see Dockerfile)
#   - These secrets already exist (the web app uses them): FIREBASE_PROJECT_ID,
#     FIREBASE_SERVICE_ACCOUNT_JSON, GRADESCOPE_EMAIL, GRADESCOPE_PASSWORD
#   - deploy_job.sh has run once (it creates the scheduler service account)
#
# After running it, trigger the job once by hand and read its log before
# relying on the schedule (commands are printed at the end).

set -e

# ─── Configuration ────────────────────────────────────────────────────────────
PROJECT_ID="autoremind-480200"
REGION="us-central1"
JOB_NAME="autoremind-roster-sync"
IMAGE="gcr.io/${PROJECT_ID}/autoremind:latest"   # the web app's image

# 8:30 AM Pacific, before the 9:00 AM reminder job; follows daylight saving time.
SCHEDULE="30 8 * * *"
SCHEDULE_TIMEZONE="America/Los_Angeles"

SECRETS=(FIREBASE_PROJECT_ID FIREBASE_SERVICE_ACCOUNT_JSON GRADESCOPE_EMAIL GRADESCOPE_PASSWORD)

# ─── Helpers ──────────────────────────────────────────────────────────────────
info()    { echo -e "\n\033[1;34m▶ $*\033[0m"; }
success() { echo -e "\033[0;32m  ✓ $*\033[0m"; }

# ─── 0. Pre-flight checks ─────────────────────────────────────────────────────
info "Pre-flight checks"
gcloud config set project "$PROJECT_ID" --quiet
for SECRET in "${SECRETS[@]}"; do
    if ! gcloud secrets describe "$SECRET" --project="$PROJECT_ID" &>/dev/null; then
        echo "  ✗ ERROR: Secret '$SECRET' not found. Deploy the web app first (deploy_web.sh)."
        exit 1
    fi
    success "Secret exists: $SECRET"
done
if ! gcloud container images describe "$IMAGE" --project="$PROJECT_ID" &>/dev/null; then
    echo "  ✗ ERROR: Image $IMAGE not found. Deploy the web app first."
    exit 1
fi
success "Image exists: $IMAGE"

# ─── 1. Secret access for the job's service account ───────────────────────────
info "Granting secret access to the Cloud Run service account"
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format="value(projectNumber)")
# Cloud Run Jobs run as the Compute Engine default service account (as in deploy_job.sh).
SERVICE_ACCOUNT="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
for SECRET in "${SECRETS[@]}"; do
    gcloud secrets add-iam-policy-binding "$SECRET" \
        --member="serviceAccount:${SERVICE_ACCOUNT}" \
        --role="roles/secretmanager.secretAccessor" \
        --project="$PROJECT_ID" \
        --condition=None \
        --quiet >/dev/null
done
success "Secret access granted to $SERVICE_ACCOUNT"

# ─── 2. Create / update the Cloud Run Job ─────────────────────────────────────
info "Deploying Cloud Run Job: $JOB_NAME"
SECRETS_STR=""
for SECRET in "${SECRETS[@]}"; do SECRETS_STR+="${SECRET}=${SECRET}:latest,"; done
SECRETS_STR="${SECRETS_STR%,}"

# The web image starts the web server by default; the job runs the roster script instead.
gcloud run jobs deploy "$JOB_NAME" \
    --image "$IMAGE" \
    --region "$REGION" \
    --command node \
    --args "src/jobs/syncInstructorRosters.js,--apply" \
    --task-timeout 30m \
    --max-retries 1 \
    --set-secrets "$SECRETS_STR" \
    --project="$PROJECT_ID" \
    --quiet
success "Cloud Run Job deployed: $JOB_NAME"

# ─── 3. Create / update the Cloud Scheduler rule ──────────────────────────────
info "Configuring Cloud Scheduler (8:30 AM $SCHEDULE_TIMEZONE daily)"
SCHEDULER_SA="autoremind-scheduler@${PROJECT_ID}.iam.gserviceaccount.com"
if ! gcloud iam service-accounts describe "$SCHEDULER_SA" --project="$PROJECT_ID" &>/dev/null; then
    echo "  ✗ ERROR: Scheduler service account $SCHEDULER_SA not found. Run deploy_job.sh once first."
    exit 1
fi
JOB_URI="https://${REGION}-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/${PROJECT_ID}/jobs/${JOB_NAME}:run"
SCHEDULER_ACTION=create
if gcloud scheduler jobs describe "$JOB_NAME" --location="$REGION" --project="$PROJECT_ID" &>/dev/null; then
    SCHEDULER_ACTION=update
fi
gcloud scheduler jobs "$SCHEDULER_ACTION" http "$JOB_NAME" \
    --location="$REGION" \
    --schedule="$SCHEDULE" \
    --time-zone="$SCHEDULE_TIMEZONE" \
    --uri="$JOB_URI" \
    --http-method=POST \
    --oauth-service-account-email="$SCHEDULER_SA" \
    --project="$PROJECT_ID" \
    --quiet
success "Cloud Scheduler job ${SCHEDULER_ACTION}d"

# ─── Done ─────────────────────────────────────────────────────────────────────
echo ""
echo -e "\033[1;32m✅ Roster job set up.\033[0m"
echo ""
echo "  Cloud Run Job:  $JOB_NAME ($REGION)"
echo "  Schedule:       $SCHEDULE ($SCHEDULE_TIMEZONE) = 8:30 AM daily"
echo ""
echo "  Run it once now and check the log before relying on the schedule:"
echo "    gcloud run jobs execute $JOB_NAME --region $REGION --wait"
echo "    gcloud logging read 'resource.type=cloud_run_job AND resource.labels.job_name=$JOB_NAME' --limit=50 --format='value(textPayload)'"
echo ""
echo "  To pause the schedule:"
echo "    gcloud scheduler jobs pause $JOB_NAME --location $REGION"
echo ""
