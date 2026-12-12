import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { initDb as initDuckDb } from './duckdb.js';
import { initDb as initSqliteDb } from './db.js';
import { saveResponse, createSubmission, markSubmissionComplete, saveSubmissionProgress, getSubmission, getAllSubmissions, issueResumeToken, consumeResumeToken, runDataRetentionSweep, } from './database.js';
import { validateAnswer } from './answerValidator.js';
import { ensureResponsesDir, writeCompletedResponseFile, } from './responseFile.js';
import { initAnalyticsStore, syncCompletedSurveyDataframe, getCompletedSurveyDataframe, getAnalyticsHealth, getAnalyticsKpiSnapshot, } from './analytics.js';
const DEFAULT_ALLOWED_ORIGINS = [
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:4173',
    'http://127.0.0.1:4173',
    'http://localhost:3001',
    'http://127.0.0.1:3001',
];
function parsePositiveInt(value, fallback) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0)
        return fallback;
    return Math.floor(parsed);
}
function normalizeOrigin(origin) {
    return origin.replace(/\/$/, '').toLowerCase();
}
function getAllowedOrigins() {
    const configured = process.env.CORS_ALLOWED_ORIGINS
        ?.split(',')
        .map((item) => item.trim())
        .filter(Boolean)
        .map(normalizeOrigin);
    if (configured && configured.length > 0) {
        return new Set(configured);
    }
    return new Set(DEFAULT_ALLOWED_ORIGINS.map(normalizeOrigin));
}
const defaultDeps = {
    createSubmission,
    saveResponse,
    validateAnswer,
    saveSubmissionProgress,
    markSubmissionComplete,
    writeCompletedResponseFile,
    syncCompletedSurveyDataframe,
    getSubmission,
    getAllSubmissions,
    issueResumeToken,
    consumeResumeToken,
    getAnalyticsHealth,
    getCompletedSurveyDataframe,
    getAnalyticsKpiSnapshot,
};
const PORT = process.env.PORT || 3001;
// Optional API base path to support subfolder hosting (e.g., '/survey')
const API_BASE = process.env.API_BASE || '';
const API_BODY_LIMIT = process.env.API_BODY_LIMIT || '64kb';
const API_RATE_LIMIT_WINDOW_MS = parsePositiveInt(process.env.API_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000);
const API_RATE_LIMIT_MAX = parsePositiveInt(process.env.API_RATE_LIMIT_MAX, 300);
const INCOMPLETE_PURGE_DAYS = parsePositiveInt(process.env.INCOMPLETE_PURGE_DAYS, 7);
const COMPLETED_ARCHIVE_DAYS = parsePositiveInt(process.env.COMPLETED_ARCHIVE_DAYS, 365);
const RETENTION_SWEEP_INTERVAL_MS = parsePositiveInt(process.env.RETENTION_SWEEP_INTERVAL_MS, 6 * 60 * 60 * 1000);
const ALLOWED_ORIGINS = getAllowedOrigins();
const corsOptions = {
    origin: (origin, callback) => {
        // Allow same-origin or non-browser requests (no Origin header).
        if (!origin) {
            callback(null, true);
            return;
        }
        if (ALLOWED_ORIGINS.has(normalizeOrigin(origin))) {
            callback(null, true);
            return;
        }
        callback(new Error('Origin is not allowed by CORS'));
    },
    methods: ['GET', 'POST', 'PUT', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
};
const apiRateLimiter = rateLimit({
    windowMs: API_RATE_LIMIT_WINDOW_MS,
    max: API_RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.method === 'OPTIONS',
    message: {
        error: 'Too many requests from this client. Please try again later.',
    },
});
export function createApp(deps = defaultDeps) {
    const app = express();
    app.disable('x-powered-by');
    app.use(helmet());
    app.use(cors(corsOptions));
    app.use(express.json({ limit: API_BODY_LIMIT }));
    app.use(express.urlencoded({ extended: false, limit: API_BODY_LIMIT }));
    app.use(`${API_BASE}/api`, apiRateLimiter);
    // Create a new submission
    // Accepts optional `surveyVersion` to tag which survey data file this belongs to.
    app.post(`${API_BASE}/api/submissions`, async (req, res) => {
        try {
            const { submissionId, surveyVersion } = req.body;
            if (typeof submissionId !== 'string' || !/^[\w-]{1,128}$/.test(submissionId)) {
                res.status(400).json({ error: 'Invalid submissionId' });
                return;
            }
            if (surveyVersion !== undefined && typeof surveyVersion !== 'string') {
                res.status(400).json({ error: 'surveyVersion must be a string' });
                return;
            }
            // Awaited: a 200 must mean the row exists, so the client's next
            // /api/answers call cannot race ahead of this insert.
            await deps.createSubmission(submissionId, surveyVersion ?? 'default');
            res.json({ success: true, submissionId });
        }
        catch (error) {
            console.error('Error creating submission:', error);
            res.status(500).json({ error: 'Failed to create submission' });
        }
    });
    // Save individual answer
    app.post(`${API_BASE}/api/answers`, async (req, res) => {
        try {
            const { submissionId, questionId, answer } = req.body;
            if (typeof submissionId !== 'string' || !/^[\w-]{1,128}$/.test(submissionId)) {
                res.status(400).json({ error: 'Invalid submissionId' });
                return;
            }
            if (questionId === undefined || questionId === null) {
                res.status(400).json({ error: 'questionId is required' });
                return;
            }
            const validation = deps.validateAnswer(questionId, answer);
            if (!validation.valid) {
                res.status(400).json({ error: validation.reason });
                return;
            }
            // Awaited: saveResponse also stamps last_question_id/updated_at on the
            // parent row. Responding before it settles lets concurrent writes land
            // out of order (stale last_question_id) and lets a completion request
            // read a submission whose final answers are not yet persisted.
            await deps.saveResponse(submissionId, String(questionId), validation.sanitized);
            res.json({ success: true });
        }
        catch (error) {
            console.error('Error saving answer:', error);
            res.status(500).json({ error: 'Failed to save answer' });
        }
    });
    // Save section-level progress (server-side; supplements localStorage)
    app.put(`${API_BASE}/api/submissions/:submissionId/progress`, async (req, res) => {
        try {
            const { submissionId } = req.params;
            const { currentSectionIndex, lastQuestionId } = req.body;
            if (typeof currentSectionIndex !== 'number') {
                res.status(400).json({ error: 'currentSectionIndex must be a number' });
                return;
            }
            await deps.saveSubmissionProgress(submissionId, currentSectionIndex, lastQuestionId);
            res.json({ success: true });
        }
        catch (error) {
            console.error('Error saving progress:', error);
            res.status(500).json({ error: 'Failed to save progress' });
        }
    });
    // Submit (complete) survey.
    // Completion now writes one JSON file per submission into
    // static/responses/ (RESPONSES_DIR) instead of syncing straight to
    // MotherDuck; a separate transformer uploads those files later. The local
    // DB still holds in-progress answers for resume. Re-completing overwrites
    // the same file, so client retries are idempotent.
    app.post(`${API_BASE}/api/submissions/:submissionId/complete`, async (req, res) => {
        try {
            const { submissionId } = req.params;
            await deps.markSubmissionComplete(submissionId);
            const submission = await deps.getSubmission(submissionId);
            if (!submission) {
                res.status(404).json({ error: 'Submission not found' });
                return;
            }
            const written = await deps.writeCompletedResponseFile(submission);
            res.json({ success: true, responseFile: written.fileName, responseCount: written.responseCount });
        }
        catch (error) {
            console.error('Error completing submission:', error);
            res.status(500).json({ error: 'Failed to complete submission' });
        }
    });
    // Get a specific submission
    app.get(`${API_BASE}/api/submissions/:submissionId`, async (req, res) => {
        try {
            const { submissionId } = req.params;
            const submission = await deps.getSubmission(submissionId);
            if (!submission) {
                res.status(404).json({ error: 'Submission not found' });
                return;
            }
            res.json(submission);
        }
        catch (error) {
            console.error('Error fetching submission:', error);
            res.status(500).json({ error: 'Failed to fetch submission' });
        }
    });
    // Get all submissions (for analysis)
    app.get(`${API_BASE}/api/submissions`, async (req, res) => {
        try {
            const submissions = await deps.getAllSubmissions();
            res.json(submissions);
        }
        catch (error) {
            console.error('Error fetching submissions:', error);
            res.status(500).json({ error: 'Failed to fetch submissions' });
        }
    });
    // Export data for analysis (CSV format)
    app.get(`${API_BASE}/api/export/csv`, async (req, res) => {
        try {
            const submissions = await deps.getAllSubmissions();
            // Simple CSV export - can be enhanced
            res.setHeader('Content-Type', 'text/csv');
            res.setHeader('Content-Disposition', 'attachment; filename=survey_responses.csv');
            let csv = 'Submission ID,Created At,Completed\n';
            submissions.forEach(sub => {
                csv += `${sub.submission_id},${sub.created_at},${sub.completed}\n`;
            });
            res.send(csv);
        }
        catch (error) {
            console.error('Error exporting data:', error);
            res.status(500).json({ error: 'Failed to export data' });
        }
    });
    // ── Token endpoints ────────────────────────────────────────────────────────────────
    /**
     * Issue a resume token that carries a user from their current submission to a
     * specific version and section of the survey.
     *
     * Body: { sourceSubmissionId, targetSurveyVersion, targetSectionIndex }
     */
    app.post(`${API_BASE}/api/tokens/issue`, async (req, res) => {
        try {
            const { sourceSubmissionId, targetSurveyVersion, targetSectionIndex, resumeEmail } = req.body;
            if (!sourceSubmissionId || typeof sourceSubmissionId !== 'string') {
                res.status(400).json({ error: 'sourceSubmissionId is required' });
                return;
            }
            if (typeof resumeEmail === 'string' && resumeEmail.trim() !== '') {
                res.status(400).json({ error: 'Email collection is not supported' });
                return;
            }
            const result = await deps.issueResumeToken(sourceSubmissionId, targetSurveyVersion ?? 'default', typeof targetSectionIndex === 'number' ? targetSectionIndex : 0);
            res.json({
                success: true,
                ...result,
                ttlDays: 7,
            });
        }
        catch (error) {
            console.error('Error issuing token:', error);
            res.status(500).json({ error: 'Failed to issue token' });
        }
    });
    /**
     * Consume a resume token.
     * Returns the resume context on success; a generic error on any failure so
     * callers cannot distinguish between "bad token" and "already used".
     *
     * Body: { token }
     */
    app.post(`${API_BASE}/api/tokens/consume`, async (req, res) => {
        try {
            const { token } = req.body;
            if (!token || typeof token !== 'string') {
                res.status(400).json({ success: false, reason: 'invalid' });
                return;
            }
            const context = await deps.consumeResumeToken(token);
            if (!context) {
                // Return a generic 200 (not 401/403) to avoid leaking token state
                res.json({ success: false, reason: 'invalid' });
                return;
            }
            res.json({ success: true, context });
        }
        catch (error) {
            console.error('Error consuming token:', error);
            res.status(500).json({ success: false, reason: 'error' });
        }
    });
    // ── Analytics endpoints (DuckDB/MotherDuck) ───────────────────────────────────
    app.get(`${API_BASE}/api/analytics/health`, async (_req, res) => {
        try {
            const health = await deps.getAnalyticsHealth();
            res.json(health);
        }
        catch (error) {
            console.error('Error fetching analytics health:', error);
            res.status(500).json({ error: 'Failed to fetch analytics health' });
        }
    });
    app.get(`${API_BASE}/api/analytics/completed-surveys`, async (req, res) => {
        try {
            const rawLimit = Number(req.query.limit ?? 250);
            const limit = Number.isFinite(rawLimit) ? rawLimit : 250;
            const rows = await deps.getCompletedSurveyDataframe(limit);
            res.json(rows);
        }
        catch (error) {
            console.error('Error fetching analytics dataframe:', error);
            res.status(500).json({ error: 'Failed to fetch analytics dataframe' });
        }
    });
    app.get(`${API_BASE}/api/analytics/kpis`, async (_req, res) => {
        try {
            const snapshot = await deps.getAnalyticsKpiSnapshot();
            res.json(snapshot);
        }
        catch (error) {
            console.error('Error fetching analytics KPIs:', error);
            res.status(500).json({ error: 'Failed to fetch analytics KPIs' });
        }
    });
    app.post(`${API_BASE}/api/analytics/refresh`, async (_req, res) => {
        try {
            const summary = await deps.syncCompletedSurveyDataframe();
            res.json({ success: true, summary });
        }
        catch (error) {
            console.error('Error refreshing analytics dataframe:', error);
            res.status(500).json({ success: false, error: 'Failed to refresh analytics dataframe' });
        }
    });
    app.use((err, _req, res, next) => {
        if (err.message === 'Origin is not allowed by CORS') {
            res.status(403).json({ error: 'Origin not allowed' });
            return;
        }
        next(err);
    });
    return app;
}
// ── Startup ──────────────────────────────────────────────────────────────────────
export async function startServer() {
    const DB_ENGINE = process.env.DB_ENGINE ?? 'duckdb';
    if (DB_ENGINE === 'duckdb') {
        await initDuckDb();
    }
    else {
        await initSqliteDb();
    }
    await initAnalyticsStore();
    const responsesDir = await ensureResponsesDir();
    console.log(`[responses] Completed response files will be written to ${responsesDir}`);
    const startupRetention = await runDataRetentionSweep({
        incompletePurgeDays: INCOMPLETE_PURGE_DAYS,
        completedArchiveDays: COMPLETED_ARCHIVE_DAYS,
    });
    console.log('[retention] Startup sweep summary:', startupRetention);
    await syncCompletedSurveyDataframe();
    setInterval(async () => {
        try {
            const summary = await runDataRetentionSweep({
                incompletePurgeDays: INCOMPLETE_PURGE_DAYS,
                completedArchiveDays: COMPLETED_ARCHIVE_DAYS,
            });
            if (summary.purgedSubmissions > 0 || summary.archivedSubmissions > 0) {
                await syncCompletedSurveyDataframe();
            }
            console.log('[retention] Scheduled sweep summary:', summary);
        }
        catch (error) {
            console.error('[retention] Scheduled sweep failed:', error);
        }
    }, RETENTION_SWEEP_INTERVAL_MS);
    const app = createApp();
    app.listen(PORT, () => {
        console.log(`Survey API server running on http://localhost:${PORT}`);
    });
}
const isTestEnv = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
if (!isTestEnv) {
    await startServer();
}
