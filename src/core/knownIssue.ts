/**
 * Known issues: report a failure that matches an already-reported app defect
 * as SKIPPED with its reason, instead of FAILED.
 *
 * Why skipped: JUnit (the Azure DevOps Tests tab) and Allure have no
 * "known issue" outcome. A skipped test is counted apart from passes and
 * failures and keeps its reason, so the run shows "6 passed, 1 known issue"
 * rather than a failure, and the step no longer fails. Evidence (screenshot,
 * page source) is still captured, exactly as for a failure.
 *
 * Only errors thrown as KnownIssueError are converted (today: the Home
 * content defect on iOS and Android, see HomeScreen). Anything else still fails.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { addDescription, addLabel } from '@wdio/allure-reporter';
import { env } from '../../config/env';
import { isKnownIssue } from './errors';
import { uploadFailureNow } from './liveDiagnostics';
import { createLogger } from './logger';
import { captureFailureEvidence } from './reporting';

const log = createLogger('known-issue');

/** Read by config/junitRetries.ts to put the reason on the JUnit <skipped> element. */
export const KNOWN_ISSUES_FILE = path.join(env.paths.logs, '.known-issues.tsv');

/** The Mocha test context (`this` inside `it(..., async function () {})`). */
interface TestContext {
  skip(): void;
  test?: { title: string; parent?: { title: string } };
}

/**
 * Run `action`; if it throws a KnownIssueError, record the reason and mark
 * the test as skipped (which ends it). Any other error is rethrown.
 */
export async function orKnownIssue<T>(context: TestContext, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (!isKnownIssue(error)) throw error;
    const reason = `Known issue: ${(error as Error).message}`;
    const title = `${context.test?.parent?.title ?? ''} — ${context.test?.title ?? 'test'}`;
    log.warn(`${title}: reported as a known issue (skipped), not a failure. ${reason}`);
    try {
      await addLabel('tag', 'known-issue');
      await addDescription(reason, 'text');
    } catch {
      // Report decoration only.
    }
    try {
      mkdirSync(path.dirname(KNOWN_ISSUES_FILE), { recursive: true });
      appendFileSync(
        KNOWN_ISSUES_FILE,
        `${context.test?.title ?? ''}\t${reason.replace(/[\t\n]/g, ' ')}\n`,
        'utf8',
      );
      uploadFailureNow(await captureFailureEvidence(`${title} (known issue)`, reason));
    } catch (evidenceError) {
      log.warn('Could not save the known-issue evidence', evidenceError);
    }
    context.skip();
    throw error; // not reached: skip() ends the test
  }
}
