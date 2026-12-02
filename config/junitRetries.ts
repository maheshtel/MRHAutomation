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

const unescapeXml = (value: string) =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, '&');

/** "1 min 53 s", "58 s". */
function duration(seconds: number): string {
  const s = Math.round(seconds);
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
}

/** "Feature: Shop navigation @smoke" → { name: "Shop navigation", type: "Smoke" }. */
function featureParts(feature: string): { name: string; type: string } {
  const tags = feature.match(/@[\w-]+/g) ?? [];
  const name = feature.replace(/@[\w-]+/g, '').replace(/^\s*Feature:?\s*/i, '').trim();
  const type = tags.map((tag) => tag.slice(1, 2).toUpperCase() + tag.slice(2)).join(', ');
  return { name, type };
}

/** Safe inside a Markdown table cell. */
const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

export interface RunSummaryOptions {
  /** "iOS" or "Android": the section's name and the artifact names' prefix. */
  platform: string;
  /** Shown under the headline, e.g. "iPhone 16 simulator". */
  device: string;
  junitDir: string;
  /** logs/.test-outcomes.tsv: readable titles and how many attempts each test took. */
  outcomesFile: string;
}

/**
 * Azure DevOps only: add a "<platform> test results" section to the run's
 * Summary page, written for readers outside the team (customer, management):
 * a headline, the pass rate, one row per test with a plain result, and notes
 * for anything that was not a clean pass. The stage card's own test figure is
 * Azure's and cannot be set (2026-12-02: all 7 passed, yet the card showed no
 * figure); this section is ours. Built from the final JUnit results (call
 * after keepLatestJUnitResults and annotateKnownIssues), so it agrees with
 * the Tests tab and the run tag. Writes `<reports>/test-summary-<platform>.md`.
 * Never throws.
 */
export function publishRunSummary(options: RunSummaryOptions, log: (message: string) => void): void {
  if (!process.env.TF_BUILD) return;
  try {
    const { platform, device, junitDir, outcomesFile } = options;

    // Readable titles and attempt counts, keyed like the JUnit testcase name.
    const attempts = new Map<string, { feature: string; scenario: string; count: number }>();
    let outcomeLines: string[] = [];
    try {
      outcomeLines = readFileSync(outcomesFile, 'utf8').split('\n').filter(Boolean);
    } catch {
      // No outcomes file: fall back to the JUnit names, attempts unknown.
    }
    for (const line of outcomeLines) {
      const title = line.split('\t')[2] ?? '';
      const at = title.indexOf(' — ');
      if (at < 0) continue;
      const scenario = title.slice(at + 3).trim();
      const key = junitTestName(scenario);
      const seen = attempts.get(key);
      if (seen) seen.count += 1;
      else attempts.set(key, { feature: title.slice(0, at).trim(), scenario, count: 1 });
    }

    const rows: string[] = [];
    const notes: string[] = [];
    let total = 0;
    let passed = 0;
    let failed = 0;
    let knownIssues = 0;
    let notRun = 0;
    let seconds = 0;
    const files = readdirSync(junitDir).filter((name) => /^results-.*\.xml$/.test(name)).sort();
    for (const name of files) {
      const xml = readFileSync(path.join(junitDir, name), 'utf8');
      for (const suite of xml.match(TESTSUITE) ?? []) {
        const suiteName = unescapeXml(
          /<property name="suiteName" value="([^"]*)"/.exec(suite)?.[1] ?? attr(suite, 'name'),
        );
        for (const testcase of suite.match(TESTCASE) ?? []) {
          total += 1;
          const junitName = unescapeXml(attr(testcase, 'name'));
          const known = attempts.get(junitName);
          const { name: area, type } = featureParts(known?.feature ?? suiteName);
          const scenario = (known?.scenario ?? junitName).replace(/^\s*Scenario:?\s*/i, '');
          const time = Number(attr(testcase, 'time')) || 0;
          seconds += time;
          const retried = (known?.count ?? 1) > 1;
          let result: string;
          if (/<(failure|error)\b/.test(testcase)) {
            failed += 1;
            result = '❌ Failed';
            const message = unescapeXml(
              /<(?:failure|error)\b[^>]*\smessage="([^"]*)"/.exec(testcase)?.[1] ?? '',
            );
            const reason = cell(message.split('\n')[0] ?? '').slice(0, 300);
            notes.push(`- ❌ **${cell(area)}**: ${reason || 'see the Tests tab for the error.'}`);
          } else if (/<skipped\s+message="Known issue/.test(testcase)) {
            knownIssues += 1;
            result = '⚠️ Known issue';
            const reason = unescapeXml(/<skipped\s+message="([^"]*)"/.exec(testcase)?.[1] ?? '');
            notes.push(`- ⚠️ **${cell(area)}**: ${cell(reason)}`);
          } else if (/<skipped\b/.test(testcase)) {
            notRun += 1;
            result = '⏭️ Not run';
          } else {
            passed += 1;
            result = retried ? '✅ Passed (on retry)' : '✅ Passed';
            if (retried) {
              notes.push(
                `- ✅ **${cell(area)}**: passed on its automatic retry (the first attempt hit a temporary problem).`,
              );
            }
          }
          rows.push(
            `| ${rows.length + 1} | ${cell(area)} | ${cell(scenario)} | ${cell(type)} | ${result} | ${duration(time)} |`,
          );
        }
      }
    }

    const rate = total > 0 ? Math.floor((passed / total) * 1000) / 10 : 0;
    const headline =
      total === 0
        ? '## ⚠️ No test results were produced'
        : failed > 0
          ? `## ❌ ${failed} of ${total} tests failed`
          : passed === total
            ? `## ✅ All ${total} tests passed`
            : `## ✅ No failures: ${passed} of ${total} tests passed`;
    const counts = [
      `**${passed} passed**`,
      `${failed} failed`,
      ...(knownIssues > 0 ? [`${knownIssues} known issue${knownIssues === 1 ? '' : 's'}`] : []),
      ...(notRun > 0 ? [`${notRun} not run`] : []),
    ].join(' · ');
    const when = new Intl.DateTimeFormat('en-GB', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'UTC',
    }).format(new Date());
    const artifact = `${platform.toLowerCase()}-reports-attempt${process.env.SYSTEM_JOBATTEMPT ?? '1'}`;

    const markdown = [
      headline,
      '',
      `**Pass rate: ${rate}%** · ${counts}`,
      '',
      `${platform} · ${cell(device)} · ${when} UTC · test time ${duration(seconds)}`,
      '',
      '| # | Area | What was checked | Type | Result | Time |',
      '|:-:|---|---|---|---|--:|',
      ...rows,
      '',
      ...(notes.length > 0 ? ['**Notes**', '', ...notes, ''] : []),
      `Each test is counted once, with its final result. Step-by-step details with screenshots: download the **${artifact}** artifact and open \`allure-report/index.html\`.`,
      '',
    ].join('\n');

    const file = path.join(path.dirname(junitDir), `test-summary-${platform.toLowerCase()}.md`);
    writeFileSync(file, markdown, 'utf8');
    console.log(`##vso[task.addattachment type=Distributedtask.Core.Summary;name=${platform} test results;]${file}`);
  } catch (error) {
    log(`Could not add the test results to the run summary (${(error as Error).message})`);
  }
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
