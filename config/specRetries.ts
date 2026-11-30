/**
 * Spec-file retries that re-run only what can still pass (used by Android).
 *
 * With SHARED_SESSION every spec runs in one worker, so a spec-file retry
 * (SPEC_FILE_RETRIES) re-runs the WHOLE group. Android CI, 2026-11-30: Login
 * failed with "Home content never loaded" — a NotRetryableError, i.e. a
 * failure re-running cannot fix — and the retry still re-ran all 7 specs:
 * 30 more minutes (test step 1 h 3 min instead of ~30 min) to fail the same
 * way. Now a retry re-runs only the spec files with a failure that a fresh
 * session might fix, and is skipped (no session, a few seconds) when every
 * failure was a NotRetryableError. Those failures stay failures: see
 * `failIfResultsFailed`, which keeps the run's exit code honest.
 *
 * Safety: anything unexpected (a failed hook, no outcomes recorded, e.g. the
 * session never started) keeps the old behaviour — the retry re-runs all.
 *
 * The iOS config has its own copy of the narrowing (wdio.ios.conf.ts) and
 * does not use this module.
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type Outcome = 'pass' | 'fail' | 'final' | 'skip' | 'hookfail';

/** Per-attempt outcomes of the current run: `outcome <TAB> spec file <TAB> test`. */
export function outcomesFile(logsDir: string): string {
  return path.join(logsDir, '.test-outcomes.tsv');
}

/** Worker side: record one attempt (or a failed hook). Never throws. */
export function recordOutcome(logsDir: string, outcome: Outcome, file: string | undefined, title: string): void {
  try {
    const target = outcomesFile(logsDir);
    mkdirSync(path.dirname(target), { recursive: true });
    appendFileSync(target, `${outcome}\t${file ?? ''}\t${title.replace(/[\t\n]/g, ' ')}\n`, 'utf8');
  } catch {
    // Bookkeeping only: without it a retry simply re-runs every spec.
  }
}

/** Launcher spec paths may be file:// URLs; the worker reports plain paths. */
const normalise = (spec: string) => path.resolve(spec.startsWith('file:') ? fileURLToPath(spec) : spec);

/**
 * What the retry should run:
 *  - null: re-run everything (old behaviour; nothing usable was recorded,
 *    or a hook failed);
 *  - [] : nothing — every failure was NotRetryable;
 *  - otherwise the spec files with a retryable failure.
 */
function specsWorthRetrying(logsDir: string): string[] | null {
  let lines: string[];
  try {
    lines = readFileSync(outcomesFile(logsDir), 'utf8').split('\n').filter(Boolean);
  } catch {
    return null;
  }
  const last = new Map<string, { file: string; outcome: Outcome }>();
  for (const line of lines) {
    const [outcome, file, title] = line.split('\t') as [Outcome, string, string];
    if (outcome === 'hookfail') return null;
    if (file) last.set(`${file}\t${title}`, { file, outcome });
  }
  const failed = [...last.values()].filter((t) => t.outcome === 'fail' || t.outcome === 'final');
  if (failed.length === 0) return null; // the worker failed outside any test
  return [...new Set(failed.filter((t) => t.outcome === 'fail').map((t) => normalise(t.file)))];
}

/**
 * Launcher side, in onWorkerStart of a spec-file retry. Mutates `specs` in
 * place: the launcher hands this same array to the worker it starts next.
 * An empty array makes the worker end at once, before any session.
 */
export function narrowRetry(specs: string[], logsDir: string, say: (message: string) => void): void {
  const worth = specsWorthRetrying(logsDir);
  if (!worth) return;
  const keep = specs.filter((spec) => worth.includes(normalise(spec)));
  // A retryable failure in a file we cannot match: re-run everything (old behaviour).
  if (worth.length > 0 && keep.length === 0) return;
  if (keep.length === specs.length) return;
  if (keep.length === 0) {
    say(
      'Spec-file retry skipped: every failure was marked "re-running cannot fix this" ' +
        '(NotRetryableError). The failures stay in the results.',
    );
  } else {
    say(`Spec-file retry: re-running only the failed spec(s): ${keep.map((s) => path.basename(s)).join(', ')}`);
  }
  specs.splice(0, specs.length, ...keep);
}

/** A worker that ran no tests (a skipped retry) may leave an empty JUnit file; Azure would warn on it. */
export function removeEmptyJUnitFiles(dir: string): void {
  try {
    for (const name of readdirSync(dir).filter((file) => /^results-.*\.xml$/.test(file))) {
      const file = path.join(dir, name);
      if (statSync(file).size === 0 || !/<testcase\b/.test(readFileSync(file, 'utf8'))) rmSync(file);
    }
  } catch {
    // Cosmetic only.
  }
}

/**
 * Launcher side, in onComplete. A skipped retry counts as a passed worker for
 * WebdriverIO (the failed worker was re-queued, so its failure was never
 * counted), which would make the run exit 0 with failed tests. Throwing here
 * makes WebdriverIO exit 1, as it would have without the skip.
 */
export function failIfResultsFailed(exitCode: number, failed: number): void {
  if (exitCode === 0 && failed > 0) {
    throw new Error(`${failed} test(s) failed (see the results above); marking the run as failed.`);
  }
}
