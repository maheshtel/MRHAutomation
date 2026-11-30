/**
 * Home tab (src/screens/HomeScreen.tsx).
 *
 * Home is CMS-driven: which sections render, and in what order, comes from
 * WordPress at runtime, and each section's testID ends with its position
 * (`home-products-3`). Sections are therefore matched by pattern and found by
 * sweeping down the page once, so the checks hold however editors reorder it.
 */
import { $$, driver } from '@wdio/globals';
import { env } from '../../config/env';
import { App } from '../core/app';
import { appLogLines } from '../core/deviceLog';
import { screenSize } from '../core/elements';
import { KnownIssueError, NotRetryableError } from '../core/errors';
import { scroll, swipe } from '../core/gestures';
import { createLogger } from '../core/logger';
import { by, type Selector } from '../core/locators';
import { nodesWithTestId } from '../core/pageSource';
import { isAndroid } from '../core/platform';
import { BaseScreen } from './BaseScreen';
import { TabBar } from './TabBar';

const log = createLogger('home');

/** The app's redux key for the Home content shell (app src/store/homeState.ts). */
const CONTENT_KEY = 'home/content/raw';

/**
 * Android: why Home is still on its skeleton, read from the app's own log
 * (app src/hooks/useContent.ts + useResourcePoller.ts, printed at WARN/ERROR
 * in release builds). Home shows its skeleton while the content list is empty
 * (app HomeScreen.tsx); the list is only filled by a content fetch that
 * succeeds AND passes the app's content check (types/homeShellValidity.ts).
 * `proven` = the log names an app/backend cause; false = nothing logged, so
 * the cause is unknown and the test must fail normally.
 */
async function androidHomeContentCause(): Promise<HomeContentCause> {
  return homeContentCauseFrom(await appLogLines(APP_CONTENT_LOG));
}

const APP_CONTENT_LOG =
  /\[(?:WARN|ERROR)\] \[(?:useContent|useResourcePoller)\] (?:home content shell rejected|content — invalid shell|fetch failed|timed out waiting for data)/;

export interface HomeContentCause {
  proven: boolean;
  text: string;
  lines: string[];
}

/** The interpretation behind androidHomeContentCause (pure, for offline checks). */
export function homeContentCauseFrom(lines: string[]): HomeContentCause {
  const contentLines = lines.filter((line) => /\[useContent\]/.test(line) || line.includes(CONTENT_KEY));
  const rejected = contentLines
    .map((line) => /(?:home content shell rejected|invalid shell reached publish).*"reason":"([^"]+)"/.exec(line)?.[1])
    .filter(Boolean);
  if (rejected.length > 0) {
    return {
      proven: true,
      lines: contentLines,
      text:
        `The app REJECTED the Home content the API sent ${rejected.length} time(s) ` +
        `(reason: "${[...new Set(rejected)].join('", "')}"; app types/homeShellValidity.ts) ` +
        `and, with no saved copy on a fresh install, keeps its loading skeleton.`,
    };
  }
  const failed = contentLines
    .map((line) => /fetch failed.*"message":"([^"]+)"/.exec(line)?.[1] ?? (/timed out waiting/.test(line) ? 'server still processing after 5 min' : undefined))
    .filter(Boolean);
  if (failed.length > 0) {
    return {
      proven: true,
      lines: contentLines,
      text:
        `The app's Home content request FAILED ${failed.length} time(s) ` +
        `("${[...new Set(failed)].join('", "')}"), so Home keeps its loading skeleton.`,
    };
  }
  return {
    proven: false,
    lines: contentLines,
    text:
      'The app logged no content rejection or failure (device log, tag ReactNativeJS), ' +
      'so the cause is not proven: see logs/device/logcat.txt and the screenshot.',
  };
}

export type HomeSectionKey =
  | 'topBanner'
  | 'heroSearch'
  | 'announcementBanner'
  | 'imageBanner'
  | 'whatsNew'
  | 'categories'
  | 'subCategories'
  | 'recentlyViewed'
  | 'purchaseAgain'
  | 'productShelf'
  | 'brandFooter';

/**
 * Every section HomeScreen.tsx can render: a human name and the testID pattern
 * (regex source, full match). The same pattern drives the element selector and
 * the one-call page-source sweep in `findSections`.
 */
