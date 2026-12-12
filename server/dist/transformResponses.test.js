// @vitest-environment node
import { existsSync } from 'fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildResponseFile, writeCompletedResponseFile, } from './responseFile';
import { transformResponses, } from './transformResponses';
import { main } from './transformResponsesCLI';
function makeSubmission(overrides = {}) {
    return {
        submission_id: 'sub_one',
        created_at: '2026-12-12T10:00:00.000Z',
        completed: true,
        lifecycle_state: 'active',
        completed_at: '2026-12-12T10:30:00.000Z',
        archived_at: null,
        survey_version: 'default',
        current_section_index: 1,
        last_question_id: '1',
        updated_at: '2026-12-12T10:30:00.000Z',
        answers: { '1': 'Texas', '0.1': 'note', '11': 12345 },
        ...overrides,
    };
}
class FakeConnection {
    constructor() {
        this.calls = [];
        this.submissions = new Map();
        this.longAnswers = [];
        this.failSubmissionId = null;
    }
    async run(sql, params = []) {
        this.calls.push({ sql, params });
        if (sql.includes('INSERT INTO "md"."main"."completed_submissions"')) {
            const submissionId = String(params[0]);
            if (this.failSubmissionId === submissionId) {
                throw new Error(`simulated insert failure for ${submissionId}`);
            }
            this.submissions.set(submissionId, [...params]);
        }
        else if (sql.includes('INSERT INTO "md"."main"."completed_answers_long"')) {
            this.longAnswers.push({
                submission_id: String(params[0]),
                question_id: String(params[1]),
                answer_json: String(params[2]),
            });
        }
        else if (sql.includes('DELETE FROM "md"."main"."completed_answers_long"')) {
            this.longAnswers = this.longAnswers.filter((row) => row.submission_id !== params[0]);
        }
        else if (sql.includes('DELETE FROM "md"."main"."completed_submissions"')) {
            this.submissions.delete(String(params[0]));
        }
    }
    async runAndReadAll(sql, params = []) {
        this.calls.push({ sql, params });
        if (sql.includes('SELECT DISTINCT question_id')) {
            const ids = [...new Set(this.longAnswers.map((row) => row.question_id))];
            return { getRowObjectsJS: () => ids.map((question_id) => ({ question_id })) };
        }
        if (sql.includes('FROM "md"."main"."completed_submissions"')) {
            const rows = [...this.submissions.values()].map((p) => ({
                submission_id: p[0],
                created_at: p[1],
                updated_at: p[2],
                completed_at: p[3],
                survey_version: p[4],
                current_section_index: p[5],
                last_question_id: p[6],
                answers_json: p[7],
            }));
            return { getRowObjectsJS: () => rows };
        }
        return { getRowObjectsJS: () => [] };
    }
    callsMatching(fragment) {
        return this.calls.filter((call) => call.sql.includes(fragment));
    }
}
const silent = () => undefined;
describe('transformResponses', () => {
    let tempDir;
    let responsesDir;
    beforeEach(async () => {
        tempDir = await mkdtemp(path.join(os.tmpdir(), 'survey-transform-'));
        responsesDir = path.join(tempDir, 'responses');
    });
    afterEach(async () => {
        await rm(tempDir, { recursive: true, force: true });
    });
    it('uploads accumulated files to MotherDuck and moves them to processed/', async () => {
        await writeCompletedResponseFile(makeSubmission(), { responsesDir });
        await writeCompletedResponseFile(makeSubmission({ submission_id: 'sub_two', answers: { '2': 'second' } }), { responsesDir });
        const connection = new FakeConnection();
        const summary = await transformResponses({
            connection,
            responsesDir,
            syncSurveyQuestions: false,
            log: silent,
        });
        expect(summary.filesFound).toBe(2);
        expect(summary.filesValid).toBe(2);
        expect(summary.filesUploaded).toBe(2);
        expect(summary.filesMoved).toBe(2);
        expect(summary.answersLoaded).toBe(4);
        expect(summary.failures).toEqual([]);
        // Pending folder drained; both files now archived under processed/.
        expect(await readdir(responsesDir)).toEqual(['processed']);
        expect((await readdir(path.join(responsesDir, 'processed'))).sort()).toEqual([
            'sub_one.json',
            'sub_two.json',
        ]);
        // Submission row carries the full answers map as JSON.
        const submissionInsert = connection
            .callsMatching('INSERT INTO "md"."main"."completed_submissions"')
            .find((call) => call.params[0] === 'sub_one');
        expect(submissionInsert).toBeDefined();
        expect(JSON.parse(String(submissionInsert?.params[7]))).toEqual({
            '0.1': 'note',
            '1': 'Texas',
            '11': 12345,
        });
        // Long rows use string question ids (0.1 stays "0.1", 1 becomes "1").
        expect(connection.longAnswers).toContainEqual(expect.objectContaining({ submission_id: 'sub_one', question_id: '0.1' }));
        expect(connection.longAnswers).toContainEqual(expect.objectContaining({ submission_id: 'sub_one', question_id: '11' }));
        // Idempotent reload: DELETE for the submission precedes its INSERT.
        const deleteIndex = connection.calls.findIndex((call) => call.sql.includes('DELETE FROM "md"."main"."completed_answers_long"') &&
            call.params[0] === 'sub_one');
        const insertIndex = connection.calls.findIndex((call) => call.sql === submissionInsert?.sql && call.params[0] === 'sub_one');
        expect(deleteIndex).toBeGreaterThanOrEqual(0);
        expect(insertIndex).toBeGreaterThan(deleteIndex);
        // Wide dataframe rebuilt with a q_0_1 column; KPI views + elt_run recorded.
        const wideCreate = connection.callsMatching('CREATE TABLE "md"."main"."completed_surveys_dataframe_wide"');
        expect(wideCreate[0]?.sql).toContain('"q_0_1"');
        expect(connection.callsMatching('CREATE OR REPLACE VIEW "md"."main"."kpi_overview"')).toHaveLength(1);
        const eltInsert = connection.callsMatching('INSERT INTO "md"."main"."elt_runs"');
        expect(eltInsert).toHaveLength(1);
        expect(eltInsert[0]?.params[6]).toBe('success');
        expect(eltInsert[0]?.params[4]).toBe(2);
    });
    it('dry-run validates files without touching the database or moving anything', async () => {
        await writeCompletedResponseFile(makeSubmission(), { responsesDir });
        const connection = new FakeConnection();
        const summary = await transformResponses({
            connection,
            responsesDir,
            dryRun: true,
            log: silent,
        });
        expect(summary.filesFound).toBe(1);
        expect(summary.filesValid).toBe(1);
        expect(summary.filesUploaded).toBe(0);
        expect(summary.filesMoved).toBe(0);
        expect(connection.calls).toEqual([]);
        expect(existsSync(path.join(responsesDir, 'sub_one.json'))).toBe(true);
        expect(existsSync(path.join(responsesDir, 'processed'))).toBe(false);
    });
    it('leaves invalid files pending without blocking valid ones', async () => {
        await mkdir(responsesDir, { recursive: true });
        await writeFile(path.join(responsesDir, 'broken.json'), '{not json', 'utf8');
        const mismatched = buildResponseFile(makeSubmission({ submission_id: 'other_id' }));
        await writeFile(path.join(responsesDir, 'mismatch.json'), JSON.stringify(mismatched), 'utf8');
        await writeCompletedResponseFile(makeSubmission(), { responsesDir });
        const connection = new FakeConnection();
        const summary = await transformResponses({
            connection,
            responsesDir,
            syncSurveyQuestions: false,
            log: silent,
        });
        expect(summary.filesFound).toBe(3);
        expect(summary.filesValid).toBe(1);
        expect(summary.filesUploaded).toBe(1);
        expect(summary.failures.map((f) => f.fileName)).toEqual(['broken.json', 'mismatch.json']);
        expect(summary.failures[1]?.error).toContain('does not match file name');
        expect(existsSync(path.join(responsesDir, 'broken.json'))).toBe(true);
        expect(existsSync(path.join(responsesDir, 'mismatch.json'))).toBe(true);
        expect(existsSync(path.join(responsesDir, 'processed', 'sub_one.json'))).toBe(true);
        const eltInsert = connection.callsMatching('INSERT INTO "md"."main"."elt_runs"');
        expect(eltInsert[0]?.params[6]).toBe('partial');
    });
    it('rolls back and leaves the file pending when its upload fails', async () => {
        await writeCompletedResponseFile(makeSubmission({ submission_id: 'bad_sub' }), { responsesDir });
        await writeCompletedResponseFile(makeSubmission(), { responsesDir });
        const connection = new FakeConnection();
        connection.failSubmissionId = 'bad_sub';
        const summary = await transformResponses({
            connection,
            responsesDir,
            syncSurveyQuestions: false,
            log: silent,
        });
        expect(summary.filesUploaded).toBe(1);
        expect(summary.failures).toHaveLength(1);
        expect(summary.failures[0]?.fileName).toBe('bad_sub.json');
        expect(connection.callsMatching('ROLLBACK')).toHaveLength(1);
        expect(existsSync(path.join(responsesDir, 'bad_sub.json'))).toBe(true);
        expect(existsSync(path.join(responsesDir, 'processed', 'sub_one.json'))).toBe(true);
    });
    it('is a no-op success when no files are pending', async () => {
        const connection = new FakeConnection();
        const summary = await transformResponses({
            connection,
            responsesDir,
            syncSurveyQuestions: false,
            log: silent,
        });
        expect(summary.filesFound).toBe(0);
        expect(summary.filesUploaded).toBe(0);
        expect(summary.failures).toEqual([]);
        // Schema + empty wide table still ensured so cron no-op runs are safe.
        expect(connection.callsMatching('CREATE TABLE IF NOT EXISTS "md"."main"."completed_submissions"')).toHaveLength(1);
        const eltInsert = connection.callsMatching('INSERT INTO "md"."main"."elt_runs"');
        expect(eltInsert[0]?.params[6]).toBe('success');
        expect(eltInsert[0]?.params[4]).toBe(0);
    });
    it('finds nothing pending on a second run after files were processed', async () => {
        await writeCompletedResponseFile(makeSubmission(), { responsesDir });
        const first = new FakeConnection();
        await transformResponses({
            connection: first,
            responsesDir,
            syncSurveyQuestions: false,
            log: silent,
        });
        const second = new FakeConnection();
        const summary = await transformResponses({
            connection: second,
            responsesDir,
            syncSurveyQuestions: false,
            log: silent,
        });
        expect(summary.filesFound).toBe(0);
        expect(second.callsMatching('INSERT INTO "md"."main"."completed_submissions"')).toEqual([]);
    });
    it('loads an injected survey definition into survey_questions', async () => {
        await writeCompletedResponseFile(makeSubmission(), { responsesDir });
        const connection = new FakeConnection();
        const summary = await transformResponses({
            connection,
            responsesDir,
            surveyDefinition: {
                sections: [
                    {
                        title: 'Location Information',
                        questions: [
                            { id: 1, text: 'State?', type: 'select' },
                            { id: 0.1, text: 'Info', type: 'info' },
                        ],
                    },
                ],
            },
            log: silent,
        });
        expect(summary.surveyQuestionsLoaded).toBe(2);
        const inserts = connection.callsMatching('INSERT INTO "md"."main"."survey_questions"');
        expect(inserts).toHaveLength(2);
        expect(inserts[0]?.params[0]).toBe('default');
        expect(inserts[0]?.params[3]).toBe('Location Information');
        expect(inserts[0]?.params[4]).toBe('1');
        expect(inserts[1]?.params[4]).toBe('0.1');
    });
    it('requires a connection unless dryRun is set', async () => {
        await expect(transformResponses({ responsesDir, log: silent })).rejects.toThrow('connection is required');
    });
});
describe('transformResponsesCLI main', () => {
    let tempDir;
    let responsesDir;
    let logSpy;
    let errorSpy;
    beforeEach(async () => {
        tempDir = await mkdtemp(path.join(os.tmpdir(), 'survey-transform-cli-'));
        responsesDir = path.join(tempDir, 'responses');
        logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });
    afterEach(async () => {
        logSpy.mockRestore();
        errorSpy.mockRestore();
        await rm(tempDir, { recursive: true, force: true });
    });
    it('returns usage help with exit code 0', async () => {
        await expect(main(['--help'], {})).resolves.toBe(0);
    });
    it('returns 1 without MotherDuck env and leaves files pending', async () => {
        await writeCompletedResponseFile(makeSubmission(), { responsesDir });
        const exitCode = await main(['--dir', responsesDir], {});
        expect(exitCode).toBe(1);
        const raw = await readFile(path.join(responsesDir, 'sub_one.json'), 'utf8');
        expect(JSON.parse(raw).submission_id).toBe('sub_one');
    });
    it('dry-run via CLI exits 0 for valid files and moves nothing', async () => {
        await writeCompletedResponseFile(makeSubmission(), { responsesDir });
        const exitCode = await main(['--dry-run', '--dir', responsesDir], {});
        expect(exitCode).toBe(0);
        expect(existsSync(path.join(responsesDir, 'processed'))).toBe(false);
    });
});
