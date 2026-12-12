#!/usr/bin/env python3
"""Batch transformer: upload accumulated survey response files to MotherDuck.

Pipeline:

    survey completes -> server writes <RESPONSES_DIR>/<submission_id>.json
    (files accumulate) -> THIS SCRIPT (cron or manual) -> MotherDuck (md.main.*)
    -> uploaded file moved to <RESPONSES_DIR>/processed/

Behaviour (mirrors server/transformResponses.ts):
  * Idempotent: each file's rows are deleted-then-reinserted for its
    submission_id inside a transaction, so re-running after a crash
    (e.g. uploaded but not yet moved) cannot duplicate data.
  * A file that fails validation or upload stays pending and is reported
    in the summary; other files in the same run still upload.
  * Files are only moved to processed/ AFTER MotherDuck commits them.
  * After loading, the wide dataframe table, KPI views and the
    survey_questions table are refreshed from MotherDuck state, plus an
    elt_runs audit row per run.

Setup:

    python3 -m venv .venv
    .venv/bin/pip install -r scripts/requirements.txt   # installs duckdb

Manual run:

    .venv/bin/python scripts/upload_responses_to_motherduck.py --dry-run
    .venv/bin/python scripts/upload_responses_to_motherduck.py

Environment:
    RESPONSES_DIR    where response files accumulate
                     (default: <repo>/static/responses)
    MOTHERDUCK_DB    MotherDuck database name (required unless --dry-run)
    MOTHERDUCK_TOKEN MotherDuck token (required unless --dry-run)
    SURVEY_DEFINITION_PATH    survey definition JSON path override
    SURVEY_DEFINITION_VERSION version tag for survey_questions (default "default")

Example crontab entry (every 15 minutes; adjust schedule/log path):

    */15 * * * * cd /var/www/nena-survey && flock -n /tmp/nena-survey-transform.lock env MOTHERDUCK_DB=nena_survey MOTHERDUCK_TOKEN=... RESPONSES_DIR=/var/www/nena-survey/static/responses /var/www/nena-survey/.venv/bin/python scripts/upload_responses_to_motherduck.py >> /var/log/nena-survey-upload.log 2>&1

Exit codes: 0 = all pending files uploaded (or none pending),
            1 = missing config / MotherDuck error / >=1 file failed,
            2 = bad command-line arguments (argparse).
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
from datetime import datetime, timezone
from functools import cmp_to_key
from pathlib import Path
from typing import Any, Callable, Optional

REPO_ROOT = Path(__file__).resolve().parent.parent
SCHEMA_VERSION = 1
VALID_SUBMISSION_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

def md_ref(table_name: str) -> str:
    return f'"md"."main"."{table_name}"'


def quote_identifier(identifier: str) -> str:
    return '"' + identifier.replace('"', '""') + '"'


def to_dataframe_column(question_id: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_]", "_", question_id)
    return f"q_{cleaned}"


def iso_now() -> datetime:
    return datetime.now(timezone.utc)


def format_iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def default_responses_dir() -> Path:
    return REPO_ROOT / "static" / "responses"


def resolve_responses_dir(env: dict, override: Optional[str]) -> Path:
    if override:
        return Path(override).expanduser().resolve()
    configured = env.get("RESPONSES_DIR", "").strip()
    if configured:
        return Path(configured).expanduser().resolve()
    return default_responses_dir()


def find_survey_definition_path(env: dict) -> Path:
    configured = env.get("SURVEY_DEFINITION_PATH", "").strip()
    if configured:
        return Path(configured).expanduser()
    return REPO_ROOT / "src" / "data" / "survey_data.json"


# ---------------------------------------------------------------------------
# Question-number handling (mirrors server/responseFile.ts)
# ---------------------------------------------------------------------------

def parse_question_number(question_id: str):
    """Return int/float when the id is numeric, else the original string."""
    if question_id.strip() == "":
        return question_id
    try:
        parsed = float(question_id)
    except ValueError:
        return question_id
    if not math.isfinite(parsed):
        return question_id
    if parsed.is_integer() and not any(c in question_id for c in ".eE"):
        return int(parsed)
    return parsed


def question_id_to_string(value) -> str:
    """Stringify a JSON question_number the way JS String(value) would."""
    if isinstance(value, bool):
        raise ValueError(f"invalid question_number {value!r}")
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if value.is_integer():
            return str(int(value))
        return repr(value)
    return str(value)


def _natural_key(text: str):
    parts = re.split(r"(\d+)", text)
    return [int(part) if part.isdigit() else part for part in parts]


def compare_question_ids(a: str, b: str) -> int:
    a_num = parse_question_number(a)
    b_num = parse_question_number(b)
    if isinstance(a_num, (int, float)) and isinstance(b_num, (int, float)):
        if a_num != b_num:
            return -1 if a_num < b_num else 1
        return (a > b) - (a < b)
    a_key, b_key = _natural_key(a), _natural_key(b)
    return (a_key > b_key) - (a_key < b_key)


# ---------------------------------------------------------------------------
# Parsing / validation (mirrors parseCompletedResponseFile)
# ---------------------------------------------------------------------------

def _reject_json_constant(value: str):
    raise ValueError(f"invalid JSON constant {value}")


def parse_completed_response_file(raw_text: str, file_name: str) -> dict:
    """Parse and validate one response file. Raises ValueError on any problem."""
    try:
        payload = json.loads(raw_text, parse_constant=_reject_json_constant)
    except (json.JSONDecodeError, ValueError) as error:
        raise ValueError(f"invalid JSON: {error}") from error

    if not isinstance(payload, dict):
        raise ValueError("payload is not a JSON object")

    if payload.get("schema_version") != SCHEMA_VERSION:
        raise ValueError(
            f"unsupported schema_version {payload.get('schema_version')!r} "
            f"(expected {SCHEMA_VERSION})"
        )

    submission_id = payload.get("submission_id")
    if not isinstance(submission_id, str) or not VALID_SUBMISSION_ID.match(submission_id):
        raise ValueError(f"invalid submission_id {submission_id!r}")

    expected_from_file_name = file_name[:-5] if file_name.endswith(".json") else file_name
    if submission_id != expected_from_file_name:
        raise ValueError(
            f"submission_id {submission_id!r} does not match file name {file_name!r}"
        )

    responses = payload.get("responses")
    if not isinstance(responses, list):
        raise ValueError("responses is not an array")

    answers: dict[str, Any] = {}
    for entry in responses:
        if not isinstance(entry, dict):
            raise ValueError("responses entry is not an object")
        question_number = entry.get("question_number")
        if isinstance(question_number, bool) or not isinstance(question_number, (int, float, str)):
            raise ValueError(f"invalid question_number {question_number!r}")
        if isinstance(question_number, str) and question_number == "":
            raise ValueError(f"invalid question_number {question_number!r}")
        if isinstance(question_number, float) and not math.isfinite(question_number):
            raise ValueError(f"invalid question_number {question_number!r}")
        if "response" not in entry:
            raise ValueError(
                f'response entry for question {question_number} has no "response" field'
            )
        question_id = question_id_to_string(question_number)
        if question_id in answers:
            raise ValueError(f"duplicate question_number {question_id}")
        answers[question_id] = entry["response"]

    written_at = payload.get("written_at") if isinstance(payload.get("written_at"), str) else ""

    def as_str(value, fallback):
        return value if isinstance(value, str) and value != "" else fallback

    return {
        "submission_id": submission_id,
        "survey_version": as_str(payload.get("survey_version"), "default"),
        "created_at": as_str(payload.get("created_at"), written_at),
        "completed_at": as_str(payload.get("completed_at"), written_at),
        "updated_at": as_str(payload.get("updated_at"), written_at),
        "current_section_index": (
            payload.get("current_section_index")
            if isinstance(payload.get("current_section_index"), int)
            and not isinstance(payload.get("current_section_index"), bool)
            else 0
        ),
        "last_question_id": (
            payload.get("last_question_id")
            if isinstance(payload.get("last_question_id"), str)
            else None
        ),
        "answers": answers,
    }


def list_pending_response_files(responses_dir: Path) -> list:
    """Top-level *.json files in responses_dir (never descends into processed/)."""
    if not responses_dir.is_dir():
        return []
    return sorted(
        entry.name
        for entry in responses_dir.iterdir()
        if entry.is_file() and entry.name.endswith(".json") and not entry.name.startswith(".")
    )


# ---------------------------------------------------------------------------
# MotherDuck schema (mirrors server/analytics.ts, md catalog)
# ---------------------------------------------------------------------------

def ensure_schema(conn) -> None:
    conn.execute(
        f"""CREATE TABLE IF NOT EXISTS {md_ref('completed_submissions')} (
          submission_id VARCHAR PRIMARY KEY,
          created_at TIMESTAMP,
          updated_at TIMESTAMP,
          completed_at TIMESTAMP,
          survey_version VARCHAR,
          current_section_index INTEGER,
          last_question_id VARCHAR,
          answers_json JSON,
          synced_at TIMESTAMP
        )"""
    )
    conn.execute(
        f"""CREATE TABLE IF NOT EXISTS {md_ref('completed_answers_long')} (
          submission_id VARCHAR,
          question_id VARCHAR,
          answer_json JSON,
          answer_type VARCHAR,
          synced_at TIMESTAMP
        )"""
    )
    conn.execute(
        f"""CREATE TABLE IF NOT EXISTS {md_ref('survey_questions')} (
          survey_version VARCHAR NOT NULL,
          section_index INTEGER NOT NULL,
          question_index INTEGER NOT NULL,
          section_title VARCHAR NOT NULL,
          question_id VARCHAR NOT NULL,
          question_text VARCHAR NOT NULL,
          question_type VARCHAR NOT NULL,
          description VARCHAR,
          data_location VARCHAR,
          options_json JSON,
          question_json JSON NOT NULL,
          loaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (survey_version, question_id)
        )"""
    )
    conn.execute(
        f"""CREATE TABLE IF NOT EXISTS {md_ref('elt_runs')} (
          run_id VARCHAR,
          started_at TIMESTAMP,
          completed_at TIMESTAMP,
          extracted_submissions INTEGER,
          loaded_submissions INTEGER,
          loaded_answers INTEGER,
          status VARCHAR,
          message VARCHAR
        )"""
    )
    conn.execute(
        f"""CREATE OR REPLACE VIEW {md_ref('completed_surveys_dataframe_long')} AS
         SELECT
           s.submission_id, s.created_at, s.updated_at, s.completed_at,
           s.survey_version, s.current_section_index, s.last_question_id,
           a.question_id, a.answer_json, a.answer_type
         FROM {md_ref('completed_submissions')} s
         LEFT JOIN {md_ref('completed_answers_long')} a
           ON s.submission_id = a.submission_id"""
    )


def ensure_kpi_views(conn) -> None:
    conn.execute(
        f"""CREATE OR REPLACE VIEW {md_ref('kpi_overview')} AS
         WITH answers_per_submission AS (
           SELECT submission_id, CAST(COUNT(*) AS INTEGER) AS answered_questions
           FROM {md_ref('completed_answers_long')} GROUP BY submission_id
         )
         SELECT
           CAST(COUNT(*) AS INTEGER) AS total_completed_surveys,
           CAST(COUNT(DISTINCT survey_version) AS INTEGER) AS survey_versions,
           COALESCE((SELECT AVG(answered_questions)::DOUBLE FROM answers_per_submission), 0) AS avg_answered_questions,
           COALESCE((SELECT median(answered_questions)::DOUBLE FROM answers_per_submission), 0) AS median_answered_questions,
           CAST(COUNT(*) FILTER (WHERE completed_at >= (NOW() - INTERVAL '24 hours')) AS INTEGER) AS completed_last_24h,
           CAST(COUNT(*) FILTER (WHERE completed_at >= (NOW() - INTERVAL '7 days')) AS INTEGER) AS completed_last_7d
         FROM {md_ref('completed_submissions')}"""
    )
    conn.execute(
        f"""CREATE OR REPLACE VIEW {md_ref('kpi_daily_completions_30d')} AS
         SELECT DATE_TRUNC('day', completed_at) AS completion_day,
                CAST(COUNT(*) AS INTEGER) AS completed_surveys
         FROM {md_ref('completed_submissions')}
         WHERE completed_at >= (NOW() - INTERVAL '30 days')
         GROUP BY 1 ORDER BY 1"""
    )
    conn.execute(
        f"""CREATE OR REPLACE VIEW {md_ref('kpi_question_completion')} AS
         WITH total AS (
           SELECT CAST(COUNT(*) AS INTEGER) AS total_completed
           FROM {md_ref('completed_submissions')}
         ),
         answered AS (
           SELECT question_id, CAST(COUNT(*) AS INTEGER) AS answered_count
           FROM {md_ref('completed_answers_long')} GROUP BY question_id
         )
         SELECT a.question_id, a.answered_count AS answered_count,
                CASE WHEN t.total_completed = 0 THEN 0
                     ELSE ROUND((a.answered_count::DOUBLE / t.total_completed) * 100, 2) END AS completion_rate_pct
         FROM answered a CROSS JOIN total t
         ORDER BY completion_rate_pct DESC, a.question_id ASC"""
    )
    conn.execute(
        f"""CREATE OR REPLACE VIEW {md_ref('kpi_answer_type_mix')} AS
         SELECT answer_type, CAST(COUNT(*) AS INTEGER) AS answer_count,
                ROUND((CAST(COUNT(*) AS DOUBLE) / NULLIF(SUM(CAST(COUNT(*) AS DOUBLE)) OVER (), 0)) * 100, 2) AS pct_of_answers
         FROM {md_ref('completed_answers_long')}
         GROUP BY answer_type ORDER BY answer_count DESC, answer_type ASC"""
    )


# ---------------------------------------------------------------------------
# Loading
# ---------------------------------------------------------------------------

def answer_type(answer) -> str:
    if isinstance(answer, list):
        return "array"
    if answer is None:
        return "null"
    if isinstance(answer, bool):
        return "boolean"
    if isinstance(answer, str):
        return "string"
    if isinstance(answer, (int, float)):
        return "number"
    return "object"


def load_submission(conn, normalized: dict, synced_at_iso: str) -> int:
    answer_count = 0
    conn.execute("BEGIN TRANSACTION")
    try:
        # Idempotent reload: clear any previous rows for this submission first.
        conn.execute(
            f"DELETE FROM {md_ref('completed_answers_long')} WHERE submission_id = ?",
            [normalized["submission_id"]],
        )
        conn.execute(
            f"DELETE FROM {md_ref('completed_submissions')} WHERE submission_id = ?",
            [normalized["submission_id"]],
        )
        conn.execute(
            f"""INSERT INTO {md_ref('completed_submissions')} (
              submission_id, created_at, updated_at, completed_at, survey_version,
              current_section_index, last_question_id, answers_json, synced_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), ?)""",
            [
                normalized["submission_id"],
                normalized["created_at"] or None,
                normalized["updated_at"] or None,
                normalized["completed_at"] or None,
                normalized["survey_version"],
                normalized["current_section_index"],
                normalized["last_question_id"],
                json.dumps(normalized["answers"]),
                synced_at_iso,
            ],
        )
        for question_id, answer in normalized["answers"].items():
            conn.execute(
                f"""INSERT INTO {md_ref('completed_answers_long')} (
                  submission_id, question_id, answer_json, answer_type, synced_at
                ) VALUES (?, ?, CAST(? AS JSON), ?, ?)""",
                [
                    normalized["submission_id"],
                    question_id,
                    json.dumps(answer),
                    answer_type(answer),
                    synced_at_iso,
                ],
            )
            answer_count += 1
        conn.execute("COMMIT")
    except Exception:
        try:
            conn.execute("ROLLBACK")
        except Exception:
            pass
        raise
    return answer_count


def rebuild_wide_dataframe(conn) -> None:
    question_rows = conn.execute(
        f"SELECT DISTINCT question_id FROM {md_ref('completed_answers_long')}"
    ).fetchall()
    question_ids = sorted(
        {str(row[0]) for row in question_rows if row and row[0] is not None and str(row[0]) != ""},
        key=cmp_to_key(compare_question_ids),
    )

    used_columns: set[str] = set()
    dynamic_columns = []
    for question_id in question_ids:
        column_name = to_dataframe_column(question_id)
        suffix = 2
        base = column_name
        while column_name in used_columns:
            column_name = f"{base}_{suffix}"
            suffix += 1
        used_columns.add(column_name)
        dynamic_columns.append((question_id, column_name))

    submission_rows = conn.execute(
        f"""SELECT submission_id, created_at, updated_at, completed_at, survey_version,
                   current_section_index, last_question_id, answers_json
            FROM {md_ref('completed_submissions')}
            ORDER BY completed_at DESC"""
    ).fetchall()

    conn.execute("BEGIN TRANSACTION")
    try:
        conn.execute(f"DROP TABLE IF EXISTS {md_ref('completed_surveys_dataframe_wide')}")
        wide_column_defs = [
            "submission_id VARCHAR",
            "created_at TIMESTAMP",
            "updated_at TIMESTAMP",
            "completed_at TIMESTAMP",
            "survey_version VARCHAR",
            "current_section_index INTEGER",
            "last_question_id VARCHAR",
            "answers_json JSON",
            *[f"{quote_identifier(column)} JSON" for _, column in dynamic_columns],
        ]
        conn.execute(
            f"CREATE TABLE {md_ref('completed_surveys_dataframe_wide')} ({', '.join(wide_column_defs)})"
        )

        insert_columns = [
            "submission_id", "created_at", "updated_at", "completed_at",
            "survey_version", "current_section_index", "last_question_id", "answers_json",
            *[column for _, column in dynamic_columns],
        ]
        insert_sql = (
            f"INSERT INTO {md_ref('completed_surveys_dataframe_wide')} "
            f"({', '.join(quote_identifier(c) for c in insert_columns)}) "
            f"VALUES ({', '.join('?' for _ in insert_columns)})"
        )

        for row in submission_rows:
            (submission_id, created_at, updated_at, completed_at,
             survey_version, current_section_index, last_question_id, answers_json) = row
            if isinstance(answers_json, str):
                answers_json_text = answers_json
            elif answers_json is None:
                answers_json_text = "{}"
            else:
                answers_json_text = json.dumps(answers_json)

            try:
                parsed_answers = json.loads(answers_json_text)
                if not isinstance(parsed_answers, dict):
                    parsed_answers = {}
            except (json.JSONDecodeError, TypeError):
                parsed_answers = {}

            row_values = [
                submission_id, created_at, updated_at, completed_at,
                survey_version, current_section_index, last_question_id, answers_json_text,
            ]
            for question_id, _column in dynamic_columns:
                if question_id in parsed_answers:
                    row_values.append(json.dumps(parsed_answers[question_id]))
                else:
                    row_values.append(None)
            conn.execute(insert_sql, row_values)

        conn.execute(
            f"""CREATE OR REPLACE VIEW {md_ref('self_updating_completed_surveys_df')} AS
             SELECT * FROM {md_ref('completed_surveys_dataframe_wide')}"""
        )
        conn.execute("COMMIT")
    except Exception:
        try:
            conn.execute("ROLLBACK")
        except Exception:
            pass
        raise


# ---------------------------------------------------------------------------
# Survey definition (best effort)
# ---------------------------------------------------------------------------

def load_survey_definition_from_disk(env: dict) -> dict:
    definition_path = find_survey_definition_path(env)
    if not definition_path.exists():
        raise FileNotFoundError("survey definition JSON was not found")
    survey = json.loads(definition_path.read_text(encoding="utf-8"))
    if not isinstance(survey.get("sections"), list):
        raise ValueError("survey definition must contain a sections array")
    return survey


def sync_survey_questions(conn, definition: dict, env: dict) -> int:
    survey_version = env.get("SURVEY_DEFINITION_VERSION") or "default"
    questions = []
    for section_index, section in enumerate(definition["sections"]):
        for question_index, question in enumerate(section["questions"]):
            questions.append((section_index, question_index, section["title"], question))

    conn.execute("BEGIN TRANSACTION")
    try:
        conn.execute(
            f"DELETE FROM {md_ref('survey_questions')} WHERE survey_version = ?",
            [survey_version],
        )
        for section_index, question_index, section_title, question in questions:
            conn.execute(
                f"""INSERT INTO {md_ref('survey_questions')} (
                  survey_version, section_index, question_index, section_title, question_id,
                  question_text, question_type, description, data_location, options_json, question_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), CAST(? AS JSON))""",
                [
                    survey_version,
                    section_index,
                    question_index,
                    section_title,
                    str(question["id"]),
                    question["text"],
                    question["type"],
                    question.get("description"),
                    question.get("data_location"),
                    json.dumps(question.get("options")),
                    json.dumps(question),
                ],
            )
        conn.execute("COMMIT")
    except Exception:
        try:
            conn.execute("ROLLBACK")
        except Exception:
            pass
        raise
    return len(questions)


# ---------------------------------------------------------------------------
# Main transform
# ---------------------------------------------------------------------------

def transform_responses(
    conn=None,
    *,
    responses_dir: Optional[Path] = None,
    processed_dir: Optional[Path] = None,
    dry_run: bool = False,
    move_to_processed: bool = True,
    sync_survey_questions_flag: bool = True,
    survey_definition: Optional[dict] = None,
    env: Optional[dict] = None,
    now: Callable[[], datetime] = iso_now,
    log: Callable[[str], None] = print,
) -> dict:
    env = os.environ if env is None else env
    responses_dir = Path(responses_dir) if responses_dir else default_responses_dir()
    processed_dir = Path(processed_dir) if processed_dir else responses_dir / "processed"
    move_to_processed = move_to_processed and not dry_run

    started_at_date = now()
    started_at = format_iso(started_at_date)
    run_id = f"transform_{int(started_at_date.timestamp() * 1000)}"

    summary = {
        "runId": run_id,
        "startedAt": started_at,
        "completedAt": started_at,
        "dryRun": dry_run,
        "responsesDir": str(responses_dir),
        "processedDir": str(processed_dir),
        "filesFound": 0,
        "filesValid": 0,
        "filesUploaded": 0,
        "filesMoved": 0,
        "answersLoaded": 0,
        "surveyQuestionsLoaded": 0,
        "failures": [],
    }

    if not dry_run and conn is None:
        raise ValueError("[transform] a MotherDuck connection is required unless dry_run is set")

    responses_dir.mkdir(parents=True, exist_ok=True)
    pending_files = list_pending_response_files(responses_dir)
    summary["filesFound"] = len(pending_files)
    log(f"[transform] {run_id}: {len(pending_files)} pending file(s) in {responses_dir}"
        + (" (dry-run)" if dry_run else ""))

    if not dry_run:
        ensure_schema(conn)

    for file_name in pending_files:
        file_path = responses_dir / file_name
        try:
            raw_text = file_path.read_text(encoding="utf-8")
            normalized = parse_completed_response_file(raw_text, file_name)
        except Exception as error:
            message = str(error)
            summary["failures"].append({"fileName": file_name, "error": message})
            log(f"[transform] SKIP {file_name}: {message} (left pending)")
            continue
        summary["filesValid"] += 1

        if dry_run:
            log(f"[transform] OK {file_name}: submission {normalized['submission_id']}, "
                f"{len(normalized['answers'])} answer(s)")
            continue

        try:
            loaded = load_submission(conn, normalized, format_iso(now()))
            summary["filesUploaded"] += 1
            summary["answersLoaded"] += loaded
            log(f"[transform] UPLOADED {file_name}: {loaded} answer(s)")
        except Exception as error:
            message = str(error)
            summary["failures"].append({"fileName": file_name, "error": message})
            log(f"[transform] FAIL {file_name}: {message} (left pending)")
            continue

        if move_to_processed:
            try:
                processed_dir.mkdir(parents=True, exist_ok=True)
                destination = processed_dir / file_name
                destination.unlink(missing_ok=True)
                file_path.rename(destination)
                summary["filesMoved"] += 1
                log(f"[transform] MOVED {file_name} -> {processed_dir}/")
            except Exception as error:
                message = str(error)
                summary["failures"].append({
                    "fileName": file_name,
                    "error": "uploaded to MotherDuck but failed to move to processed/: "
                             f"{message} (safe to re-run; upload is idempotent)",
                })
                log(f"[transform] WARN {file_name}: uploaded but move to processed/ failed: {message}")

    if not dry_run:
        rebuild_wide_dataframe(conn)
        ensure_kpi_views(conn)
        log("[transform] rebuilt completed_surveys_dataframe_wide + KPI views")

        if sync_survey_questions_flag:
            try:
                definition = survey_definition or load_survey_definition_from_disk(env)
                summary["surveyQuestionsLoaded"] = sync_survey_questions(conn, definition, env)
                log(f"[transform] loaded {summary['surveyQuestionsLoaded']} survey question(s)")
            except Exception as error:
                log(f"[transform] WARN survey question sync skipped: {error}")

        completed_at = format_iso(now())
        summary["completedAt"] = completed_at
        if not summary["failures"]:
            status = "success"
        elif summary["filesUploaded"] > 0:
            status = "partial"
        else:
            status = "failed"
        message = (
            f"{summary['filesUploaded']}/{summary['filesValid']} valid file(s) uploaded, "
            f"{summary['filesMoved']} moved to processed/, {len(summary['failures'])} failure(s)"
        )
        try:
            conn.execute(
                f"""INSERT INTO {md_ref('elt_runs')} (
                  run_id, started_at, completed_at, extracted_submissions,
                  loaded_submissions, loaded_answers, status, message
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                [
                    run_id, started_at, completed_at, summary["filesValid"],
                    summary["filesUploaded"], summary["answersLoaded"], status, message,
                ],
            )
        except Exception as error:
            log(f"[transform] WARN could not record elt_run: {error}")
    else:
        summary["completedAt"] = format_iso(now())

    log(
        f"[transform] {run_id} done: found={summary['filesFound']} valid={summary['filesValid']} "
        f"uploaded={summary['filesUploaded']} moved={summary['filesMoved']} "
        f"answers={summary['answersLoaded']} failures={len(summary['failures'])}"
        + (" (dry-run, nothing written)" if dry_run else "")
    )
    return summary