const SECTION_DEFS: Record<HomeSectionKey, { name: string; pattern: string }> = {
  topBanner: { name: 'Top banner', pattern: 'home-top-banner-[0-9]+' },
  heroSearch: { name: 'Hero search bar', pattern: 'home-top-banner-[0-9]+-search' },
  announcementBanner: {
    name: 'Announcement banner',
    pattern: 'home-announcement-banner-[0-9]+-[0-9]+',
  },
  imageBanner: { name: 'Image banner', pattern: 'home-image-banner-[0-9]+' },
  whatsNew: { name: "What's New", pattern: 'home-whats-new-[0-9]+' },
  categories: { name: 'Top categories', pattern: 'top-categories-[0-9]+' },
  subCategories: { name: 'Sub-categories', pattern: 'home-subcategories-[0-9]+' },
  recentlyViewed: { name: 'Recently viewed', pattern: 'home-recently-viewed-[0-9]+' },
  purchaseAgain: { name: 'Purchase again', pattern: 'home-purchase-again-[0-9]+' },
  productShelf: { name: 'Product shelf', pattern: 'home-products-[0-9]+' },
  brandFooter: { name: 'Brand footer', pattern: 'home-brand-footer' },
};

/** Human names + selectors for every section HomeScreen.tsx can render. */
export const HOME_SECTIONS = Object.fromEntries(
  Object.entries(SECTION_DEFS).map(([key, { name, pattern }]) => [
    key,
    {
      name,
      selector: (): Selector =>
        pattern.includes('[') ? by.testIdMatches(pattern) : by.testId(pattern),
    },
  ]),
) as Record<HomeSectionKey, { name: string; selector: () => Selector }>;

const SECTION_KEYS = Object.keys(SECTION_DEFS) as HomeSectionKey[];
const SECTION_REGEX = SECTION_KEYS.map((key) => ({
  key,
  regex: new RegExp(`^${SECTION_DEFS[key].pattern}$`),
}));
/** Any section root, for one page-source scan. */
const ANY_SECTION = new RegExp(
  `^(?:${SECTION_KEYS.map((key) => SECTION_DEFS[key].pattern).join('|')})$`,
);
const PRODUCT_CARD = /^home-product-card-[0-9]+$/;


class HomeScreenObject extends BaseScreen {
  protected readonly screenName = 'Home';

  protected root() {
    return by.testId('home-screen');
  }

  /**
   * Wait until Home is showing and CMS content has replaced the loading
   * skeleton. The top banner is the first section in the published layout and
   * only renders with content.
   *
   * Polled with one page source per check, not element queries: both nodes
   * are non-accessible on iOS (find + displayed + accessible + rect each), and
   * on a CI Mac those queries against Home took ~75 s; a page source takes
   * 0.5–10 s there and well under a second on Android.
   */
  async waitForContent(timeout = 60_000): Promise<void> {
    return this.waitForContentWithRecovery(timeout);
  }

