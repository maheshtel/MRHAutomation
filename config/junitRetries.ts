/**
 * JUnit results across spec-file retries.
 *
 * Every worker writes its own JUnit file. A spec-file retry is a second worker
 * under the same runner id, so with a file name built from the cid alone the
 * retry OVERWROTE the first worker's file: on 2026-11-30 (iOS) the retry ran
 * only the failed login spec, and the Tests tab showed 1 test, 0% passed,
 * although 6 of 7 had passed. Worker files are therefore named by cid plus
 * worker start time, and after the run `keepLatestJUnitResults` drops every
 * testcase that a LATER file reports again, so each test counts once, with
 * its final outcome.
 *
 * The XML is the WebdriverIO JUnit reporter's own output (xmlbuilder, values
 * escaped), so plain pattern matching on its elements is reliable here.
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Fixed when this module loads, i.e. once per worker process. */
const WORKER_STARTED = new Date().toISOString().replace(/[-:.]/g, '');

/** JUnit file name for this worker: `results-<cid>-<start time>.xml` (sortable by time). */
export const junitFileName = ({ cid }: { cid: string }): string =>
  `results-${cid}-${WORKER_STARTED}.xml`;

const TESTCASE = /<testcase\b[^>]*?(?:\/>|>[\s\S]*?<\/testcase>)/g;
const TESTSUITE = /<testsuite\b[^>]*?(?:\/>|>[\s\S]*?<\/testsuite>)/g;

const attr = (element: string, name: string): string =>
  new RegExp(`\\s${name}="([^"]*)"`).exec(element.slice(0, element.indexOf('>') + 1))?.[1] ?? '';

const testKey = (testcase: string) => `${attr(testcase, 'classname')}\u0000${attr(testcase, 'name')}`;

/** Set (or add) attributes on an element's opening tag only. */
function withAttrs(element: string, values: Record<string, number>): string {
  const end = element.indexOf('>');
  let open = element.slice(0, end);
  const selfClosing = open.endsWith('/');
  if (selfClosing) open = open.slice(0, -1);
  for (const [name, value] of Object.entries(values)) {
    const re = new RegExp(`(\\s${name}=)"[^"]*"`);
    open = re.test(open) ? open.replace(re, `$1"${value}"`) : `${open} ${name}="${value}"`;
  }
  return open + (selfClosing ? '/' : '') + element.slice(end);
}

interface Counts {
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
}

function countsOf(testcases: string[]): Counts {
  return {
    tests: testcases.length,
    failures: testcases.filter((t) => /<failure\b/.test(t)).length,
    errors: testcases.filter((t) => /<error\b/.test(t)).length,
    skipped: testcases.filter((t) => /<skipped\b/.test(t)).length,
  };
}

/**
 * Remove testcases from one JUnit document, by their position in it (document
 * order, counted from 0); null when nothing is left.
 */
function withoutTests(xml: string, drop: Set<number>): string | null {
  const total: Counts = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  let index = 0;
  const out = xml.replace(TESTSUITE, (suite) => {
    const kept = suite.replace(TESTCASE, (testcase) => (drop.has(index++) ? '' : testcase));
    const counts = countsOf(kept.match(TESTCASE) ?? []);
    if (counts.tests === 0) return '';
    for (const key of Object.keys(total) as (keyof Counts)[]) total[key] += counts[key];
    return withAttrs(kept, { ...counts });
  });
  if (total.tests === 0) return null;
  return out.replace(/<testsuites\b[^>]*>/, (open) => withAttrs(`${open}`, { ...total }));
}

export interface TestTotals {
  total: number;
  passed: number;
  failed: number;
  knownIssues: number;
  skipped: number;
}

/**
 * Final totals across all worker files (call after keepLatestJUnitResults and
 * annotateKnownIssues). A known issue is a skipped test whose reason starts
 * with "Known issue"; other skips are counted apart.
 */
