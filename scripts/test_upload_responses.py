"""Unit tests for upload_responses_to_motherduck.py.

Run with the standard library only (duckdb is lazy-imported by the script,
so these tests need no third-party packages):

    python3 -m unittest test_upload_responses -v      # from scripts/
    python3 scripts/test_upload_responses.py          # from repo root
"""

import json
import tempfile
import unittest
from pathlib import Path

import upload_responses_to_motherduck as transform


def make_payload(submission_id="sub_one", answers=None, **overrides):
    payload = {
        "schema_version": 1,
        "submission_id": submission_id,
        "survey_version": "default",
        "created_at": "2026-12-12T10:00:00.000Z",
        "completed_at": "2026-12-12T10:30:00.000Z",
        "updated_at": "2026-12-12T10:30:00.000Z",
        "current_section_index": 1,
        "last_question_id": "1",
        "written_at": "2026-12-12T10:30:00.000Z",
        "responses": [
            {"question_number": number, "question_position": index + 1, "response": response}
            for index, (number, response) in enumerate(
                (answers or {}).items()
            )
        ],
    }
    payload.update(overrides)
    return payload


def write_response_file(responses_dir: Path, payload: dict) -> Path:
    responses_dir.mkdir(parents=True, exist_ok=True)
    path = responses_dir / f"{payload['submission_id']}.json"
    path.write_text(json.dumps(payload), encoding="utf-8")
    return path


class FakeConnection:
    """DuckDB-connection stand-in recording calls and keeping loaded rows."""

    def __init__(self):
        self.calls = []  # list of (sql, params)
        self.submissions = {}  # submission_id -> insert params
        self.long_answers = []  # list of dicts
        self.fail_submission_id = None
        self._last_sql = ""

    def execute(self, sql, params=None):
        params = list(params) if params is not None else []
        self.calls.append((sql, params))
        self._last_sql = sql

        if 'INSERT INTO "md"."main"."completed_submissions"' in sql:
            if self.fail_submission_id == params[0]:
                raise RuntimeError(f"simulated insert failure for {params[0]}")
            self.submissions[params[0]] = params
        elif 'INSERT INTO "md"."main"."completed_answers_long"' in sql:
            self.long_answers.append(
                {"submission_id": params[0], "question_id": params[1], "answer_json": params[2]}
            )
        elif 'DELETE FROM "md"."main"."completed_answers_long"' in sql:
            self.long_answers = [r for r in self.long_answers if r["submission_id"] != params[0]]
        elif 'DELETE FROM "md"."main"."completed_submissions"' in sql:
            self.submissions.pop(params[0], None)
        return self

    def fetchall(self):
        sql = self._last_sql
        if "SELECT DISTINCT question_id" in sql:
            ids = sorted({row["question_id"] for row in self.long_answers})
            return [(question_id,) for question_id in ids]
        if sql.strip().upper().startswith("SELECT") and '"completed_submissions"' in sql:
            return [
                (p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7])
                for p in self.submissions.values()
            ]
        return []

    def calls_matching(self, fragment):
        return [(sql, params) for sql, params in self.calls if fragment in sql]


