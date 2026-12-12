# survey_site_dev

NENA Survey Site with transactional capture in DuckDB (SQLite via `sql.js` fallback), one JSON response file per completed survey, and batch analytics upload to MotherDuck.

## Runtime Architecture

- Frontend: Vite + React
- API server: Express + TypeScript (`server/server.ts`)
- Transactional capture store: local DuckDB by default (`server/survey_responses.db`, `DB_ENGINE=duckdb`); SQLite via `sql.js` if `DB_ENGINE=sqlite`
- Completed-response files: one `<submission_id>.json` per completed survey in `RESPONSES_DIR` (default `<repo>/static/responses`), written by `server/responseFile.ts`
- Batch transformer: uploads accumulated response files to MotherDuck (`scripts/upload_responses_to_motherduck.py`, Python + DuckDB; TypeScript equivalent in `server/transformResponses.ts` — run manually or from cron)
- Analytics store: DuckDB (`server/survey_analytics.duckdb` by default)
- Optional cloud analytics target: MotherDuck (`MOTHERDUCK_DB` + `MOTHERDUCK_TOKEN`)
- Optional extension load: Quack (`DUCKDB_LOAD_QUACK`, default `true`)

## How Completion & Upload Work

1. While the survey is in progress, answers land in the transactional capture tables (`submissions`, `answers`, `resume_tokens`) so resume works.
2. On completion (`POST /api/submissions/:submissionId/complete`), the server marks the submission complete and writes **one JSON file** — `<RESPONSES_DIR>/<submission_id>.json` — containing the submission metadata plus a `responses` array of `{question_number, question_position, response}`. Nothing is uploaded at this point.
3. Response files **accumulate** in `RESPONSES_DIR` until the batch transformer runs (cron or manually). It uploads each pending file to MotherDuck, then moves it to `<RESPONSES_DIR>/processed/`.
4. After loading, the transformer rebuilds the analytics objects in MotherDuck:

- `completed_submissions`
- `completed_answers_long`
- `completed_surveys_dataframe_wide`
- `self_updating_completed_surveys_df` (view)
- `kpi_overview`, `kpi_daily_completions_30d`, `kpi_question_completion`, `kpi_answer_type_mix` (views)
- `survey_questions`
- `elt_runs` (one audit row per run)

