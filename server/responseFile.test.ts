// @vitest-environment node

import { mkdtemp, readFile, readdir, rm } from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildResponseFile,
  writeCompletedResponseFile,
} from './responseFile';
import type { SubmissionWithAnswers } from './types';

function makeSubmission(overrides: Partial<SubmissionWithAnswers> = {}): SubmissionWithAnswers {
  return {
    submission_id: 'survey_123_abc',
    created_at: '2026-12-12T10:00:00.000Z',
    completed: true,
    lifecycle_state: 'active',
    completed_at: '2026-12-12T10:30:00.000Z',
    archived_at: null,
    survey_version: 'default',
    current_section_index: 3,
    last_question_id: '5',
    updated_at: '2026-12-12T10:30:00.000Z',
    answers: {
      '10': 'ten',
      '0.1': 'point-one',
      '2': { option: 'Other', otherText: 'x' },
      '1': 42,
    },
    ...overrides,
  };
}

describe('buildResponseFile', () => {
  it('sorts responses by numeric question number with question_position ranks', () => {
    const payload = buildResponseFile(makeSubmission(), new Date('2026-12-12T11:00:00.000Z'));

    expect(payload.schema_version).toBe(1);
    expect(payload.submission_id).toBe('survey_123_abc');
    expect(payload.completed_at).toBe('2026-12-12T10:30:00.000Z');
    expect(payload.written_at).toBe('2026-12-12T11:00:00.000Z');
    expect(payload.responses).toEqual([
      { question_number: 0.1, question_position: 1, response: 'point-one' },
      { question_number: 1, question_position: 2, response: 42 },
      { question_number: 2, question_position: 3, response: { option: 'Other', otherText: 'x' } },
      { question_number: 10, question_position: 4, response: 'ten' },
    ]);
  });

  it('keeps non-numeric question ids as strings and sorts them after numeric ones by label', () => {
    const payload = buildResponseFile(
      makeSubmission({ answers: { 'abc': 1, '2': 'two', '10': 'ten' } }),
    );

    expect(payload.responses.map((r) => r.question_number)).toEqual([2, 10, 'abc']);
  });

  it('falls back to updated_at / written_at when completed_at is missing', () => {
    const payload = buildResponseFile(
      makeSubmission({ completed_at: null, updated_at: '2026-12-12T09:00:00.000Z' }),
      new Date('2026-12-12T11:00:00.000Z'),
    );

    expect(payload.completed_at).toBe('2026-12-12T09:00:00.000Z');
  });
});

describe('writeCompletedResponseFile', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'survey-responses-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('creates the directory and writes <submission_id>.json with parsed responses', async () => {
    const responsesDir = path.join(tempDir, 'nested', 'responses');

    const result = await writeCompletedResponseFile(makeSubmission(), {
      responsesDir,
      writtenAt: new Date('2026-12-12T11:00:00.000Z'),
    });

    expect(result.fileName).toBe('survey_123_abc.json');
    expect(result.filePath).toBe(path.join(responsesDir, 'survey_123_abc.json'));
    expect(result.responseCount).toBe(4);

    const parsed = JSON.parse(await readFile(result.filePath, 'utf8')) as {
      submission_id: string;
      responses: Array<{ question_number: number | string; response: unknown }>;
    };
    expect(parsed.submission_id).toBe('survey_123_abc');
    expect(parsed.responses[0]).toEqual({ question_number: 0.1, question_position: 1, response: 'point-one' });
  });

  it('overwrites the same file on re-completion and leaves no temp files', async () => {
    const first = await writeCompletedResponseFile(makeSubmission(), { responsesDir: tempDir });
    const second = await writeCompletedResponseFile(
      makeSubmission({ answers: { '1': 'updated' } }),
      { responsesDir: tempDir },
    );

    expect(second.filePath).toBe(first.filePath);
    const parsed = JSON.parse(await readFile(first.filePath, 'utf8')) as {
      responses: Array<{ question_number: number | string; response: unknown }>;
    };
    expect(parsed.responses).toEqual([
      { question_number: 1, question_position: 1, response: 'updated' },
    ]);
    expect(await readdir(tempDir)).toEqual(['survey_123_abc.json']);
  });

  it('rejects submission ids that would escape the responses directory', async () => {
    await expect(
      writeCompletedResponseFile(makeSubmission({ submission_id: '../evil' }), { responsesDir: tempDir }),
    ).rejects.toThrow('Invalid submission_id');
    expect(await readdir(tempDir)).toEqual([]);
  });
});
