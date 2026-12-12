/**
 * transformResponses.ts — batch transformer: uploads accumulated response
 * files from `static/responses/` (`RESPONSES_DIR`) to MotherDuck.
 *
 * This is the separate upload step that replaces the old immediate
 * DB → MotherDuck sync on completion:
 *
 *   survey completes ──► server/responseFile.ts writes
 *                        <RESPONSES_DIR>/<submission_id>.json
 *   (files accumulate) ──► this transformer (cron or manual run)
 *                        ──► MotherDuck tables (md.main.*)
 *                        ──► file moved to <RESPONSES_DIR>/processed/
 *
 * Properties:
 *  - Idempotent: each file's rows are deleted-then-reinserted for its
 *    submission_id inside a transaction, so re-running after a crash
 *    (e.g. uploaded but not yet moved) cannot duplicate data.
 *  - A file that fails validation or upload stays pending and is reported
 *    in the summary; other files in the same run still upload.
 *  - Files are only moved to processed/ AFTER MotherDuck commits them.
 *  - After loading, the wide dataframe table, KPI views and the
 *    survey_questions table are refreshed from MotherDuck state (the same
 *    objects analytics.ts maintains), plus an elt_runs audit row.
 *
 * CLI: server/transformResponsesCLI.ts (`npm run upload:responses`).
 *
 * NOTE: table DDL below mirrors analytics.ts (ensureAnalyticsObjects /
 * ensureCuratedKpiViews) with the md catalog baked in. Keep the two in
 * sync if either changes.
 */

import { existsSync, readFileSync } from 'fs';
import { mkdir, readdir, readFile, rename } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  RESPONSE_FILE_SCHEMA_VERSION,
  compareQuestionIds,
  getResponsesDir,
  isValidSubmissionId,
  type CompletedResponseFile,
} from './responseFile.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Minimal subset of DuckDBConnection used here (easy to fake in tests). */
export interface TransformerConnection {
  run(sql: string, params?: unknown[]): Promise<unknown>;
  runAndReadAll(
    sql: string,
    params?: unknown[],
  ): Promise<{ getRowObjectsJS: () => Array<Record<string, unknown>> }>;
}

export interface NormalizedResponse {
  submission_id: string;
  survey_version: string;
  created_at: string;
  completed_at: string;
  updated_at: string;
  current_section_index: number;
  last_question_id: string | null;
  answers: Record<string, unknown>;
}

export interface TransformFailure {
  fileName: string;
  error: string;
}

export interface TransformResponsesOptions {
  /** Required unless dryRun. */
  connection?: TransformerConnection;
  /** Default: getResponsesDir() (RESPONSES_DIR or <repo>/static/responses). */
  responsesDir?: string;
  /** Default: <responsesDir>/processed. */
  processedDir?: string;
  /** Parse/validate only: no DB writes, no file moves, no connection needed. */
  dryRun?: boolean;
  /** Move uploaded files to processedDir afterwards. Default true (false in dryRun). */
  moveToProcessed?: boolean;
  /** Set false to skip refreshing the survey_questions table. */
  syncSurveyQuestions?: boolean;
  /** Parsed survey definition to load; defaults to src/data/survey_data.json. */
  surveyDefinition?: unknown;
  now?: () => Date;
  log?: (message: string) => void;
}

export interface TransformSummary {
  runId: string;
  startedAt: string;
  completedAt: string;
  dryRun: boolean;
  responsesDir: string;
  processedDir: string;
  filesFound: number;
  /** Files that parsed and validated (in dryRun: would-be uploads). */
  filesValid: number;
  filesUploaded: number;
  filesMoved: number;
  answersLoaded: number;
  surveyQuestionsLoaded: number;
  failures: TransformFailure[];
}

// ── MotherDuck schema (mirrors analytics.ts, md catalog) ─────────────────────

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function mdRef(tableName: string): string {
  return `${quoteIdentifier('md')}.${quoteIdentifier('main')}.${quoteIdentifier(tableName)}`;
}

function toDataframeColumn(questionId: string): string {
  const cleaned = questionId.replace(/[^a-zA-Z0-9_]/g, '_');
  return `q_${cleaned}`;
}

