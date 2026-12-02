/**
 * iOS — simulator or real device (macOS + Xcode required).
 *   npm run test:ios
 * Device selection comes from .env: IOS_DEVICE_TYPE, IOS_DEVICE_NAME,
 * IOS_PLATFORM_VERSION, IOS_UDID (+ signing settings for real devices).
 */
import { appendFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { controllableSimulatorUdid, rebootSimulator } from '../src/core/simulator';
import { appiumConnection } from './appium';
import { iosCapabilities } from './capabilities';
import { env, validatePlatform } from './env';
import { KNOWN_ISSUES_FILE } from '../src/core/knownIssue';
import {
  annotateKnownIssues,
  junitFileName,
  junitTotals,
  keepLatestJUnitResults,
  publishRunSummary,
  totalsLine,
} from './junitRetries';
import { sharedConfig } from './wdio.shared.conf';

validatePlatform('ios');

/**
 * Runner ids that already had a worker. The launcher re-queues a spec-file
 * retry under the same runner id, so a second worker for one is a retry.
 */
const startedRunners = new Set<string>();

/**
 * Per-test outcomes of the current run, one line per Mocha attempt:
 * `pass|fail <TAB> spec file <TAB> test title`. Written by the worker
 * (afterTest below), read by the launcher when it starts a spec-file retry.
 */
const OUTCOMES_FILE = path.join(env.paths.logs, '.test-outcomes.tsv');

/**
 * Spec files where some test's LAST attempt failed, or null when no failure
 * was recorded (the session never started, or a hook failed). Null keeps
 * the old behaviour: the retry re-runs everything.
 */
function failedSpecFiles(): string[] | null {
  let lines: string[];
  try {
    lines = readFileSync(OUTCOMES_FILE, 'utf8').split('\n').filter(Boolean);
  } catch {
    return null;
  }
  const last = new Map<string, { file: string; passed: boolean }>();
  for (const line of lines) {
    const [outcome, file, title] = line.split('\t');
    // 'skip' = a known issue (src/core/knownIssue.ts): reported, not failed.
    if (file) last.set(`${file}\t${title}`, { file, passed: outcome !== 'fail' });
  }
  const failed = [...last.values()].filter((t) => !t.passed).map((t) => t.file);
  return failed.length > 0 ? failed : null;
}

/** Launcher spec paths may be file:// URLs; the worker reports plain paths. */
const normalise = (spec: string) => path.resolve(spec.replace(/^file:\/\//, ''));

/**
 * Make a spec-file retry re-run only the spec files that failed, in their
 * original order. With SHARED_SESSION the "file" is the whole group: on
 * 2026-11-30 one failed login test re-ran all 7 specs (22 min plus a
 * simulator reboot) only to fail the same way. Mutates `specs` in place —
 * the launcher passes this same array to the worker it starts next.
 */
function narrowRetryToFailedSpecs(specs: string[]): void {
  const failed = failedSpecFiles();
  if (!failed) return;
  const failedSet = new Set(failed.map(normalise));
  const keep = specs.filter((spec) => failedSet.has(normalise(spec)));
  if (keep.length === 0 || keep.length === specs.length) return;
  console.log(
    `[ios] Spec-file retry: re-running only the failed spec(s): ${keep
      .map((spec) => path.basename(spec))
      .join(', ')}`,
  );
  specs.splice(0, specs.length, ...keep);
}

export const config: WebdriverIO.Config = {
  ...sharedConfig,
  ...appiumConnection(),
  capabilities: [iosCapabilities()],

  // Same reporters, but each worker writes its own JUnit file, so a spec-file
  // retry no longer overwrites the first worker's results (see junitRetries.ts).
  reporters: (sharedConfig.reporters ?? []).map((reporter) =>
    Array.isArray(reporter) && reporter[0] === 'junit'
      ? (['junit', { ...reporter[1], outputFileFormat: junitFileName }] as typeof reporter)
      : reporter,
  ),

  /**
   * Launcher side, after the run: each retried test counts once, with its
   * final outcome, and a known issue's <skipped> carries its reason.
   */
  onComplete: () => {
    const say = (message: string) => console.log(`[ios] ${message}`);
    keepLatestJUnitResults(env.paths.junit, say);
    annotateKnownIssues(env.paths.junit, KNOWN_ISSUES_FILE, say);
    try {
      const totals = junitTotals(env.paths.junit);
      const summary = totalsLine('iOS', totals);
      say(`Test totals: ${summary}`);
      publishRunSummary(
        {
          platform: 'iOS',
          device: `${env.ios.deviceName} ${env.ios.deviceType}${env.ios.platformVersion ? `, iOS ${env.ios.platformVersion}` : ''}`,
          junitDir: env.paths.junit,
          outcomesFile: OUTCOMES_FILE,
        },
        say,
      );
      // Azure DevOps: tag the run, so the counts show next to the run's name
      // and in the pipeline's run list (the stage card cannot show them).
      if (process.env.TF_BUILD) console.log(`##vso[build.addbuildtag]${summary}`);
    } catch (error) {
      say(`Could not total the test results (${(error as Error).message})`);
    }
  },

  /**
   * Launcher side, before each worker. A spec-file retry (SPEC_FILE_RETRIES)
   * means the previous worker failed — possibly because the simulator itself
   * broke (its system UI died and WebDriverAgent cannot start on it). A new
   * session on that device hangs for the whole 10 min connection window, so
   * the retry starts on a freshly rebooted simulator instead, and runs only
   * the spec files that failed.
   */
  onWorkerStart: (cid, _caps, specs) => {
    const isRetry = startedRunners.has(cid);
    startedRunners.add(cid);
    if (!isRetry) {
      // First worker of the run: forget outcomes from an earlier local run.
      if (startedRunners.size === 1) {
        rmSync(OUTCOMES_FILE, { force: true });
        rmSync(KNOWN_ISSUES_FILE, { force: true });
      }
      return;
    }
    narrowRetryToFailedSpecs(specs);
    const udid = controllableSimulatorUdid();
    if (udid) rebootSimulator(udid);
  },

  /** Records each attempt's outcome for narrowRetryToFailedSpecs, then runs the shared hook. */
  afterTest: async (test, context, result) => {
    try {
      mkdirSync(path.dirname(OUTCOMES_FILE), { recursive: true });
      const title = `${test.parent} — ${test.title}`.replace(/[\t\n]/g, ' ');
      appendFileSync(
        OUTCOMES_FILE,
        `${result.passed ? 'pass' : result.skipped ? 'skip' : 'fail'}\t${test.file}\t${title}\n`,
        'utf8',
      );
    } catch {
      // Bookkeeping only: without it a retry simply re-runs every spec.
    }
    // A known issue ends as a skip (src/core/knownIssue.ts), which already
    // saved its evidence: don't let the shared hook treat it as a failure.
    const forShared = result.skipped ? { ...result, passed: true, error: undefined } : result;
    const shared = sharedConfig.afterTest;
    if (typeof shared === 'function') await shared(test, context, forShared);
    else if (Array.isArray(shared)) for (const hook of shared) await hook(test, context, forShared);
  },
};