# ---------------------------------------------------------------------------
# MotherDuck connection + CLI
# ---------------------------------------------------------------------------

def connect_motherduck(motherduck_db: str, motherduck_token: str):
    try:
        import duckdb
    except ImportError as error:
        raise RuntimeError(
            "the 'duckdb' Python package is not installed. Install it with: "
            "pip install -r scripts/requirements.txt"
        ) from error

    from urllib.parse import quote

    conn = duckdb.connect(":memory:")
    conn.execute("PRAGMA threads=4")
    try:
        conn.execute("INSTALL motherduck")
        conn.execute("LOAD motherduck")
    except Exception as error:
        conn.close()
        raise RuntimeError(f"failed to load the MotherDuck DuckDB extension: {error}") from error

    md_uri = f"md:{motherduck_db}?motherduck_token={quote(motherduck_token, safe='')}"
    escaped_uri = md_uri.replace("'", "''")
    try:
        conn.execute(f"ATTACH '{escaped_uri}' AS md")
    except Exception as error:
        conn.close()
        raise RuntimeError(
            f"failed to attach to MotherDuck database '{motherduck_db}': {error}"
        ) from error
    return conn


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Upload accumulated survey response files to MotherDuck.",
    )
    parser.add_argument("--dry-run", action="store_true",
                        help="validate pending files only; write nothing anywhere")
    parser.add_argument("--no-move", action="store_true",
                        help="upload but leave files in place (re-runs are idempotent)")
    parser.add_argument("--dir", dest="responses_dir", default=None,
                        help="responses directory (overrides RESPONSES_DIR)")
    parser.add_argument("--processed-dir", dest="processed_dir", default=None,
                        help="where uploaded files are moved (default: <dir>/processed)")
    return parser