async function ensureTransformSchema(connection: TransformerConnection): Promise<void> {
  await connection.run(
    `CREATE TABLE IF NOT EXISTS ${mdRef('completed_submissions')} (
      submission_id VARCHAR PRIMARY KEY,
      created_at TIMESTAMP,
      updated_at TIMESTAMP,
      completed_at TIMESTAMP,
      survey_version VARCHAR,
      current_section_index INTEGER,
      last_question_id VARCHAR,
      answers_json JSON,
      synced_at TIMESTAMP
    )`,
  );

  await connection.run(
    `CREATE TABLE IF NOT EXISTS ${mdRef('completed_answers_long')} (
      submission_id VARCHAR,
      question_id VARCHAR,
      answer_json JSON,
      answer_type VARCHAR,
      synced_at TIMESTAMP
    )`,
  );

  await connection.run(
    `CREATE TABLE IF NOT EXISTS ${mdRef('survey_questions')} (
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
    )`,
  );

  await connection.run(
    `CREATE TABLE IF NOT EXISTS ${mdRef('elt_runs')} (
      run_id VARCHAR,
      started_at TIMESTAMP,
      completed_at TIMESTAMP,
      extracted_submissions INTEGER,
      loaded_submissions INTEGER,
      loaded_answers INTEGER,
      status VARCHAR,
      message VARCHAR
    )`,
  );

  await connection.run(
    `CREATE OR REPLACE VIEW ${mdRef('completed_surveys_dataframe_long')} AS
     SELECT
       s.submission_id,
       s.created_at,
       s.updated_at,
       s.completed_at,
       s.survey_version,
       s.current_section_index,
       s.last_question_id,
       a.question_id,
       a.answer_json,
       a.answer_type
     FROM ${mdRef('completed_submissions')} s
     LEFT JOIN ${mdRef('completed_answers_long')} a
       ON s.submission_id = a.submission_id`,
  );
}

async function ensureKpiViews(connection: TransformerConnection): Promise<void> {
  await connection.run(
    `CREATE OR REPLACE VIEW ${mdRef('kpi_overview')} AS
     WITH answers_per_submission AS (
       SELECT submission_id, CAST(COUNT(*) AS INTEGER) AS answered_questions
       FROM ${mdRef('completed_answers_long')}
       GROUP BY submission_id
     )
     SELECT
       CAST(COUNT(*) AS INTEGER) AS total_completed_surveys,
       CAST(COUNT(DISTINCT survey_version) AS INTEGER) AS survey_versions,
       COALESCE(
         (SELECT AVG(answered_questions)::DOUBLE FROM answers_per_submission),
         0
       ) AS avg_answered_questions,
       COALESCE(
         (SELECT median(answered_questions)::DOUBLE FROM answers_per_submission),
         0
       ) AS median_answered_questions,
       CAST(COUNT(*) FILTER (
         WHERE completed_at >= (NOW() - INTERVAL '24 hours')
       ) AS INTEGER) AS completed_last_24h,
       CAST(COUNT(*) FILTER (
         WHERE completed_at >= (NOW() - INTERVAL '7 days')
       ) AS INTEGER) AS completed_last_7d
     FROM ${mdRef('completed_submissions')}`,
  );

  await connection.run(
    `CREATE OR REPLACE VIEW ${mdRef('kpi_daily_completions_30d')} AS
     SELECT
       DATE_TRUNC('day', completed_at) AS completion_day,
       CAST(COUNT(*) AS INTEGER) AS completed_surveys
     FROM ${mdRef('completed_submissions')}
     WHERE completed_at >= (NOW() - INTERVAL '30 days')
     GROUP BY 1
     ORDER BY 1`,
  );

  await connection.run(
    `CREATE OR REPLACE VIEW ${mdRef('kpi_question_completion')} AS
     WITH total AS (
       SELECT CAST(COUNT(*) AS INTEGER) AS total_completed
       FROM ${mdRef('completed_submissions')}
     ),
     answered AS (
       SELECT question_id, CAST(COUNT(*) AS INTEGER) AS answered_count
       FROM ${mdRef('completed_answers_long')}
       GROUP BY question_id
     )
     SELECT
       a.question_id,
       a.answered_count AS answered_count,
       CASE
         WHEN t.total_completed = 0 THEN 0
         ELSE ROUND((a.answered_count::DOUBLE / t.total_completed) * 100, 2)
       END AS completion_rate_pct
     FROM answered a
     CROSS JOIN total t
     ORDER BY completion_rate_pct DESC, a.question_id ASC`,
  );

  await connection.run(
    `CREATE OR REPLACE VIEW ${mdRef('kpi_answer_type_mix')} AS
     SELECT
       answer_type,
       CAST(COUNT(*) AS INTEGER) AS answer_count,
       ROUND((CAST(COUNT(*) AS DOUBLE) / NULLIF(SUM(CAST(COUNT(*) AS DOUBLE)) OVER (), 0)) * 100, 2) AS pct_of_answers
     FROM ${mdRef('completed_answers_long')}
     GROUP BY answer_type
     ORDER BY answer_count DESC, answer_type ASC`,
  );
}

