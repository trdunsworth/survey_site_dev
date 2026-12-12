/**
 * responseFile.ts — writes one JSON file per completed survey into
 * `static/responses/`.
 *
 * This is now the output of a completed submission. The server no longer
 * syncs completed surveys to MotherDuck directly on completion (see
 * analytics.ts); instead a separate transformer reads these files and
 * uploads them to MotherDuck.
 *
 * File format (schema_version 1), `<responsesDir>/<submission_id>.json`:
 * {
 *   "schema_version": 1,
 *   "submission_id": "...",
 *   "survey_version": "...",
 *   "created_at": "...",
 *   "completed_at": "...",
 *   "updated_at": "...",
 *   "current_section_index": 0,
 *   "last_question_id": "...",
 *   "written_at": "...",
 *   "responses": [
 *     { "question_number": 1, "question_position": 1, "response": <answer> },
 *     ...
 *   ]
 * }
 *
 * `question_number` is the survey's own question id (0, 0.1, 1, 2, ...),
 * exactly as stored in the `answers.question_id` column, so the future
 * transformer maps it 1:1 back to `question_id`. `responses` is sorted by
 * ascending question number; `question_position` is the 1-based rank of the
 * answered question in that order (i.e. its rank among answered questions).
 *
 * Environment variable:
 *   RESPONSES_DIR — output directory (default: <repo>/static/responses).
 *                   Set this to an absolute path in production if
 *                   `build:static` (which empties `static/`) runs on the
 *                   same host, so written files are not wiped by a rebuild.
 */

import { existsSync } from 'fs';
import { mkdir, rename, rm, writeFile } from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import type { SubmissionWithAnswers } from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const RESPONSE_FILE_SCHEMA_VERSION = 1;

const VALID_SUBMISSION_ID = /^[\w-]{1,128}$/;

export interface ResponseFileEntry {
  question_number: number | string;
  question_position: number;
  response: unknown;
}

export interface CompletedResponseFile {
  schema_version: typeof RESPONSE_FILE_SCHEMA_VERSION;
  submission_id: string;
  survey_version: string;
  created_at: string;
  completed_at: string;
  updated_at: string;
  current_section_index: number;
  last_question_id: string | null;
  written_at: string;
  responses: ResponseFileEntry[];
}

export interface WriteCompletedResponseFileOptions {
  responsesDir?: string;
  writtenAt?: Date;
}

export interface WriteCompletedResponseFileResult {
  filePath: string;
  fileName: string;
  responseCount: number;
}

/**
 * Resolve the directory completed-response files are written to.
 * `RESPONSES_DIR` wins; otherwise the repo's `static/responses`, found from
 * both the dev layout (`server/`) and the built layout (`server/dist/`).
 */
export function getResponsesDir(): string {
  const configured = process.env.RESPONSES_DIR;
  if (configured && configured.trim() !== '') {
    return path.resolve(configured);
  }

  const candidates = [
    path.join(__dirname, '..', 'static', 'responses'),
    path.join(__dirname, '..', '..', 'static', 'responses'),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  // Neither exists yet (fresh checkout): prefer the candidate under a tree
  // that looks like the repo root, otherwise fall back to the dev layout.
  for (const candidate of candidates) {
    const repoRoot = path.resolve(candidate, '..', '..');
    if (existsSync(path.join(repoRoot, 'src', 'data', 'survey_data.json'))) {
      return candidate;
    }
  }

  return candidates[0];
}

export async function ensureResponsesDir(responsesDir: string = getResponsesDir()): Promise<string> {
  await mkdir(responsesDir, { recursive: true });
  return responsesDir;
}

function parseQuestionNumber(questionId: string): number | string {
  if (questionId.trim() === '') return questionId;
  const parsed = Number(questionId);
  return Number.isFinite(parsed) ? parsed : questionId;
}

export function isValidSubmissionId(value: unknown): value is string {
  return typeof value === 'string' && VALID_SUBMISSION_ID.test(value);
}

export function compareQuestionIds(a: string, b: string): number {
  const aNumber = parseQuestionNumber(a);
  const bNumber = parseQuestionNumber(b);
  if (typeof aNumber === 'number' && typeof bNumber === 'number') {
    return aNumber - bNumber || a.localeCompare(b);
  }
  return a.localeCompare(b, undefined, { numeric: true });
}

/**
 * Build the JSON-serialisable payload for one completed submission.
 * Pure function — no filesystem access.
 */
export function buildResponseFile(
  submission: SubmissionWithAnswers,
  writtenAt: Date = new Date(),
): CompletedResponseFile {
  const writtenAtIso = writtenAt.toISOString();

  const responses: ResponseFileEntry[] = Object.entries(submission.answers ?? {})
    .sort(([a], [b]) => compareQuestionIds(a, b))
    .map(([questionId, response], index) => ({
      question_number: parseQuestionNumber(questionId),
      question_position: index + 1,
      response,
    }));

  return {
    schema_version: RESPONSE_FILE_SCHEMA_VERSION,
    submission_id: submission.submission_id,
    survey_version: submission.survey_version,
    created_at: submission.created_at,
    completed_at: submission.completed_at ?? submission.updated_at ?? writtenAtIso,
    updated_at: submission.updated_at,
    current_section_index: submission.current_section_index,
    last_question_id: submission.last_question_id ?? null,
    written_at: writtenAtIso,
    responses,
  };
}

/**
 * Write `<submission_id>.json` for a completed submission, atomically
 * (temp file in the same directory, then rename). Re-completing a submission
 * overwrites its previous file, so retries are idempotent.
 */
export async function writeCompletedResponseFile(
  submission: SubmissionWithAnswers,
  options: WriteCompletedResponseFileOptions = {},
): Promise<WriteCompletedResponseFileResult> {
  if (!isValidSubmissionId(submission.submission_id)) {
    throw new Error(`[responses] Invalid submission_id: ${JSON.stringify(submission.submission_id)}`);
  }

  const responsesDir = options.responsesDir ?? getResponsesDir();
  await ensureResponsesDir(responsesDir);

  const payload = buildResponseFile(submission, options.writtenAt ?? new Date());
  const fileName = `${submission.submission_id}.json`;
  const filePath = path.join(responsesDir, fileName);
  const tempPath = path.join(responsesDir, `.${fileName}.tmp-${process.pid}-${randomUUID()}`);

  try {
    await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }

  return { filePath, fileName, responseCount: payload.responses.length };
}