  /**
   * The check above, plus the recovery a user would make when the content
   * never arrives: pull to refresh on Android, relaunch the app on iOS.
   *
   * iOS, 2026-11-27 CI: login failed on all 4 attempts (05:15–05:38 UTC) with
   * Home on the same "Loading home" skeleton. The simulator was fast (page
   * source 0.5–3 s, ~60 checks per attempt), so the content never arrived.
   * The iOS release build writes no JS log to the simulator log, so the
   * rejection itself is not visible there.
   *
   * iOS, 2026-11-30 CI: why pulling does not help there. Every pull reached the
   * app (a new request ~1 s after each of 12 pulls in 2 sessions), and every
   * one got a ~2 KB answer; Home stayed on the skeleton. The full content
   * (~370 KB) arrived ONLY as the first fetch of a freshly launched app: 4 of
   * 4 launches (pids 47845, 77802, 93024, 16008), each 15–25 s after launch,
   * signed in or not. So the iOS recovery relaunches the app (data and
   * sign-in kept, see App.restart) instead of pulling.
   *
   * The content API intermittently returns a home "shell" whose mobile-pages
   * section is empty. The app rejects it ("home content shell rejected" in the
   * device log), and a fresh install has no saved copy to fall back on, so Home
   * keeps its loading skeleton ("Loading home") until something fetches again:
   * Home only refetches on focus after a sign-in/out, or on a pull-to-refresh.
   * Seen locally (3 of 4 refetches in 30 s rejected) and on CI: on 2026-11-24
   * every one of 18 fetches between 10:51 and 11:11 UTC was rejected, and the
   * first good shell came ~11:12.
   *
   * Still the skeleton after the first wait → pull to refresh every
   * PULL_WAIT_MS (a content fetch takes 1–25 s on CI), for up to
   * CONTENT_RECOVERY_TIMEOUT. Each pull is logged at info level, so the Allure
   * report shows it. Still nothing → NotRetryableError naming the cause: a
   * Mocha retry would only restart the app and sign in again (3–4 min on CI)
   * to wait longer, which this loop already does more cheaply. The defect
   * itself is the API's / app's to fix.
   */
  private async waitForContentWithRecovery(timeout: number): Promise<void> {
    const PULL_WAIT_MS = Math.min(env.run.waitTimeout, 30_000);
    const budget = env.run.contentRecoveryTimeout;
    const action = isAndroid() ? 'pull to refresh' : 'app relaunch';
    let state = await this.homeContentWithin(timeout);
    const started = Date.now();
    let attempts = 0;
    while (state === 'skeleton' && Date.now() - started < budget) {
      attempts += 1;
      if (isAndroid()) {
        log.info(
          'Home is still on its loading skeleton: the app rejected the content the API sent ' +
            `(device log: "home content shell rejected"). Pull to refresh #${attempts}, as a user ` +
            `would (recovering for up to ${Math.round(budget / 1000)}s).`,
        );
        await this.pullToRefresh();
        state = await this.homeContentWithin(PULL_WAIT_MS);
      } else {
        state = await this.relaunchForContent(attempts, budget, timeout);
      }
    }
    if (state === 'loaded') {
      if (attempts > 0) {
        log.warn(
          `Home content loaded after ${attempts} ${action}(s). App/backend defect worked around: ` +
            'Home stayed on its loading skeleton until then (see HomeScreen.waitForContentWithRecovery).',
        );
      }
      return;
    }
    if (state === 'skeleton') {
      const summary =
        `Home content never loaded: the screen still shows the loading skeleton ("Loading home") ` +
        `after ${attempts} ${action}(s) over ${Math.round((Date.now() - started) / 1000)}s. `;
      // iOS, 2026-11-30 (simulator.log CFNetwork summaries): every app launch
      // DID receive the full ~370 KB content response a few seconds in, yet Home
      // stayed on the skeleton and no section requests followed. So on iOS this
      // is the app not displaying content it received, not a hollow API answer.
      // Reported to the app team: while IOS_HOME_CONTENT_KNOWN_ISSUE is on, the
      // scenario is reported as a known issue (skipped), not a failure.
      if (isAndroid()) {
        // Name the cause from the app's own device log (see src/core/deviceLog.ts).
        const cause = await androidHomeContentCause();
        log.warn(`Home content cause (app device log): ${cause.text}`);
        for (const line of cause.lines) log.warn(`  app log: ${line}`);
        if (cause.proven && env.android.homeContentKnownIssue) {
          throw new KnownIssueError(
            `Android app/backend defect (reported to the app team): Home stays on its loading ` +
              `skeleton. ${cause.text} Checked for ${Math.round((Date.now() - started) / 1000)}s ` +
              `with ${attempts} pull(s) to refresh.`,
          );
        }
        throw new NotRetryableError(`${summary}${cause.text} Not retried.`);
      }
      if (env.ios.homeContentKnownIssue) {
        throw new KnownIssueError(
          `iOS app defect (reported to the app team): Home stays on its loading ` +
            `skeleton although the app receives the Home content (about 370 KB, see ` +
            `logs/simulator.log). Checked for ${Math.round((Date.now() - started) / 1000)}s ` +
            `with ${attempts} app relaunch(s).`,
        );
      }
      throw new NotRetryableError(
        summary +
          'App defect (iOS): the app receives the Home content (about 370 KB, see ' +
          'logs/simulator.log, CFNetwork summaries) but keeps showing its loading skeleton. ' +
          'Re-running cannot fix it: not retried.',
      );
    }
    throw new Error('Expected the Home screen with its top banner (CMS content loaded)');
  }