export function junitTotals(dir: string): TestTotals {
  const totals: TestTotals = { total: 0, passed: 0, failed: 0, knownIssues: 0, skipped: 0 };
  for (const name of readdirSync(dir).filter((file) => /^results-.*\.xml$/.test(file))) {
    for (const testcase of readFileSync(path.join(dir, name), 'utf8').match(TESTCASE) ?? []) {
      totals.total += 1;
      if (/<(failure|error)\b/.test(testcase)) totals.failed += 1;
      else if (/<skipped\s+message="Known issue/.test(testcase)) totals.knownIssues += 1;
      else if (/<skipped\b/.test(testcase)) totals.skipped += 1;
      else totals.passed += 1;
    }
  }
  return totals;
}

/**
 * One-line summary, e.g. "iOS - 6 passed, 1 known issue, 0 failed" (skipped
 * only when > 0). Plain characters only: it is also an Azure DevOps build tag.
 */
export function totalsLine(platform: string, t: TestTotals): string {
  const parts = [
    `${t.passed} passed`,
    `${t.knownIssues} known issue${t.knownIssues === 1 ? '' : 's'}`,
    `${t.failed} failed`,
  ];
  if (t.skipped > 0) parts.push(`${t.skipped} skipped`);
  return `${platform} - ${parts.join(', ')}`;
}

/** The JUnit reporter's testcase name: the title split on non-alphanumerics, re-joined by spaces. */
const junitTestName = (title: string) =>
  title
    .split(/[^a-zA-Z0-9@]+/)
    .filter(Boolean)
    .join(' ');

const xmlAttr = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/**
 * Launcher side, after the run: give each known issue's `<skipped>` element
 * its reason (`message="Known issue: …"`), which the Azure DevOps Tests tab
 * shows for the test. Reasons come from `knownIssuesFile` (one line per known
 * issue: `test title <TAB> reason`, written by src/core/knownIssue.ts).
 * Never throws.
 */
export function annotateKnownIssues(
  dir: string,
  knownIssuesFile: string,
  log: (message: string) => void,
): void {
  try {
    let lines: string[];
    try {
      lines = readFileSync(knownIssuesFile, 'utf8').split('\n').filter(Boolean);
    } catch {
      return; // no known issues in this run
    }
    const reasons = new Map<string, string>();
    for (const line of lines) {
      const [title, reason] = line.split('\t');
      if (title && reason) reasons.set(junitTestName(title), reason);
    }
    for (const name of readdirSync(dir).filter((file) => /^results-.*\.xml$/.test(file))) {
      const file = path.join(dir, name);
      const xml = readFileSync(file, 'utf8');
      let count = 0;
      const updated = xml.replace(TESTCASE, (testcase) => {
        const reason = reasons.get(attr(testcase, 'name'));
        if (!reason || !/<skipped\s*\/>/.test(testcase)) return testcase;
        count += 1;
        return testcase.replace(/<skipped\s*\/>/, `<skipped message="${xmlAttr(reason)}"/>`);
      });
      if (count > 0) {
        writeFileSync(file, updated, 'utf8');
        log(`JUnit: ${name}: ${count} known issue(s) reported as skipped, with the reason`);
      }
    }
  } catch (error) {
    log(`JUnit: could not annotate known issues (${(error as Error).message})`);
  }
}

/**
 * Launcher side, after the run: every test counts ONCE, with its final
 * outcome. Drops
 *  - a test's earlier attempts within one file: a Mocha retry (TEST_RETRIES)
 *    makes the WebdriverIO JUnit reporter write the failed attempt as its own
 *    testcase marked <skipped/> ("Retry"), then the retry as another. iOS CI
 *    2026-12-02: 7 of 7 passed (Quantity on its retry), yet the file held 8
 *    testcases and Azure DevOps showed 87.5% passed. Android: the same.
 *  - a test reported again by a NEWER worker file (spec-file retry).
 * Never throws: on any problem the files are left as they are.
 */
export function keepLatestJUnitResults(dir: string, log: (message: string) => void): void {
  try {
    const files = readdirSync(dir)
      .filter((name) => /^results-.*\.xml$/.test(name))
      .sort()
      .reverse(); // newest first (names end in the worker's start time)
    const reported = new Set<string>();
    for (const name of files) {
      const file = path.join(dir, name);
      const xml = readFileSync(file, 'utf8');
      const tests = (xml.match(TESTCASE) ?? []).map(testKey);
      const lastIndex = new Map<string, number>();
      tests.forEach((key, index) => lastIndex.set(key, index));
      const drop = new Set<number>();
      let superseded = 0;
      let earlierAttempts = 0;
      tests.forEach((key, index) => {
        if (reported.has(key)) {
          drop.add(index);
          superseded += 1;
        } else if (lastIndex.get(key) !== index) {
          drop.add(index);
          earlierAttempts += 1;
        }
      });
      if (drop.size > 0) {
        const updated = withoutTests(xml, drop);
        if (updated === null) rmSync(file);
        else writeFileSync(file, updated, 'utf8');
        if (earlierAttempts > 0) {
          log(`JUnit: ${name}: dropped ${earlierAttempts} earlier attempt(s) of retried tests (each test counts once, final outcome)`);
        }
        if (superseded > 0) {
          log(`JUnit: ${name}: dropped ${superseded} result(s) superseded by a spec-file retry`);
        }
      }
      for (const key of tests) reported.add(key);
    }
  } catch (error) {
    log(`JUnit: could not merge retry results (${(error as Error).message}); files left as they are`);
  }
}
