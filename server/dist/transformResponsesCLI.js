/**
 * transformResponsesCLI.ts — command-line entry point for the batch
 * transformer (see transformResponses.ts).
 *
 * Manual run (dev):
 *   npm run upload:responses
 *   npm run upload:responses -- --dry-run
 *
 * Production / cron run (after `npm run build:server`):
 *   node server/dist/transformResponsesCLI.js
 *
 * Environment:
 *   RESPONSES_DIR    where response files accumulate (default:
 *                    <repo>/static/responses; uploaded files are moved to
 *                    <RESPONSES_DIR>/processed/)
 *   MOTHERDUCK_DB    MotherDuck database name (required unless --dry-run)
 *   MOTHERDUCK_TOKEN MotherDuck token (required unless --dry-run)
 *
 * Example crontab entry (every 15 minutes; adjust schedule/log path):
 *   *\/15 * * * * cd /var/www/nena-survey && MOTHERDUCK_DB=nena_survey MOTHERDUCK_TOKEN=... RESPONSES_DIR=/var/www/nena-survey/static/responses node server/dist/transformResponsesCLI.js >> /var/log/nena-survey-upload.log 2>&1
 *
 * Exit codes: 0 = all pending files uploaded (or none pending),
 *             1 = missing config, MotherDuck error, or ≥1 file failed,
 *             2 = bad command-line arguments.
 */
import path from 'path';
import { pathToFileURL } from 'url';
import { DuckDBInstance } from '@duckdb/node-api';
import { getResponsesDir } from './responseFile.js';
import { transformResponses, } from './transformResponses.js';
const USAGE = `Usage: upload:responses [--dry-run] [--no-move] [--dir <path>] [--processed-dir <path>]

Uploads accumulated response files from RESPONSES_DIR (default:
<repo>/static/responses) to MotherDuck, then moves each uploaded file
to <RESPONSES_DIR>/processed/.

Options:
  --dry-run             Validate pending files only; write nothing anywhere
  --no-move             Upload but leave files in place (re-runs are idempotent)
  --dir <path>          Responses directory (overrides RESPONSES_DIR)
  --processed-dir <path> Where uploaded files are moved (default: <dir>/processed)
  -h, --help            Show this help

Environment (required unless --dry-run):
  MOTHERDUCK_DB, MOTHERDUCK_TOKEN`;
function parseArgs(argv) {
    const options = { dryRun: false, moveToProcessed: true, help: false };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--dry-run') {
            options.dryRun = true;
        }
        else if (arg === '--no-move') {
            options.moveToProcessed = false;
        }
        else if (arg === '-h' || arg === '--help') {
            options.help = true;
        }
        else if (arg === '--dir' || arg === '--processed-dir') {
            const value = argv[i + 1];
            if (!value || value.startsWith('--'))
                return `Missing value for ${arg}`;
            if (arg === '--dir')
                options.responsesDir = value;
            else
                options.processedDir = value;
            i += 1;
        }
        else if (arg.startsWith('--dir=')) {
            options.responsesDir = arg.slice('--dir='.length);
        }
        else if (arg.startsWith('--processed-dir=')) {
            options.processedDir = arg.slice('--processed-dir='.length);
        }
        else {
            return `Unknown argument: ${arg}`;
        }
    }
    if (options.dryRun)
        options.moveToProcessed = false;
    return options;
}
function escapeSqlLiteral(value) {
    return value.replace(/'/g, "''");
}
function closeQuietly(resource) {
    try {
        const closeSync = resource?.closeSync;
        if (typeof closeSync === 'function')
            closeSync.call(resource);
    }
    catch {
        // Best effort only — process exit cleans up any remainder.
    }
}
/**
 * Run the transformer CLI. Returns the process exit code instead of
 * calling process.exit, so tests can drive it directly.
 */
export async function main(argv = process.argv.slice(2), env = process.env) {
    const parsed = parseArgs(argv);
    if (typeof parsed === 'string') {
        console.error(`[transform] ${parsed}\n\n${USAGE}`);
        return 2;
    }
    if (parsed.help) {
        console.log(USAGE);
        return 0;
    }
    const responsesDir = parsed.responsesDir
        ? path.resolve(parsed.responsesDir)
        : env.RESPONSES_DIR && env.RESPONSES_DIR.trim() !== ''
            ? path.resolve(env.RESPONSES_DIR)
            : getResponsesDir();
    const processedDir = parsed.processedDir
        ? path.resolve(parsed.processedDir)
        : path.join(responsesDir, 'processed');
    if (parsed.dryRun) {
        try {
            const summary = await transformResponses({
                responsesDir,
                processedDir,
                dryRun: true,
            });
            console.log(JSON.stringify(summary, null, 2));
            return summary.failures.length > 0 ? 1 : 0;
        }
        catch (error) {
            console.error('[transform] Dry-run failed:', error);
            return 1;
        }
    }
    const motherDuckDb = env.MOTHERDUCK_DB;
    const motherDuckToken = env.MOTHERDUCK_TOKEN;
    if (!motherDuckDb || !motherDuckToken) {
        console.error('[transform] MOTHERDUCK_DB and MOTHERDUCK_TOKEN must be set (or run with --dry-run to validate files only).');
        return 1;
    }
    let instance = null;
    let connection = null;
    try {
        instance = await DuckDBInstance.create(':memory:');
        connection = await instance.connect();
        await connection.run('PRAGMA threads=4');
        try {
            await connection.run('INSTALL motherduck');
            await connection.run('LOAD motherduck');
        }
        catch (error) {
            console.error('[transform] Failed to load the MotherDuck DuckDB extension:', error);
            return 1;
        }
        const mdUri = `md:${motherDuckDb}?motherduck_token=${encodeURIComponent(motherDuckToken)}`;
        try {
            await connection.run(`ATTACH '${escapeSqlLiteral(mdUri)}' AS md`);
        }
        catch (error) {
            console.error(`[transform] Failed to attach to MotherDuck database '${motherDuckDb}':`, error);
            return 1;
        }
        console.log(`[transform] Connected to MotherDuck database '${motherDuckDb}'`);
        const summary = await transformResponses({
            connection: connection,
            responsesDir,
            processedDir,
            moveToProcessed: parsed.moveToProcessed,
        });
        console.log(JSON.stringify(summary, null, 2));
        return summary.failures.length > 0 ? 1 : 0;
    }
    catch (error) {
        console.error('[transform] Upload failed:', error);
        return 1;
    }
    finally {
        closeQuietly(connection);
        closeQuietly(instance);
    }
}
const isMainModule = process.argv[1] !== undefined &&
    import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule) {
    main()
        .then((exitCode) => process.exit(exitCode))
        .catch((error) => {
        console.error('[transform] Unexpected error:', error);
        process.exit(1);
    });
}