class TransformResponsesTest(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.responses_dir = Path(self.temp_dir.name) / "responses"

    def tearDown(self):
        self.temp_dir.cleanup()

    def run_transform(self, connection, **kwargs):
        kwargs.setdefault("responses_dir", self.responses_dir)
        kwargs.setdefault("sync_survey_questions_flag", False)
        kwargs.setdefault("log", lambda _message: None)
        kwargs.setdefault("env", {})
        return transform.transform_responses(connection, **kwargs)

    def test_uploads_accumulated_files_and_moves_to_processed(self):
        write_response_file(self.responses_dir, make_payload(
            answers={1: "Texas", 11: 12345, 0.1: "note"}))
        write_response_file(self.responses_dir, make_payload(
            submission_id="sub_two", answers={2: "second"}))

        connection = FakeConnection()
        summary = self.run_transform(connection)

        self.assertEqual(summary["filesFound"], 2)
        self.assertEqual(summary["filesValid"], 2)
        self.assertEqual(summary["filesUploaded"], 2)
        self.assertEqual(summary["filesMoved"], 2)
        self.assertEqual(summary["answersLoaded"], 4)
        self.assertEqual(summary["failures"], [])

        remaining = sorted(p.name for p in self.responses_dir.iterdir())
        self.assertEqual(remaining, ["processed"])
        processed = sorted(p.name for p in (self.responses_dir / "processed").iterdir())
        self.assertEqual(processed, ["sub_one.json", "sub_two.json"])

        submission_insert = next(
            params for _sql, params in connection.calls
            if 'INSERT INTO "md"."main"."completed_submissions"' in _sql and params[0] == "sub_one"
        )
        self.assertEqual(
            json.loads(submission_insert[7]),
            {"0.1": "note", "1": "Texas", "11": 12345},
        )
        question_ids = {row["question_id"] for row in connection.long_answers}
        self.assertTrue({"0.1", "1", "11", "2"}.issubset(question_ids))

        # Idempotent reload: DELETE for the submission precedes its INSERT.
        delete_index = next(
            i for i, (sql, params) in enumerate(connection.calls)
            if 'DELETE FROM "md"."main"."completed_answers_long"' in sql and params[0] == "sub_one"
        )
        insert_index = next(
            i for i, (sql, params) in enumerate(connection.calls)
            if 'INSERT INTO "md"."main"."completed_submissions"' in sql and params[0] == "sub_one"
        )
        self.assertLess(delete_index, insert_index)

        wide_create = connection.calls_matching(
            'CREATE TABLE "md"."main"."completed_surveys_dataframe_wide"')
        self.assertIn('"q_0_1"', wide_create[0][0])
        self.assertEqual(len(connection.calls_matching(
            'CREATE OR REPLACE VIEW "md"."main"."kpi_overview"')), 1)
        elt_inserts = connection.calls_matching('INSERT INTO "md"."main"."elt_runs"')
        self.assertEqual(len(elt_inserts), 1)
        self.assertEqual(elt_inserts[0][1][6], "success")
        self.assertEqual(elt_inserts[0][1][4], 2)

    def test_dry_run_validates_without_touching_database_or_moving(self):
        write_response_file(self.responses_dir, make_payload(answers={1: "Texas"}))

        connection = FakeConnection()
        summary = self.run_transform(connection, dry_run=True)

        self.assertEqual(summary["filesValid"], 1)
        self.assertEqual(summary["filesUploaded"], 0)
        self.assertEqual(summary["filesMoved"], 0)
        self.assertEqual(connection.calls, [])
        self.assertTrue((self.responses_dir / "sub_one.json").exists())
        self.assertFalse((self.responses_dir / "processed").exists())

    def test_invalid_files_stay_pending_without_blocking_valid_ones(self):
        self.responses_dir.mkdir(parents=True)
        (self.responses_dir / "broken.json").write_text("{not json", encoding="utf-8")
        mismatched = make_payload(submission_id="other_id")
        (self.responses_dir / "mismatch.json").write_text(
            json.dumps(mismatched), encoding="utf-8")
        write_response_file(self.responses_dir, make_payload(answers={1: "Texas"}))

        connection = FakeConnection()
        summary = self.run_transform(connection)

        self.assertEqual(summary["filesFound"], 3)
        self.assertEqual(summary["filesValid"], 1)
        self.assertEqual(summary["filesUploaded"], 1)
        self.assertEqual(
            [f["fileName"] for f in summary["failures"]],
            ["broken.json", "mismatch.json"],
        )
        self.assertIn("does not match file name", summary["failures"][1]["error"])

        self.assertTrue((self.responses_dir / "broken.json").exists())
        self.assertTrue((self.responses_dir / "mismatch.json").exists())
        self.assertTrue((self.responses_dir / "processed" / "sub_one.json").exists())

        elt_inserts = connection.calls_matching('INSERT INTO "md"."main"."elt_runs"')
        self.assertEqual(elt_inserts[0][1][6], "partial")

    def test_rolls_back_and_leaves_file_pending_when_upload_fails(self):
        write_response_file(self.responses_dir, make_payload(submission_id="bad_sub"))
        write_response_file(self.responses_dir, make_payload(answers={1: "Texas"}))

        connection = FakeConnection()
        connection.fail_submission_id = "bad_sub"
        summary = self.run_transform(connection)

        self.assertEqual(summary["filesUploaded"], 1)
        self.assertEqual(len(summary["failures"]), 1)
        self.assertEqual(summary["failures"][0]["fileName"], "bad_sub.json")
        self.assertEqual(len(connection.calls_matching("ROLLBACK")), 1)
        self.assertTrue((self.responses_dir / "bad_sub.json").exists())
        self.assertTrue((self.responses_dir / "processed" / "sub_one.json").exists())

    def test_no_pending_files_is_a_noop_success(self):
        connection = FakeConnection()
        summary = self.run_transform(connection)

        self.assertEqual(summary["filesFound"], 0)
        self.assertEqual(summary["filesUploaded"], 0)
        self.assertEqual(summary["failures"], [])
        self.assertEqual(len(connection.calls_matching(
            'CREATE TABLE IF NOT EXISTS "md"."main"."completed_submissions"')), 1)
        elt_inserts = connection.calls_matching('INSERT INTO "md"."main"."elt_runs"')
        self.assertEqual(elt_inserts[0][1][6], "success")
        self.assertEqual(elt_inserts[0][1][4], 0)

    def test_second_run_finds_nothing_pending(self):
        write_response_file(self.responses_dir, make_payload(answers={1: "Texas"}))
        self.run_transform(FakeConnection())

        second = FakeConnection()
        summary = self.run_transform(second)
        self.assertEqual(summary["filesFound"], 0)
        self.assertEqual(second.calls_matching(
            'INSERT INTO "md"."main"."completed_submissions"'), [])

    def test_loads_injected_survey_definition(self):
        write_response_file(self.responses_dir, make_payload(answers={1: "Texas"}))

        connection = FakeConnection()
        summary = self.run_transform(
            connection,
            sync_survey_questions_flag=True,
            survey_definition={
                "sections": [{
                    "title": "Location Information",
                    "questions": [
                        {"id": 1, "text": "State?", "type": "select"},
                        {"id": 0.1, "text": "Info", "type": "info"},
                    ],
                }]
            },
        )

        self.assertEqual(summary["surveyQuestionsLoaded"], 2)
        inserts = connection.calls_matching('INSERT INTO "md"."main"."survey_questions"')
        self.assertEqual(len(inserts), 2)
        self.assertEqual(inserts[0][1][0], "default")
        self.assertEqual(inserts[0][1][3], "Location Information")
        self.assertEqual(inserts[0][1][4], "1")
        self.assertEqual(inserts[1][1][4], "0.1")

    def test_requires_connection_unless_dry_run(self):
        with self.assertRaises(ValueError):
            self.run_transform(None)


class CliMainTest(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.responses_dir = Path(self.temp_dir.name) / "responses"

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_missing_motherduck_env_returns_1_and_leaves_files_pending(self):
        write_response_file(self.responses_dir, make_payload(answers={1: "Texas"}))

        exit_code = transform.main(["--dir", str(self.responses_dir)], env={})

        self.assertEqual(exit_code, 1)
        self.assertTrue((self.responses_dir / "sub_one.json").exists())

    def test_dry_run_via_cli_returns_0_and_moves_nothing(self):
        write_response_file(self.responses_dir, make_payload(answers={1: "Texas"}))

        exit_code = transform.main(["--dry-run", "--dir", str(self.responses_dir)], env={})

        self.assertEqual(exit_code, 0)
        self.assertFalse((self.responses_dir / "processed").exists())


if __name__ == "__main__":
    unittest.main()