> **Legacy sync still exists (transitional):** the old DB → MotherDuck full-reload sync (`syncCompletedSurveyDataframe` in `server/analytics.ts`) still runs on server startup, after retention sweeps that purge/archive, and via `POST /api/analytics/refresh`. It reloads the same MotherDuck tables from the local transactional DB. See the two-writers warning under [Response Files & Batch Upload](#response-files--batch-upload-to-motherduck) before relying on either path alone.

## Response Files & Batch Upload to MotherDuck

### File format

`server/responseFile.ts` writes `<RESPONSES_DIR>/<submission_id>.json` atomically (temp file + rename, so the transformer never sees a partial file; re-completing a survey overwrites its file):

```json
{
  "schema_version": 1,
  "submission_id": "survey_1765416995752_iq84y3eax",
  "survey_version": "default",
  "created_at": "2026-12-12T10:00:00.000Z",
  "completed_at": "2026-12-12T10:30:00.000Z",
  "updated_at": "2026-12-12T10:30:00.000Z",
  "current_section_index": 8,
  "last_question_id": "41",
  "written_at": "2026-12-12T10:30:00.000Z",
  "responses": [
    { "question_number": 1, "question_position": 1, "response": "Texas" },
    { "question_number": 11, "question_position": 2, "response": 12345 }
  ]
}
```

- `question_number` is the survey's own question id (`0`, `0.1`, `1`, `2`, …), exactly as stored as `question_id` in the DB.
- `responses` is sorted by ascending question number; `question_position` is the 1-based rank among answered questions.
- Response files are **git-ignored** (`static/responses/*.json`, `static/responses/processed/*.json`) — they are respondent data. Back them up separately; git will not save you.

### Running the transformer

Primary implementation: Python + DuckDB (`scripts/upload_responses_to_motherduck.py`). Behaviour is identical to the TypeScript CLI (`server/transformResponses.ts`), which remains in the repo as an alternative — use one or the other per run, never both at once (both are idempotent, but pick a single scheduled path).

```bash
# One-time setup (virtualenv recommended):
python3 -m venv .venv
.venv/bin/pip install -r scripts/requirements.txt   # installs duckdb

# Validate pending files only — no DB writes, nothing moved (start here):
.venv/bin/python scripts/upload_responses_to_motherduck.py --dry-run

# Upload pending files now:
.venv/bin/python scripts/upload_responses_to_motherduck.py

# TypeScript alternative (same behaviour):
npm run upload:responses -- --dry-run   # validate
npm run upload:responses                # upload via tsx (dev)
npm run upload:responses:prod           # upload compiled server/dist (needs `npm run build:server` after code changes)
```

Options: `--dir <path>` (overrides `RESPONSES_DIR`), `--processed-dir <path>`, `--no-move` (upload but leave files in place), `-h/--help`.

Exit codes: `0` = everything pending uploaded (or nothing pending); `1` = missing MotherDuck config, MotherDuck connection error, or ≥1 file failed; `2` = bad arguments. Each run prints a JSON summary (files found/valid/uploaded/moved, answers loaded, failures) to stdout — redirect it to a log under cron.

### First real run — checklist

Do these in order before the first production upload:

1. **Set up Python + DuckDB** on the host: `python3 -m venv .venv && .venv/bin/pip install -r scripts/requirements.txt`. (Only needed for the TypeScript path: `npm run build:server` — `server/dist/` is tracked in git in this repo, so rebuild and commit it after server code changes or the compiled cron command runs stale code.)
2. **Decide `RESPONSES_DIR` for production.** Default is `<repo>/static/responses`. ⚠️ `npm run build:static` empties `static/` (`emptyOutDir`), which would **delete un-uploaded response files** if that build runs on the serving host. In production set `RESPONSES_DIR` to an absolute path outside `static/` (e.g. `/var/lib/nena-survey/responses`) for both the API server process and the cron job.
3. **Permissions:** the API server process must be able to write `RESPONSES_DIR`; the cron/manual user must be able to read it, write `processed/` (auto-created), and move files. Same filesystem/host as the API server — the transformer reads files directly.
4. **MotherDuck credentials:** `MOTHERDUCK_DB` and `MOTHERDUCK_TOKEN` must be set for the transformer (not needed for `--dry-run`). The token needs service-level rights on that database — attach, create tables/views, insert, delete, drop/recreate the wide table. A read-only or browser-scoped WASM token is **not** enough. The host also needs outbound network access (DuckDB installs/loads the `motherduck` extension at runtime).
5. **Complete one test survey** (or copy a real completed file into `RESPONSES_DIR`) and confirm `<submission_id>.json` appears there.
6. **Dry-run:** `.venv/bin/python scripts/upload_responses_to_motherduck.py --dry-run` — expect `failures: []` and `filesValid` equal to the pending count. Fix any `SKIP`/`FAIL` lines (bad JSON, `submission_id` not matching the file name, unsupported `schema_version`) before proceeding; failed files stay pending and do not block others.
7. **First real upload:** `.venv/bin/python scripts/upload_responses_to_motherduck.py`. Confirm exit code `0`, `failures: []`, and that each file moved from `RESPONSES_DIR/` to `RESPONSES_DIR/processed/`.
8. **Verify in MotherDuck** (queries below).
9. **Only then schedule cron** (below) and remove any manual-run habits that could double-drive uploads (re-runs are idempotent, so overlap is safe data-wise — but avoid two cron instances racing; use `flock` as in the example).

### Verifying the upload in MotherDuck

Run in the MotherDuck UI/SQL client against `MOTHERDUCK_DB`:

```sql
-- Latest transformer runs (run_id starts with transform_):
SELECT run_id, status, extracted_submissions, loaded_submissions, loaded_answers, message
FROM elt_runs ORDER BY completed_at DESC LIMIT 5;

-- Totals should match your pending-file counts (before the move):
SELECT COUNT(*) AS submissions FROM completed_submissions;
SELECT COUNT(*) AS answers FROM completed_answers_long;

-- Spot-check one submission:
SELECT submission_id, survey_version, completed_at, answers_json
FROM completed_submissions WHERE submission_id = '<submission_id>';

SELECT question_id, answer_json FROM completed_answers_long
WHERE submission_id = '<submission_id>' ORDER BY question_id;

-- KPI views should reflect the upload:
SELECT * FROM kpi_overview;
```

Note on the dashboard: `GET /api/analytics/kpis` reads whichever store the *API server* attached at startup. If it attached to MotherDuck (`targetCatalog: "md"`), the dashboard sees transformer uploads automatically. If analytics fell back to the local DuckDB file, the dashboard shows only the legacy DB sync contents — the transformer still loaded MotherDuck correctly; check `elt_runs` there, not the dashboard.

### Cron (scheduled uploads)

Example crontab entry (every 15 minutes — adjust schedule, paths, log; `flock` prevents overlapping runs):

```cron
*/15 * * * * cd /var/www/nena-survey && flock -n /tmp/nena-survey-transform.lock env MOTHERDUCK_DB=nena_survey MOTHERDUCK_TOKEN=your_token_here RESPONSES_DIR=/var/www/nena-survey/static/responses /var/www/nena-survey/.venv/bin/python scripts/upload_responses_to_motherduck.py >> /var/log/nena-survey-upload.log 2>&1
```

After installing: check the log after the first scheduled run, and treat a non-zero exit / `FAIL` / `SKIP` lines in the log as an alert that pending files are accumulating un-uploaded. A growing pending folder (files not moving to `processed/`) is the visual equivalent — check it if uploads seem overdue.

### Operational warnings & behaviour notes

- **Two writers, one destination (transitional):** the legacy analytics sync (startup, post-retention-sweep, `POST /api/analytics/refresh`) does a **full reload**: it deletes all rows in `completed_submissions`/`completed_answers_long` and reinserts whatever is in the local transactional DB. The transformer does per-submission upserts from files. Until the legacy sync is retired, avoid `POST /api/analytics/refresh` after transformer uploads if the local DB might be missing submissions that exist only as files (e.g. DB purged/restored) — a refresh would remove them from MotherDuck. The transformer is the intended upload path going forward.
- **Retention applies to the DB only:** incomplete-purge (7d) and completed-archive (365d) sweeps act on the transactional DB, not on response files or MotherDuck. `processed/` files + MotherDuck together are the durable record.
- **Back up `processed/`** (and any pending files) with your normal host backups; only rotate/delete processed files once MotherDuck backups are verified.
- **Static mode has no files:** in browser-only static mode (`VITE_STATIC_MODE=true`) there is no server, so completions never write response files and the transformer has nothing to upload. The file pipeline is server-mode only. (The separate in-browser MotherDuck WASM sync is a different, legacy path.)
- **Re-completion:** completing the same submission again overwrites its pending file; if the earlier version was already uploaded+processed, the next transformer run upserts the new version over the MotherDuck rows.
- **Schema versioning:** files carry `schema_version: 1`. The transformer rejects other versions (leaves the file pending) — bump writer + transformer together if the format changes.

### Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| `MOTHERDUCK_DB and MOTHERDUCK_TOKEN must be set` (exit 1) | Env vars missing for the cron/manual user. Set them in the cron environment (cron does not inherit your shell env). `--dry-run` works without them. |
| `Failed to load the MotherDuck DuckDB extension` | No outbound network, or extension install blocked. Check host connectivity/DNS; retry manually to see the underlying error. |
| `Failed to attach to MotherDuck database …` | Wrong `MOTHERDUCK_DB`/`MOTHERDUCK_TOKEN`, or token lacks rights on that database. |
| `SKIP <file>: … does not match file name` | File renamed by hand, or `submission_id` inside differs from `<id>.json`. Fix the name/content, or quarantine the file out of `RESPONSES_DIR` and investigate. |
| `FAIL <file>: …` and file stays pending | Per-file upload error (see message). Fix the cause, re-run — already-uploaded files are skipped because they were moved, and re-upload is idempotent anyway. |
| `uploaded but failed to move to processed/` | MotherDuck rows are loaded; only the local move failed (permissions?). Fix permissions and re-run — the row upsert is idempotent. |
| Files vanished from `static/responses/` | A `build:static` run emptied `static/`. Set a production `RESPONSES_DIR` outside `static/` and restore pending files from backup/`processed/`. |
| Dashboard doesn't show new uploads | API analytics store fell back to local DuckDB (check `/api/analytics/health` → `targetCatalog`). Transformer data is still in MotherDuck; verify via `elt_runs` SQL above. |
| Pending count grows, `processed/` stays empty | Cron isn't running (check crontab, log file, `flock` contention) or every file is failing — see the `FAIL`/`SKIP` lines in the run log. |

Recovery: to re-upload an already-processed file, move it back from `processed/` into `RESPONSES_DIR/` and re-run. To remove bad MotherDuck rows for a submission, `DELETE FROM completed_answers_long WHERE submission_id = '…'; DELETE FROM completed_submissions WHERE submission_id = '…';` then fix the file and re-run.

## Environment Variables

- `PORT`: API port (default `3001`)
- `API_BASE`: Optional API base path prefix (default empty)
- `CORS_ALLOWED_ORIGINS`: Comma-separated allowed origins for API CORS (defaults to local dev origins only)
- `API_BODY_LIMIT`: Max JSON/urlencoded request body size (default `64kb`)
- `API_RATE_LIMIT_WINDOW_MS`: Rate-limit time window in ms (default `900000`, 15 minutes)
- `API_RATE_LIMIT_MAX`: Max API requests per client IP per window (default `300`)
- `DB_ENGINE`: Transactional store engine, `duckdb` (default) or `sqlite`
- `DUCKDB_PATH`: Local DuckDB file path (transactional store default `server/survey_responses.db`; the analytics store uses the same variable if set, otherwise `server/survey_analytics.duckdb`)
- `RESPONSES_DIR`: Directory where completed-response JSON files accumulate (default `<repo>/static/responses`). Set an absolute path outside `static/` in production (see [first real run checklist](#first-real-run--checklist)). Uploaded files are moved to `<RESPONSES_DIR>/processed/`
- `SURVEY_DEFINITION_PATH`: Survey definition JSON used to populate `survey_questions` (default `src/data/survey_data.json`, auto-detected)
- `SURVEY_DEFINITION_VERSION`: Version tag stored with survey questions (default `default`)
- `MOTHERDUCK_DB`: MotherDuck database name (optional for the API; required for the batch transformer unless `--dry-run`)
- `MOTHERDUCK_TOKEN`: MotherDuck access token (optional for the API; required for the batch transformer unless `--dry-run`)
- `ANALYTICS_REQUIRE_MOTHERDUCK`: When `true`, startup fails unless MotherDuck is connected (default `false`)
- `DUCKDB_LOAD_QUACK`: Load Quack extension (`true` by default, set `false` to skip)
- `INCOMPLETE_PURGE_DAYS`: Retain incomplete submissions for this many days (default `7`)
- `COMPLETED_ARCHIVE_DAYS`: Keep completed submissions active for this many days before archiving (default `365`)
- `RETENTION_SWEEP_INTERVAL_MS`: Interval for scheduled retention sweeps (default `21600000`, 6 hours)
- `SMTP_HOST`: SMTP hostname for optional resume-token emails
- `SMTP_PORT`: SMTP port (e.g., `587`)
- `SMTP_USER`: SMTP auth username
- `SMTP_PASS`: SMTP auth password
- `SMTP_FROM`: Sender address for resume-token emails

## Data Retention Policy

- Resume tokens are valid for 7 days.
- Incomplete submissions are purged after the retention window when no unexpired issued token remains.
- Completed submissions remain active for 12 months and then transition to `archived` state.
- Retention sweeps run on startup and on a configurable schedule.

## API Endpoints

Core survey endpoints:

- `POST /api/submissions`
- `POST /api/answers`
- `PUT /api/submissions/:submissionId/progress`
- `POST /api/submissions/:submissionId/complete` — marks complete and writes `<RESPONSES_DIR>/<submission_id>.json`; responds `{success, responseFile, responseCount}`; `404` if the submission does not exist. Does **not** upload to MotherDuck (batch transformer does that)
- `GET /api/submissions/:submissionId`
- `GET /api/submissions`
- `GET /api/export/csv`
- `POST /api/tokens/issue`
- `POST /api/tokens/consume`

Analytics endpoints:

- `GET /api/analytics/health`
- `GET /api/analytics/completed-surveys?limit=250`
- `GET /api/analytics/kpis`
- `POST /api/analytics/refresh`

## Analytics Dashboard

- Survey UI: `/?view=survey` (or just `/`)
- Dashboard UI: `/?view=dashboard`

The dashboard auto-refreshes every 30 seconds and includes:

- ELT health metadata
- KPI overview cards
- 30-day completion trend
- Top question completion rates
- Answer type mix

## Local Run

```bash
npm install
npm run dev:all
```

Frontend: `http://localhost:5173`

API: `http://localhost:3001`

To upload accumulated response files to MotherDuck locally: `.venv/bin/python scripts/upload_responses_to_motherduck.py` (see [Response Files & Batch Upload](#response-files--batch-upload-to-motherduck)).

## Testing

Detailed test workflows and manual rerun instructions are documented in `TESTING.md`.

Run the full automated suite:

```bash
npm test
```

Run only server route and validation tests:

```bash
npx vitest run server/server.test.ts server/answerValidator.test.ts --reporter=verbose
```

Run retention-policy tests:

```bash
npx vitest run server/database.retention.test.ts --reporter=verbose
```

Run response-file and batch-transformer tests:

```bash
npx vitest run server/responseFile.test.ts server/transformResponses.test.ts --reporter=verbose
python3 scripts/test_upload_responses.py   # Python transformer (stdlib only, no duckdb needed)
```

Current automated coverage includes:

- Core submission lifecycle routes
- Answer validation and sanitization behavior
- Resume-token issue/consume paths (including invalid token responses)
- Security middleware checks (CORS and x-powered-by)
- Analytics API routes, including refresh summary and limit parsing
- Response-file writing (format, sorting, atomic overwrite, path safety)
- Batch transformer (upload, `processed/` moves, dry-run, failure handling, CLI exit codes)

## MotherDuck Readiness (Survey Side)

Completed surveys reach MotherDuck via the batch transformer — see [First real run — checklist](#first-real-run--checklist). In short:

1. Set `MOTHERDUCK_DB` / `MOTHERDUCK_TOKEN` for the transformer (and optionally `ANALYTICS_REQUIRE_MOTHERDUCK=true` for the API server).
2. Start the API server and verify `GET /api/analytics/health` reports `motherduckConnected: true` (the local-fallback value `targetCatalog: "local"` only affects the dashboard's data source, not transformer uploads).
3. Complete a test survey, confirm `<submission_id>.json` lands in `RESPONSES_DIR`, run the Python transformer with `--dry-run`, then a real run (`scripts/upload_responses_to_motherduck.py`).
4. Verify in MotherDuck via `elt_runs` / `completed_submissions` queries (see [Verifying the upload](#verifying-the-upload-in-motherduck)).

If MotherDuck is temporarily unavailable and strict mode is not enabled, analytics falls back to local DuckDB (`targetCatalog: "local"`), and pending response files simply accumulate until the next successful transformer run.

## Deployment Runbook Quick Reference

The full production checklist and rollback workflow is documented in `deploy.txt` under:

- `DEPLOYMENT RUNBOOK (PRODUCTION)`

Operator minimum checks after deployment:

1. `GET /api/analytics/health` returns `motherduckConnected: true`.
2. Submit one synthetic survey response through completion and confirm the JSON file appears in `RESPONSES_DIR`.
3. Run the transformer (`.venv/bin/python scripts/upload_responses_to_motherduck.py`) and verify exit `0`, file moved to `processed/`, latest `elt_runs` row is `success`, and MotherDuck row growth in `completed_submissions`.
4. If any check fails, follow rollback steps in `deploy.txt` immediately. Response files are never lost by a failed upload — they stay pending for the next run.

## Static Hosting Package (No Node On Host)

If your hosting environment cannot run `npm install` or a Node server, generate a fully static package locally and upload the resulting files.

Build static output into the `static/` folder:

```bash
npm run build:static
```

Then upload everything inside `static/` to your host document root.

Static mode behavior:

- No backend API is required.
- Survey save/resume/submit is handled in-browser via `localStorage`.
- Resume codes work in static mode and expire after 7 days.
- Analytics dashboard computes values from locally stored completed responses.

Important limitations in static mode:

- Data is browser/device scoped unless you export it separately.
- There is no shared central database across respondents.
- No response files are written and the batch transformer has nothing to upload (there is no server to write them). The JSON-file pipeline requires server mode.