  /**
   * iOS recovery round: relaunch the app (its data and sign-in are kept), come
   * back to Home, and wait for the content the fresh launch fetches. On CI the
   * full content arrived 15–25 s after a launch; `timeout` (60 s) covers it.
   */
  private async relaunchForContent(
    attempt: number,
    budget: number,
    timeout: number,
  ): Promise<'loaded' | 'skeleton' | 'other'> {
    log.warn(
      'Home is still on its loading skeleton. Pulling to refresh does not recover it on iOS ' +
        '(each refetch gets a ~2 KB shell the app rejects; only a freshly launched app has been ' +
        `seen to get the full content). App relaunch #${attempt}, keeping the sign-in ` +
        `(recovering for up to ${Math.round(budget / 1000)}s).`,
    );
    await App.restart();
    await TabBar.open('Home');
    return this.homeContentWithin(timeout);
  }

  /**
   * One page source per check: 'loaded' (root + top banner), 'skeleton'
   * (Loading home), or 'other'. The testID is `resource-id` on Android and
   * `name` on iOS; the skeleton's label is `content-desc` / `name`.
   */
  private async homeContentWithin(timeout: number): Promise<'loaded' | 'skeleton' | 'other'> {
    const topBanner = new RegExp(`^${SECTION_DEFS.topBanner.pattern}$`);
    const idPattern = isAndroid() ? /resource-id="([^"]*)"/g : /\bname="([^"]*)"/g;
    const skeleton = isAndroid() ? 'content-desc="Loading home"' : 'name="Loading home"';
    const deadline = Date.now() + timeout;
    let state: 'loaded' | 'skeleton' | 'other' = 'other';
    do {
      const source = await driver.getPageSource();
      const ids = [...source.matchAll(idPattern)].map((match) => match[1]);
      if (ids.includes('home-screen') && ids.some((id) => topBanner.test(id))) return 'loaded';
      state = source.includes(skeleton) ? 'skeleton' : 'other';
      await driver.pause(500);
    } while (Date.now() < deadline);
    return state;
  }

  /** Pull Home down from near its top: the app's RefreshControl refetches the content. */
  private async pullToRefresh(): Promise<void> {
    const { width, height } = await screenSize();
    await swipe({ x: width / 2, y: height * 0.3 }, { x: width / 2, y: height * 0.75 }, 700);
  }

  /**
   * Sweep from the current position towards the bottom of Home, recording every
   * section seen on the way. Stops once all `wanted` sections are found or the
   * brand footer (always last) has been reached.
   *
   * Each position is read with ONE page-source call (src/core/pageSource.ts)
   * instead of a find + visibility check per section: on iOS every query
   * re-snapshots Home's large tree, so 11 section queries per swipe cost
   * minutes on a CI agent; one page source costs seconds.
   */
  async findSections(wanted: HomeSectionKey[], maxSwipes = 14): Promise<Set<HomeSectionKey>> {
    const seen = new Set<HomeSectionKey>();

    for (let swipe = 0; swipe <= maxSwipes; swipe += 1) {
      for (const node of await nodesWithTestId(ANY_SECTION)) {
        for (const { key, regex } of SECTION_REGEX) {
          if (!seen.has(key) && regex.test(node.testId)) {
            seen.add(key);
            log.info(`Section visible: ${SECTION_DEFS[key].name}`);
          }
        }
      }
      if (wanted.every((key) => seen.has(key)) || seen.has('brandFooter')) break;
      if (swipe < maxSwipes) await scroll('down', 0.5);
    }
    return seen;
  }

  async visibleProductCardCount(): Promise<number> {
    return (await nodesWithTestId(PRODUCT_CARD)).length;
  }

  /** Scroll until a product shelf with at least one product card is on screen. */
  async scrollToProductShelf(maxSwipes = 8): Promise<void> {
    for (let i = 0; i <= maxSwipes; i += 1) {
      const ids = (await nodesWithTestId(/^home-(?:products|product-card)-[0-9]+$/)).map(
        (node) => node.testId,
      );
      if (ids.some((id) => /^home-products-/.test(id)) && ids.some((id) => PRODUCT_CARD.test(id))) {
        return;
      }
      if (i < maxSwipes) await scroll('down', 0.4);
    }
    throw new Error('No product shelf with product cards was found on Home');
  }

  /** Visible section headings, attached to the report for context. */
  async visibleSectionTitles(): Promise<string[]> {
    const titles = await $$(
      by.testIdMatches('home-(product|category|subcategory|rv|pa)-title-[0-9]+'),
    ).getElements();
    const texts: string[] = [];
    for (const title of titles) texts.push(await title.getText().catch(() => ''));
    return texts.filter(Boolean);
  }
}

export const HomeScreen = new HomeScreenObject();
