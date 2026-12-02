/**
 * Android — emulator or real device.
 *   npm run test:android
 * Device selection comes from .env: ANDROID_DEVICE_TYPE, ANDROID_UDID, ANDROID_AVD.
 */
import { rmSync } from 'node:fs';
import { isNotRetryable } from '../src/core/errors';
import { KNOWN_ISSUES_FILE } from '../src/core/knownIssue';
import { appiumConnection } from './appium';
import { androidCapabilities } from './capabilities';
import { env, validatePlatform } from './env';
import {
  annotateKnownIssues,
  junitFileName,
  junitTotals,
  keepLatestJUnitResults,
  publishRunSummary,
  totalsLine,
} from './junitRetries';
import {
  failIfResultsFailed,
  narrowRetry,
  outcomesFile,
  recordOutcome,
  removeEmptyJUnitFiles,
} from './specRetries';
import { sharedConfig } from './wdio.shared.conf';

validatePlatform('android');

const say = (message: string) => console.log(`[android] ${message}`);

/**
 * Runner ids that already had a worker. The launcher re-queues a spec-file
 * retry under the same runner id, so a second worker for one is a retry.
 */
const startedRunners = new Set<string>();

export const config: WebdriverIO.Config = {
  ...sharedConfig,
  ...appiumConnection(),
  capabilities: [androidCapabilities()],

  // Same reporters, but each worker writes its own JUnit file, so a spec-file
  // retry does not overwrite the first worker's results (see junitRetries.ts).
  reporters: (sharedConfig.reporters ?? []).map((reporter) =>
    Array.isArray(reporter) && reporter[0] === 'junit'
      ? (['junit', { ...reporter[1], outputFileFormat: junitFileName }] as typeof reporter)
      : reporter,
  ),

  /** Launcher side, before each worker: a spec-file retry re-runs only what can still pass. */
  onWorkerStart: (cid, _caps, specs) => {
    const isRetry = startedRunners.has(cid);
    startedRunners.add(cid);
    if (!isRetry) {
      // First worker of the run: forget outcomes from an earlier local run.
      if (startedRunners.size === 1) {
        rmSync(outcomesFile(env.paths.logs), { force: true });
        rmSync(KNOWN_ISSUES_FILE, { force: true });
      }
      return;
    }
    narrowRetry(specs, env.paths.logs, say);
  },

  /**
   * Launcher side, after the run: each retried test counts once (its final
   * outcome), the run is tagged with its totals on Azure DevOps, and the exit
   * code reflects the final results (see failIfResultsFailed).
   */
  onComplete: (exitCode) => {
    removeEmptyJUnitFiles(env.paths.junit);
    keepLatestJUnitResults(env.paths.junit, say);
    annotateKnownIssues(env.paths.junit, KNOWN_ISSUES_FILE, say);
    let failed = 0;
    try {
      const totals = junitTotals(env.paths.junit);
      failed = totals.failed;
      const summary = totalsLine('Android', totals);
      say(`Test totals: ${summary}`);
      publishRunSummary(
        {
          platform: 'Android',
          device: `${env.android.avd ?? env.android.deviceName}${/emulator/i.test(env.android.avd ?? env.android.deviceName) ? '' : ` ${env.android.deviceType}`}${env.android.platformVersion ? `, Android ${env.android.platformVersion}` : ''}`,
          junitDir: env.paths.junit,
          outcomesFile: outcomesFile(env.paths.logs),
        },
        say,
      );
      // Shows next to the run's name and in the pipeline's run list.
      if (process.env.TF_BUILD) console.log(`##vso[build.addbuildtag]${summary}`);
    } catch (error) {
      say(`Could not total the test results (${(error as Error).message})`);
    }
    failIfResultsFailed(exitCode, failed);
  },

  /** Records each attempt's outcome for the retry decision, then runs the shared hook. */
  afterTest: async (test, context, result) => {
    const outcome = result.passed
      ? 'pass'
      : result.skipped
        ? 'skip'
        : isNotRetryable(result.error)
          ? 'final'
          : 'fail';
    recordOutcome(env.paths.logs, outcome, test.file, `${test.parent} — ${test.title}`);
    // A known issue ends as a skip (src/core/knownIssue.ts), which already
    // saved its evidence: don't let the shared hook treat it as a failure
    // (second evidence capture + app restart). Same as wdio.ios.conf.ts.
    const forShared = result.skipped ? { ...result, passed: true, error: undefined } : result;
    const shared = sharedConfig.afterTest;
    if (typeof shared === 'function') await shared(test, context, forShared);
    else if (Array.isArray(shared)) for (const hook of shared) await hook(test, context, forShared);
  },

  /** A failed Mocha hook is not a test outcome: then a retry re-runs everything, as before. */
  afterHook: async (test, _context, result) => {
    if (!result.passed) recordOutcome(env.paths.logs, 'hookfail', test.file, String(test.title ?? 'hook'));
  },
};
