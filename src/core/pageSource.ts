/**
 * Read many elements in ONE round-trip by parsing the page source.
 *
 * Querying N elements one by one costs ~3N device calls (find, isDisplayed,
 * getAttribute…); for long virtualised lists that dominates a test's run time.
 * The page source returns the whole on-screen tree in a single call, which is
 * then filtered locally. Use it for read-only scans; interact with the element
 * afterwards through its testID.
 */
import { driver } from '@wdio/globals';
import { isAndroid } from './platform';

export interface SourceNode {
  /** React Native testID (Android resource-id, iOS name). */
  testId: string;
  /** Accessibility label (Android content-desc, iOS label). */
  label: string;
}

const decode = (value: string): string =>
  value
    .replace(/&#10;/g, '\n')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

const attribute = (tag: string, name: string): string | undefined => {
  const match = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
  return match ? decode(match[1]) : undefined;
};

/** All on-screen nodes whose testID matches `pattern` (a JS RegExp, full match). */
export async function nodesWithTestId(pattern: RegExp): Promise<SourceNode[]> {
  const source = await driver.getPageSource();
  const idAttr = isAndroid() ? 'resource-id' : 'name';
  const labelAttr = isAndroid() ? 'content-desc' : 'label';
  const nodes: SourceNode[] = [];
  const tags = source.match(/<[A-Za-z][^>]*>/g) ?? [];
  const screen = isAndroid() ? undefined : appFrame(tags);

  for (const tag of tags) {
    const testId = attribute(tag, idAttr);
    if (!testId || !pattern.test(testId)) continue;
    // Android only lists on-screen nodes; iOS lists everything and flags it.
    if (screen && !onScreenIos(tag, screen)) continue;
    nodes.push({ testId, label: attribute(tag, labelAttr) ?? '' });
  }
  return nodes;
}

/**
 * Android only: like `nodesWithTestId`, but a matching node whose own label
 * does not match `labelPattern` takes the label of its first DESCENDANT that
 * does. For containers made `accessible={false}` (no content-desc of their
 * own) whose readable label sits on a child — e.g. the app's wishlist card
 * since 2026-11-05 (WishlistListCard: the card is silent for screen readers,
 * its title carries "<name>, N items").
 */
export async function androidNodesWithInnerLabel(
  pattern: RegExp,
  labelPattern: RegExp,
): Promise<SourceNode[]> {
  return nodesWithInnerLabelIn(await driver.getPageSource(), pattern, labelPattern);
}

/** The parsing behind androidNodesWithInnerLabel (exported for offline checks). */
export function nodesWithInnerLabelIn(
  source: string,
  pattern: RegExp,
  labelPattern: RegExp,
): SourceNode[] {
  const nodes: SourceNode[] = [];
  // Matching containers still waiting for a label, with the depth of their children.
  const open: { node: SourceNode; depth: number }[] = [];
  let depth = 0;
  for (const tag of source.match(/<\/?[A-Za-z][^>]*>/g) ?? []) {
    if (tag.startsWith('</')) {
      depth -= 1;
      while (open.length && open[open.length - 1].depth > depth) open.pop();
      continue;
    }
    const selfClosing = tag.endsWith('/>');
    const label = attribute(tag, 'content-desc') ?? '';
    if (open.length && labelPattern.test(label)) {
      for (const container of open) container.node.label = label;
      open.length = 0;
    }
    const testId = attribute(tag, 'resource-id');
    if (testId && pattern.test(testId)) {
      const node = { testId, label };
      nodes.push(node);
      if (!labelPattern.test(label) && !selfClosing) open.push({ node, depth: depth + 1 });
    }
    if (!selfClosing) depth += 1;
  }
  return nodes;
}

interface Frame {
  width: number;
  height: number;
}

const num = (tag: string, name: string) => Number(attribute(tag, name) ?? NaN);

/** Window size from the root XCUIElementTypeApplication node. */
function appFrame(tags: string[]): Frame {
  const app = tags.find((t) => t.startsWith('<XCUIElementTypeApplication'));
  return app
    ? { width: num(app, 'width'), height: num(app, 'height') }
    : { width: Infinity, height: Infinity };
}

/**
 * Same rule as `isShown` in elements.ts.
 *
 * Sessions exclude `visible` from the page source (it is the costly part —
 * see App.configureSession), so normally the frame decides: on screen = a
 * non-empty frame overlapping the window. Scrolled-away content has an
 * off-window frame. If `visible` is present after all: trust "true", and
 * trust "false" only for accessibility elements (non-accessible nodes are
 * always reported visible="false", even on screen).
 */
function onScreenIos(tag: string, screen: Frame): boolean {
  const visible = attribute(tag, 'visible');
  if (visible === 'true') return true;
  if (visible === 'false' && attribute(tag, 'accessible') !== 'false') return false;
  const [x, y, w, h] = ['x', 'y', 'width', 'height'].map((n) => num(tag, n));
  return w > 0 && h > 0 && x < screen.width && y < screen.height && x + w > 0 && y + h > 0;
}