// ── Parsing / validation ─────────────────────────────────────────────────────

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback;
}

/**
 * Parse and validate one response file's text. `fileName` is the basename
 * (`<submission_id>.json`); the payload's submission_id must match it.
 * Throws with a descriptive message on any problem — callers treat a throw
 * as "leave pending, record failure".
 */
export function parseCompletedResponseFile(rawText: string, fileName: string): NormalizedResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (error) {
    throw new Error(`invalid JSON: ${error instanceof Error ? error.message : 'unknown error'}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('payload is not a JSON object');
  }
  const payload = parsed as Partial<CompletedResponseFile> & Record<string, unknown>;

  if (payload.schema_version !== RESPONSE_FILE_SCHEMA_VERSION) {
    throw new Error(
      `unsupported schema_version ${JSON.stringify(payload.schema_version)} (expected ${RESPONSE_FILE_SCHEMA_VERSION})`,
    );
  }

  if (!isValidSubmissionId(payload.submission_id)) {
    throw new Error(`invalid submission_id ${JSON.stringify(payload.submission_id)}`);
  }

  const expectedFromFileName = fileName.replace(/\.json$/, '');
  if (payload.submission_id !== expectedFromFileName) {
    throw new Error(
      `submission_id ${JSON.stringify(payload.submission_id)} does not match file name ${JSON.stringify(fileName)}`,
    );
  }

  if (!Array.isArray(payload.responses)) {
    throw new Error('responses is not an array');
  }

  const answers: Record<string, unknown> = {};
  for (const entry of payload.responses as unknown as Array<Record<string, unknown>>) {
    if (!entry || typeof entry !== 'object') {
      throw new Error('responses entry is not an object');
    }
    const questionNumber = entry['question_number'];
    if (
      (typeof questionNumber !== 'number' && typeof questionNumber !== 'string') ||
      questionNumber === '' ||
      (typeof questionNumber === 'number' && !Number.isFinite(questionNumber))
    ) {
      throw new Error(`invalid question_number ${JSON.stringify(questionNumber)}`);
    }
    if (!Object.prototype.hasOwnProperty.call(entry, 'response')) {
      throw new Error(`response entry for question ${String(questionNumber)} has no "response" field`);
    }
    const questionId = String(questionNumber);
    if (Object.prototype.hasOwnProperty.call(answers, questionId)) {
      throw new Error(`duplicate question_number ${questionId}`);
    }
    answers[questionId] = entry['response'];
  }

  const writtenAt = asString(payload.written_at, '');
  return {
    submission_id: payload.submission_id,
    survey_version: asString(payload.survey_version, 'default'),
    created_at: asString(payload.created_at, writtenAt),
    completed_at: asString(payload.completed_at, writtenAt),
    updated_at: asString(payload.updated_at, writtenAt),
    current_section_index: typeof payload.current_section_index === 'number' ? payload.current_section_index : 0,
    last_question_id: typeof payload.last_question_id === 'string' ? payload.last_question_id : null,
    answers,
  };
}

/** Top-level `<responsesDir>/*.json` files (never descends into processed/). */
export async function listPendingResponseFiles(responsesDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(responsesDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

// ── Loading ──────────────────────────────────────────────────────────────────

function answerType(answer: unknown): string {
  if (Array.isArray(answer)) return 'array';
  if (answer === null) return 'null';
  return typeof answer;
}

async function loadSubmission(
  connection: TransformerConnection,
  normalized: NormalizedResponse,
  syncedAtIso: string,
): Promise<number> {
  let answerCount = 0;

  await connection.run('BEGIN TRANSACTION');
  try {
    // Idempotent reload: clear any previous rows for this submission first,
    // so a re-run after a crash between upload and file-move cannot duplicate.
    await connection.run(
      `DELETE FROM ${mdRef('completed_answers_long')} WHERE submission_id = ?`,
      [normalized.submission_id],
    );
    await connection.run(
      `DELETE FROM ${mdRef('completed_submissions')} WHERE submission_id = ?`,
      [normalized.submission_id],
    );

    await connection.run(
      `INSERT INTO ${mdRef('completed_submissions')} (
        submission_id, created_at, updated_at, completed_at, survey_version,
        current_section_index, last_question_id, answers_json, synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), ?)`,
      [
        normalized.submission_id,
        normalized.created_at || null,
        normalized.updated_at || null,
        normalized.completed_at || null,
        normalized.survey_version,
        normalized.current_section_index,
        normalized.last_question_id,
        JSON.stringify(normalized.answers),
        syncedAtIso,
      ],
    );

    for (const [questionId, answer] of Object.entries(normalized.answers)) {
      await connection.run(
        `INSERT INTO ${mdRef('completed_answers_long')} (
          submission_id, question_id, answer_json, answer_type, synced_at
        ) VALUES (?, ?, CAST(? AS JSON), ?, ?)`,
        [
          normalized.submission_id,
          questionId,
          JSON.stringify(answer),
          answerType(answer),
          syncedAtIso,
        ],
      );
      answerCount += 1;
    }

    await connection.run('COMMIT');
  } catch (error) {
    await connection.run('ROLLBACK').catch(() => undefined);
    throw error;
  }

  return answerCount;
}

interface SubmissionRow {
  submission_id: string;
  created_at: unknown;
  updated_at: unknown;
  completed_at: unknown;
  survey_version: unknown;
  current_section_index: unknown;
  last_question_id: unknown;
  answers_json: unknown;
}

/** Rebuild completed_surveys_dataframe_wide (+ self-updating view) from MotherDuck state. */
async function rebuildWideDataframe(connection: TransformerConnection): Promise<void> {
  const questionReader = await connection.runAndReadAll(
    `SELECT DISTINCT question_id FROM ${mdRef('completed_answers_long')}`,
  );
  const questionIds = questionReader
    .getRowObjectsJS()
    .map((row) => String(row['question_id']))
    .filter(Boolean)
    .sort(compareQuestionIds);

  const usedColumns = new Set<string>();
  const dynamicColumns = questionIds.map((questionId) => {
    let columnName = toDataframeColumn(questionId);
    let suffix = 2;
    while (usedColumns.has(columnName)) {
      columnName = `${toDataframeColumn(questionId)}_${suffix}`;
      suffix += 1;
    }
    usedColumns.add(columnName);
    return { questionId, columnName };
  });

  const submissionReader = await connection.runAndReadAll(
    `SELECT submission_id, created_at, updated_at, completed_at, survey_version,
            current_section_index, last_question_id, answers_json
     FROM ${mdRef('completed_submissions')}
     ORDER BY completed_at DESC`,
  );
  const submissions = submissionReader.getRowObjectsJS() as unknown as SubmissionRow[];

  await connection.run('BEGIN TRANSACTION');
  try {
    await connection.run(`DROP TABLE IF EXISTS ${mdRef('completed_surveys_dataframe_wide')}`);

    const wideColumnDefs = [
      'submission_id VARCHAR',
      'created_at TIMESTAMP',
      'updated_at TIMESTAMP',
      'completed_at TIMESTAMP',
      'survey_version VARCHAR',
      'current_section_index INTEGER',
      'last_question_id VARCHAR',
      'answers_json JSON',
      ...dynamicColumns.map((column) => `${quoteIdentifier(column.columnName)} JSON`),
    ];
    await connection.run(
      `CREATE TABLE ${mdRef('completed_surveys_dataframe_wide')} (${wideColumnDefs.join(', ')})`,
    );

    const insertColumns = [
      'submission_id',
      'created_at',
      'updated_at',
      'completed_at',
      'survey_version',
      'current_section_index',
      'last_question_id',
      'answers_json',
      ...dynamicColumns.map((column) => column.columnName),
    ];
    const insertSql = `INSERT INTO ${mdRef('completed_surveys_dataframe_wide')} (
      ${insertColumns.map((columnName) => quoteIdentifier(columnName)).join(', ')}
    ) VALUES (${insertColumns.map(() => '?').join(', ')})`;

    for (const submission of submissions) {
      const answersJson =
        typeof submission.answers_json === 'string'
          ? submission.answers_json
          : JSON.stringify(submission.answers_json ?? {});

      let answers: Record<string, unknown> = {};
      try {
        const parsedAnswers = JSON.parse(answersJson) as unknown;
        if (parsedAnswers && typeof parsedAnswers === 'object' && !Array.isArray(parsedAnswers)) {
          answers = parsedAnswers as Record<string, unknown>;
        }
      } catch {
        answers = {};
      }

      const rowValues: unknown[] = [
        submission.submission_id,
        submission.created_at ?? null,
        submission.updated_at ?? null,
        submission.completed_at ?? null,
        submission.survey_version ?? null,
        submission.current_section_index ?? null,
        submission.last_question_id ?? null,
        answersJson,
      ];
      for (const dynamicColumn of dynamicColumns) {
        rowValues.push(
          Object.prototype.hasOwnProperty.call(answers, dynamicColumn.questionId)
            ? JSON.stringify(answers[dynamicColumn.questionId])
            : null,
        );
      }

      await connection.run(insertSql, rowValues);
    }

    await connection.run(
      `CREATE OR REPLACE VIEW ${mdRef('self_updating_completed_surveys_df')} AS
       SELECT * FROM ${mdRef('completed_surveys_dataframe_wide')}`,
    );

    await connection.run('COMMIT');
  } catch (error) {
    await connection.run('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

// ── Survey definition (best effort) ──────────────────────────────────────────

interface SurveyDefinitionQuestion {
  id: string | number;
  text: string;
  type: string;
  description?: string;
  data_location?: string;
  options?: unknown[];
}

interface SurveyDefinition {
  sections: Array<{
    title: string;
    questions: SurveyDefinitionQuestion[];
  }>;
}

function loadSurveyDefinitionFromDisk(): SurveyDefinition {
  const candidates = [
    process.env.SURVEY_DEFINITION_PATH,
    path.join(__dirname, '../src/data/survey_data.json'),
    path.join(__dirname, '../../src/data/survey_data.json'),
  ].filter((candidate): candidate is string => Boolean(candidate));
  const definitionPath = candidates.find((candidate) => existsSync(candidate));

  if (!definitionPath) {
    throw new Error('survey definition JSON was not found');
  }

  const survey = JSON.parse(readFileSync(definitionPath, 'utf8')) as SurveyDefinition;
  if (!Array.isArray(survey.sections)) {
    throw new Error('survey definition must contain a sections array');
  }
  return survey;
}

async function syncSurveyQuestions(
  connection: TransformerConnection,
  definition: SurveyDefinition,
): Promise<number> {
  const surveyVersion = process.env.SURVEY_DEFINITION_VERSION ?? 'default';
  const questions = definition.sections.flatMap((section, sectionIndex) =>
    section.questions.map((question, questionIndex) => ({
      sectionIndex,
      questionIndex,
      sectionTitle: section.title,
      question,
    })),
  );

  await connection.run('BEGIN TRANSACTION');
  try {
    await connection.run(
      `DELETE FROM ${mdRef('survey_questions')} WHERE survey_version = ?`,
      [surveyVersion],
    );

    for (const { sectionIndex, questionIndex, sectionTitle, question } of questions) {
      await connection.run(
        `INSERT INTO ${mdRef('survey_questions')} (
          survey_version, section_index, question_index, section_title, question_id,
          question_text, question_type, description, data_location, options_json, question_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), CAST(? AS JSON))`,
        [
          surveyVersion,
          sectionIndex,
          questionIndex,
          sectionTitle,
          String(question.id),
          question.text,
          question.type,
          question.description ?? null,
          question.data_location ?? null,
          JSON.stringify(question.options ?? null),
          JSON.stringify(question),
        ],
      );
    }

    await connection.run('COMMIT');
  } catch (error) {
    await connection.run('ROLLBACK').catch(() => undefined);
    throw error;
  }

  return questions.length;
}

// ── Main entry ───────────────────────────────────────────────────────────────

export async function transformResponses(
  options: TransformResponsesOptions = {},
): Promise<TransformSummary> {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((message: string) => console.log(message));
  const dryRun = options.dryRun ?? false;
  const moveToProcessed = options.moveToProcessed ?? !dryRun;
  const responsesDir = options.responsesDir ?? getResponsesDir();
  const processedDir = options.processedDir ?? path.join(responsesDir, 'processed');

  const startedAtDate = now();
  const startedAt = startedAtDate.toISOString();
  const runId = `transform_${startedAtDate.getTime()}`;

  const summary: TransformSummary = {
    runId,
    startedAt,
    completedAt: startedAt,
    dryRun,
    responsesDir,
    processedDir,
    filesFound: 0,
    filesValid: 0,
    filesUploaded: 0,
    filesMoved: 0,
    answersLoaded: 0,
    surveyQuestionsLoaded: 0,
    failures: [],
  };

  if (!dryRun && !options.connection) {
    throw new Error('[transform] a MotherDuck connection is required unless dryRun is set');
  }
  const connection = options.connection;

  await mkdir(responsesDir, { recursive: true });
  const pendingFiles = await listPendingResponseFiles(responsesDir);
  summary.filesFound = pendingFiles.length;
  log(`[transform] ${runId}: ${pendingFiles.length} pending file(s) in ${responsesDir}${dryRun ? ' (dry-run)' : ''}`);

  if (!dryRun && connection) {
    await ensureTransformSchema(connection);
  }

  for (const fileName of pendingFiles) {
    const filePath = path.join(responsesDir, fileName);

    let normalized: NormalizedResponse;
    try {
      const rawText = await readFile(filePath, 'utf8');
      normalized = parseCompletedResponseFile(rawText, fileName);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      summary.failures.push({ fileName, error: message });
      log(`[transform] SKIP ${fileName}: ${message} (left pending)`);
      continue;
    }
    summary.filesValid += 1;

    if (dryRun) {
      log(`[transform] OK ${fileName}: submission ${normalized.submission_id}, ${Object.keys(normalized.answers).length} answer(s)`);
      continue;
    }

    try {
      const loadedAnswers = await loadSubmission(connection!, normalized, now().toISOString());
      summary.filesUploaded += 1;
      summary.answersLoaded += loadedAnswers;
      log(`[transform] UPLOADED ${fileName}: ${loadedAnswers} answer(s)`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      summary.failures.push({ fileName, error: message });
      log(`[transform] FAIL ${fileName}: ${message} (left pending)`);
      continue;
    }

    if (moveToProcessed) {
      try {
        await mkdir(processedDir, { recursive: true });
        await rename(filePath, path.join(processedDir, fileName));
        summary.filesMoved += 1;
        log(`[transform] MOVED ${fileName} -> ${processedDir}/`);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'unknown error';
        summary.failures.push({
          fileName,
          error: `uploaded to MotherDuck but failed to move to processed/: ${message} (safe to re-run; upload is idempotent)`,
        });
        log(`[transform] WARN ${fileName}: uploaded but move to processed/ failed: ${message}`);
      }
    }
  }

  if (!dryRun && connection) {
    await rebuildWideDataframe(connection);
    await ensureKpiViews(connection);
    log('[transform] rebuilt completed_surveys_dataframe_wide + KPI views');

    if (options.syncSurveyQuestions !== false) {
      try {
        const definition = (options.surveyDefinition as SurveyDefinition | undefined)
          ?? loadSurveyDefinitionFromDisk();
        summary.surveyQuestionsLoaded = await syncSurveyQuestions(connection, definition);
        log(`[transform] loaded ${summary.surveyQuestionsLoaded} survey question(s)`);
      } catch (error) {
        log(`[transform] WARN survey question sync skipped: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    }

    const completedAt = now().toISOString();
    summary.completedAt = completedAt;
    const status = summary.failures.length === 0 ? 'success' : summary.filesUploaded > 0 ? 'partial' : 'failed';
    const message =
      `${summary.filesUploaded}/${summary.filesValid} valid file(s) uploaded, ` +
      `${summary.filesMoved} moved to processed/, ${summary.failures.length} failure(s)`;
    try {
      await connection.run(
        `INSERT INTO ${mdRef('elt_runs')} (
          run_id, started_at, completed_at, extracted_submissions,
          loaded_submissions, loaded_answers, status, message
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          runId,
          startedAt,
          completedAt,
          summary.filesValid,
          summary.filesUploaded,
          summary.answersLoaded,
          status,
          message,
        ],
      );
    } catch (error) {
      log(`[transform] WARN could not record elt_run: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  } else {
    summary.completedAt = now().toISOString();
  }

  log(
    `[transform] ${runId} done: found=${summary.filesFound} valid=${summary.filesValid} ` +
      `uploaded=${summary.filesUploaded} moved=${summary.filesMoved} ` +
      `answers=${summary.answersLoaded} failures=${summary.failures.length}` +
      (dryRun ? ' (dry-run, nothing written)' : ''),
  );

  return summary;
}