def main(argv: Optional[list] = None, env: Optional[dict] = None) -> int:
    env = os.environ if env is None else env
    args = build_parser().parse_args(argv)

    responses_dir = resolve_responses_dir(env, args.responses_dir)
    processed_dir = (
        Path(args.processed_dir).expanduser().resolve()
        if args.processed_dir
        else responses_dir / "processed"
    )

    if args.dry_run:
        try:
            summary = transform_responses(
                responses_dir=responses_dir,
                processed_dir=processed_dir,
                dry_run=True,
                move_to_processed=False,
                env=env,
            )
        except Exception as error:
            print(f"[transform] Dry-run failed: {error}", file=sys.stderr)
            return 1
        print(json.dumps(summary, indent=2))
        return 1 if summary["failures"] else 0

    motherduck_db = env.get("MOTHERDUCK_DB", "")
    motherduck_token = env.get("MOTHERDUCK_TOKEN", "")
    if not motherduck_db or not motherduck_token:
        print(
            "[transform] MOTHERDUCK_DB and MOTHERDUCK_TOKEN must be set "
            "(or run with --dry-run to validate files only).",
            file=sys.stderr,
        )
        return 1

    conn = None
    try:
        conn = connect_motherduck(motherduck_db, motherduck_token)
        print(f"[transform] Connected to MotherDuck database '{motherduck_db}'")
        summary = transform_responses(
            conn,
            responses_dir=responses_dir,
            processed_dir=processed_dir,
            dry_run=False,
            move_to_processed=not args.no_move,
            env=env,
        )
        print(json.dumps(summary, indent=2))
        return 1 if summary["failures"] else 0
    except Exception as error:
        print(f"[transform] Upload failed: {error}", file=sys.stderr)
        return 1
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


if __name__ == "__main__":
    sys.exit(main())
