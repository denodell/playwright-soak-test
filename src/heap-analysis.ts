import {
  ANONYMOUS,
  detachedClassOf,
  HeapSnapshot,
  ROOT_NODE,
  type RetainerStep,
} from './heap-snapshot.js';
import type {
  SoakDetachedClass,
  SoakDiagnosis,
  SoakGrowth,
  SoakRetainerHop,
} from './types.js';

// More than the three the report prints, because one leak spans several classes.
const RETAINER_PATHS = 12;

const GROWTH_NAMES = 5;

/** A growth of one is too easy to hit by chance. */
const GROWTH_FLOOR = 2;

// Where `page.clock` keeps pending timers. Breaks if Playwright renames it.
const CLOCK_ANCHOR = '__pwClock';

/** Display text only. The report finds timer hops by their `kind`. */
const PENDING_TIMER = 'a pending timer';

// Keeps a closure and a constructor that share a name apart while they're counted.
const CLOSURE = 'closure ';

/** The name to count a node under, or null for V8's own objects, which come and go. */
export function growthNameOf(snapshot: HeapSnapshot, node: number): string | null {
  const type = snapshot.nodeType(node);
  const name = snapshot.nodeName(node);

  if (type === 'closure') return `${CLOSURE}${name || ANONYMOUS}`;
  if (type !== 'object') return null;
  if (!name || name.startsWith('system /') || name.startsWith('(')) return null;
  if (detachedClassOf(snapshot, node) !== null) return null;

  return name;
}

interface NameCounts {
  detached: Map<string, number>;
  growth: Map<string, number>;
  detachedNodes: number[];
}

/** What the diff needs from the baseline, so the snapshot itself can be dropped. */
export interface BaselineDigest extends Omit<NameCounts, 'detachedNodes'> {
  chains: ChainTree;
  held: HeldByChain;
}

function countNames(snapshot: HeapSnapshot): NameCounts {
  const detached = new Map<string, number>();
  const growth = new Map<string, number>();
  const detachedNodes: number[] = [];

  for (let node = 0; node < snapshot.nodeCount; node++) {
    const className = detachedClassOf(snapshot, node);
    if (className !== null) {
      detached.set(className, (detached.get(className) ?? 0) + 1);
      detachedNodes.push(node);
      continue;
    }
    const name = growthNameOf(snapshot, node);
    if (name !== null) growth.set(name, (growth.get(name) ?? 0) + 1);
  }

  return { detached, growth, detachedNodes };
}

export function digestBaseline(baseline: HeapSnapshot): BaselineDigest {
  const { detached, growth, detachedNodes } = countNames(baseline);
  const chains = new ChainTree();
  // Most pages have nothing detached at the baseline, and so no chains to follow.
  const held = detachedNodes.length
    ? countByChain(baseline, detachedNodes, chains, 'baseline')
    : new Map();
  return { detached, growth, chains, held };
}

// Blink puts these between every listener and its callback. `EventListener` stays,
// since it shows the reference came from a listener.
const PLUMBING = new Set(['InternalNode', 'V8EventListener', 'Detached InternalNode']);

// Chrome 158 names Blink's objects after their C++ classes. Older versions said `InternalNode`.
const CPP_NAME = /^(?:blink|cppgc|WTF|std|v8)::/;

const CPP_PLUMBING = new Set(['EventTargetData', 'RegisteredEventListener', 'EventListenerMap']);

/** `blink::HeapVectorBacking<blink::Member<…>>` becomes `HeapVectorBacking`. */
function cppClassName(name: string): string {
  return name.replace(/<.*$/s, '').replace(/^(?:[^<:]+::)+/, '');
}

function isCppPlumbing(name: string): boolean {
  if (!CPP_NAME.test(name)) return false;
  if (!name.startsWith('blink::')) return true;
  const className = cppClassName(name);
  return CPP_PLUMBING.has(className) || /^(?:Basic)?Heap[A-Z]/.test(className);
}

/** Contexts, backing stores and root buckets. They collapse and pass their edge name up. */
function isBookkeeping(snapshot: HeapSnapshot, node: number): boolean {
  if (node === ROOT_NODE) return true;
  const type = snapshot.nodeType(node);
  if (type === 'hidden' || type === 'synthetic') return true;
  const name = snapshot.nodeName(node);
  if (PLUMBING.has(name)) return true;
  if (type === 'native' && isCppPlumbing(name)) return true;
  return name === '' || name.startsWith('system /') || name.startsWith('(');
}

// `Window / https://…`, or `Window [JSGlobalObject] / https://…` in Chrome 158.
const WINDOW = /^Window(?: \[JSGlobal(?:Object|Proxy)\])? \/ /;

function isWindow(snapshot: HeapSnapshot, node: number): boolean {
  const type = snapshot.nodeType(node);
  return (type === 'native' || type === 'object') && WINDOW.test(snapshot.nodeName(node));
}

/** DevTools' rooted grouping node for detached wrappers, the shortest way back from all of them. */
function isDetachedGrouping(snapshot: HeapSnapshot, node: number): boolean {
  const name = snapshot.nodeName(node);
  return name.startsWith('Detached DOM tree') || name.startsWith('(Detached');
}

// Kept, in this order, when an element's markup is trimmed. The rest, like `style`, is noise.
const KEPT_ATTRIBUTES = ['id', 'role', 'data-testid', 'aria-label', 'name'];

const MAX_ATTRIBUTE = 30;

/** `<div class="a b c" id="x" style="…">` becomes `<div id="x" class="a …">`. */
export function shortElementName(name: string): string {
  const markup = /^<([a-zA-Z][\w-]*)([^>]*)>$/.exec(name);
  if (!markup) return name;
  const attributes = new Map<string, string>();
  for (const [, key, value] of markup[2]!.matchAll(/([\w:.-]+)="([^"]*)"/g)) {
    attributes.set(key!, value!);
  }

  const clip = (value: string): string =>
    value.length > MAX_ATTRIBUTE ? `${value.slice(0, MAX_ATTRIBUTE - 1)}\u2026` : value;
  const kept = KEPT_ATTRIBUTES.filter((key) => attributes.has(key)).map(
    (key) => `${key}="${clip(attributes.get(key)!)}"`,
  );
  const classes = attributes.get('class')?.split(/\s+/).filter(Boolean) ?? [];
  if (classes.length) {
    kept.push(`class="${clip(classes[0]!)}${classes.length > 1 ? ' \u2026' : ''}"`);
  }

  return kept.length ? `<${markup[1]} ${kept.join(' ')}>` : `<${markup[1]}>`;
}

// Parts of the page itself, which Chrome also reports as its own objects.
const PAGE_NODES = new Set([
  'Text', 'Comment', 'HTMLDocument', 'Document', 'ShadowRoot', 'DocumentFragment', 'Window',
  'EventListener',
]);

/** One of Chrome's own objects, like `StyleEngine`, and not an element or anything of yours. */
function isChromeObject(snapshot: HeapSnapshot, node: number, name: string): boolean {
  return snapshot.nodeType(node) === 'native' && !name.startsWith('<') && !PAGE_NODES.has(name);
}

function describeNode(snapshot: HeapSnapshot, node: number): string {
  const type = snapshot.nodeType(node);
  const name = snapshot.nodeName(node);
  if (type === 'closure') return name || ANONYMOUS;
  if (type === 'native' && CPP_NAME.test(name)) return cppClassName(name);
  const short = name
    .replace(/ \/ \w+:\/\/\S*$/, '')
    .replace(/^Window \[JSGlobal(?:Object|Proxy)\]$/, 'Window');
  return shortElementName(short) || `(${type})`;
}

/** Root first. Collapsed hops pass their edge name up, so a closure keeps its variable's name. */
export function buildRetainerPath(
  snapshot: HeapSnapshot,
  steps: RetainerStep[],
): SoakRetainerHop[] {
  const kept: SoakRetainerHop[] = [];
  let carried: RetainerStep['edge'] = null;
  let previous = '';
  let keptClosure = false;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    const closure = snapshot.nodeType(step.node) === 'closure';
    // An unnamed function further up is usually a framework's, but the one nearest
    // the leaked object is often your callback with its name taken out by a bundler.
    const nearestFunction = closure && !keptClosure;
    if (i > 0 && !nearestFunction && isBookkeeping(snapshot, step.node)) {
      carried ??= step.edge;
      continue;
    }

    const name = describeNode(snapshot, step.node);
    const kind = closure ? 'closure' : isChromeObject(snapshot, step.node, name) ? 'browser' : null;
    // A DOM wrapper and the JS object behind it share a name, so the chain would
    // otherwise read `Window, Window`.
    const key = `${closure}:${name}`;
    if (key === previous) {
      carried = null;
      continue;
    }

    const edge = namedEdge(snapshot, step.node, carried ?? step.edge);
    const location = closure && name === ANONYMOUS ? snapshot.nodeLocation(step.node) : null;
    kept.push({
      node: name,
      ...(kind ? { kind } : {}),
      ...(edge ? { edge } : {}),
      ...(location ? { location } : {}),
    });
    previous = key;
    carried = null;
    keptClosure ||= closure;
  }

  const hops = kept.reverse();
  // The clock is found by its property name, so it's folded before `Object` hops add to that name.
  return dropAnonymous(collapseClock(dropModuleWrapper(hops)));
}

/**
 * Drops hops through unnamed object literals, which print as `Object`. The slot
 * they held the next hop in joins the name above, so `store` then `items` reads
 * `store.items`.
 */
function dropAnonymous(hops: SoakRetainerHop[]): SoakRetainerHop[] {
  const out: SoakRetainerHop[] = [];
  hops.forEach((hop, i) => {
    if (hop.node !== 'Object' || hop.kind || i === hops.length - 1) {
      out.push(hop);
      return;
    }
    const previous = out.at(-1);
    if (!previous?.edge || !hop.edge) return;
    const slot = hop.edge.type === 'element' ? `[${hop.edge.name}]` : `.${hop.edge.name}`;
    out[out.length - 1] = {
      ...previous,
      edge: { type: previous.edge.type, name: `${previous.edge.name}${slot}` },
    };
  });
  return out;
}

/** Drops the namespace object and module scope a code-split chunk adds. */
function dropModuleWrapper(hops: SoakRetainerHop[]): SoakRetainerHop[] {
  const out: SoakRetainerHop[] = [];

  for (let i = 0; i < hops.length; i++) {
    const hop = hops[i]!;
    if (hop.node !== 'Module' || hop.kind) {
      out.push(hop);
      continue;
    }

    // A `Generator` on its own can be a suspended async function worth seeing,
    // so only the one a module holds goes with it.
    let end = i;
    const next = hops[end + 1];
    if (next?.node === 'Generator' && !next.kind) end++;

    const carried = hops[end]!.edge;
    const previous = out.pop();
    if (previous) {
      const { edge: _, ...rest } = previous;
      out.push(carried ? { ...rest, edge: carried } : rest);
    }
    i = end;
  }

  return out;
}

/** Folds the injected clock into one hop, stopping at your own callback. */
function collapseClock(hops: SoakRetainerHop[]): SoakRetainerHop[] {
  const start = hops.findIndex((h) => h.edge?.name === CLOCK_ANCHOR);
  if (start < 0) return hops;

  let end = start;
  while (end + 1 < hops.length && !isAppCode(hops[end + 1]!)) end++;

  const last = hops[end]!;
  const timer: SoakRetainerHop = {
    node: PENDING_TIMER, kind: 'timer', ...(last.edge ? { edge: last.edge } : {}),
  };
  return [...hops.slice(0, start), timer, ...hops.slice(end + 1)];
}

function isAppCode(hop: SoakRetainerHop): boolean {
  return hop.kind === 'closure' || hop.node.startsWith('<');
}

/** Keeps the edge only when its name is something you would find in your source. */
function namedEdge(
  snapshot: HeapSnapshot,
  holder: number,
  edge: RetainerStep['edge'],
): SoakRetainerHop['edge'] {
  if (!edge) return undefined;
  if (edge.type === 'element') {
    // Between two DOM nodes the index is Blink's tree order, not anything your code wrote.
    if (snapshot.nodeType(holder) === 'native') return undefined;
    return { type: 'element', name: edge.name };
  }
  if (edge.type === 'property' || edge.type === 'shortcut') {
    // Chrome's own symbol-keyed slots, like `<symbol Window#DocumentCachedAccessor>`.
    if (edge.name.startsWith('<symbol')) return undefined;
    return { type: 'property', name: edge.name };
  }
  if (edge.type === 'context') return { type: 'context', name: edge.name };
  return undefined;
}

/** Nodes of one class that share a chain. */
interface Held {
  count: number;
  /** The one nearest the root, to stand for the rest. */
  node: number;
}

/** Detached class, then the chain's id in the tree. */
type HeldByChain = Map<string, Map<number, Held>>;

const NO_HOLDER = 'unreachable';

/**
 * Every chain that ends on a detached node, as one tree with the window at the top.
 * Both snapshots go in the same tree, so what grew can be read off any branch. Object
 * ids can't do this job, because the browser forgets them between the two snapshots.
 */
class ChainTree {
  /** Each branch's parent. Always a lower number than the branch itself, and 0 is the top. */
  readonly parents: number[] = [0];
  private readonly ids = new Map<string, number>();

  has(parent: number, label: string): boolean {
    return this.ids.has(`${parent} ${label}`);
  }

  branch(parent: number, label: string): number {
    const key = `${parent} ${label}`;
    let id = this.ids.get(key);
    if (id === undefined) {
      id = this.parents.length;
      this.ids.set(key, id);
      this.parents.push(parent);
    }
    return id;
  }
}

/** Where a node's chain has got to in the tree. */
interface Place {
  id: number;
  /** The last step added, so a linked list doesn't go one deeper for every item in it. */
  label: string;
  /** The names passed up by steps that don't show in a chain, like a closure's variable. */
  carried: string;
}

const TOP: Place = { id: 0, label: '', carried: '' };

/** The part of an edge that says where in your code it is, or nothing. */
function edgeLabel(snapshot: HeapSnapshot, holder: number, edge: number): string {
  const named = namedEdge(snapshot, holder, {
    type: snapshot.edgeTypeOf(edge), name: snapshot.edgeName(edge),
  });
  return named ? `.${named.name}` : '';
}

function nodeLabel(snapshot: HeapSnapshot, node: number): string {
  const name = describeNode(snapshot, node);
  if (snapshot.nodeType(node) !== 'closure') return name;
  // Two functions often share a name, or have none.
  const at = snapshot.nodeLocation(node);
  return at ? `${name}() ${at.url}:${at.line}:${at.column}` : `${name}()`;
}

const withoutNumbers = (label: string): string => label.replace(/\d+/g, '#');

/** Counts the detached nodes at the end of each chain, adding the chains to the tree. */
function countByChain(
  snapshot: HeapSnapshot,
  detachedNodes: number[],
  chains: ChainTree,
  which: 'baseline' | 'after',
): HeldByChain {
  const { holder, viaEdge, found } = snapshot.reachAll(detachedNodes, {
    startAt: (node) => isWindow(snapshot, node),
    // The same order of preference as the attempts in `pathForNode`.
    rank: (node) =>
      isDetachedGrouping(snapshot, node) ? 2 : snapshot.nodeType(node) === 'synthetic' ? 1 : 0,
  });

  const places = new Map<number, Place>();
  // The same markup comes up once per row or per pass, and shortening it is the slow part.
  const labels = new Map<string, string>();

  const labelOf = (node: number): string => {
    if (snapshot.nodeType(node) !== 'native') return nodeLabel(snapshot, node);
    const name = snapshot.nodeName(node);
    let label = labels.get(name);
    if (label === undefined) labels.set(name, (label = nodeLabel(snapshot, node)));
    return label;
  };

  const step = (from: Place, node: number, isLeaf: boolean): Place => {
    const starts = holder[node] === node;
    const edge = starts ? '' : edgeLabel(snapshot, holder[node]!, viaEdge[node]!);
    const carried = from.carried + edge;
    // An unnamed function has a location to tell it apart by, so it isn't skipped.
    const skipped = isBookkeeping(snapshot, node) && snapshot.nodeType(node) !== 'closure';
    if (skipped && !isLeaf) return { ...from, carried };

    const name = labelOf(node);
    const label = `${carried} ${name}`;
    if (label === from.label) return { ...from, carried: '' };
    // Chains that only differ by a number, like `rows[7]` and `rows[8]`, are counted
    // together first. One leak would otherwise look like many that each grew by one.
    const alike = withoutNumbers(label);
    // So are ones that weren't there at the baseline, like `views.x7f` and `views.k2q`,
    // since an app that makes up its own keys never uses the same one twice.
    const known = which === 'baseline' || chains.has(from.id, alike);
    const parent = known ? from.id : chains.branch(from.id, `new ${withoutNumbers(name)}`);
    const branch = chains.branch(parent, alike);
    return { id: alike === label ? branch : chains.branch(branch, label), label, carried: '' };
  };

  const placeOf = (node: number): Place => {
    const pending: number[] = [];
    let at = node;
    let place = places.get(at);
    while (!place) {
      pending.push(at);
      if (holder[at] === at) place = TOP;
      else place = places.get((at = holder[at]!));
    }
    while (pending.length) {
      const next = pending.pop()!;
      place = step(place, next, false);
      places.set(next, place);
    }
    return place;
  };

  const held: HeldByChain = new Map();
  const add = (id: number, node: number): void => {
    const className = detachedClassOf(snapshot, node)!;
    let byChain = held.get(className);
    if (!byChain) held.set(className, (byChain = new Map()));
    const same = byChain.get(id);
    if (same) same.count++;
    else byChain.set(id, { count: 1, node });
  };

  for (const node of found) {
    const from = holder[node] === node ? TOP : placeOf(holder[node]!);
    add(step(from, node, true).id, node);
  }
  for (const node of detachedNodes) {
    if (holder[node] === -1) add(chains.branch(0, NO_HOLDER), node);
  }
  return held;
}

/**
 * A node from the chain that grew most, so a cache the page is meant to keep isn't blamed
 * for a leak of the same kind of element. Follows the branch that grew most at each step.
 * A steady leak is in the baseline too, after the warmup, so being new isn't enough to go on.
 */
function fastestGrowing(
  chains: ChainTree,
  before: Map<number, Held> | undefined,
  now: Map<number, Held>,
): number {
  const { parents } = chains;
  const own = new Int32Array(parents.length);
  for (const [id, { count }] of now) own[id]! += count;
  for (const [id, { count }] of before ?? []) own[id]! -= count;

  // Branches come after their parents, so going backwards finishes each one before it's added on.
  const total = own.slice();
  const biggest = new Int32Array(parents.length);
  for (let id = parents.length - 1; id > 0; id--) {
    const parent = parents[id]!;
    total[parent]! += total[id]!;
    const best = biggest[parent]!;
    // `>=`, so of two that grew the same, the one found first wins.
    if (total[id]! > 0 && (!best || total[id]! >= total[best]!)) biggest[parent] = id;
  }

  let pick = 0;
  for (let id = biggest[0]!; id; id = biggest[id]!) {
    if (own[id]! > own[pick]!) pick = id;
  }
  // Only asked about a class that grew, so some branch of it did.
  return now.get(pick)!.node;
}

export function pathForNode(after: HeapSnapshot, node: number): SoakRetainerHop[] {
  // Each attempt bans a shortcut that wins on hop count. The last allows anything.
  const attempts: Array<((holder: number) => boolean) | null> = [
    // V8's root buckets, like `(Global handles)`, usually closer than any route through the page.
    (holder) => isDetachedGrouping(after, holder) || after.nodeType(holder) === 'synthetic',
    (holder) => isDetachedGrouping(after, holder),
    null,
  ];

  // Chrome 158 has no link from the root to the window, so without `stopAt` every
  // chain would start at whatever DevTools or Playwright keeps a handle to.
  const stopAt = (holder: number): boolean => isWindow(after, holder);
  for (const skipRetainer of attempts) {
    const steps = after.retainerPath(node, skipRetainer ? { skipRetainer, stopAt } : { stopAt });
    if (steps) return buildRetainerPath(after, steps);
  }
  return [];
}

/** Both snapshots in memory at once. `diffDigest` is the one the runner uses. */
export function diffSnapshots(
  baseline: HeapSnapshot,
  after: HeapSnapshot,
  options: DiffOptions = {},
): SoakDiagnosis {
  return diffDigest(digestBaseline(baseline), after, options);
}

interface DiffOptions {
  outOfTime?: () => boolean;
  /** The limit `outOfTime` checks, named in the note when it runs out. */
  limit?: string;
}

export function diffDigest(
  before: BaselineDigest,
  after: HeapSnapshot,
  { outOfTime, limit = 'diagnoseTimeout' }: DiffOptions = {},
): SoakDiagnosis {
  const now = countNames(after);

  const detached: SoakDetachedClass[] = [];
  for (const [className, count] of now.detached) {
    const was = before.detached.get(className) ?? 0;
    if (count - was > 0) {
      detached.push({ className, baseline: was, after: count, delta: count - was, retainerPath: [] });
    }
  }
  detached.sort((a, b) => b.delta - a.delta);

  let ranOut = false;
  let held: HeldByChain | null = null;
  for (const entry of detached.slice(0, RETAINER_PATHS)) {
    // Each walk covers the whole graph, so a big snapshot can run out of time partway.
    if (outOfTime?.()) {
      ranOut = true;
      break;
    }
    held ??= countByChain(after, now.detachedNodes, before.chains, 'after');
    const node = fastestGrowing(
      before.chains, before.held.get(entry.className), held.get(entry.className)!,
    );
    entry.retainerPath = pathForNode(after, node);
  }

  const objects: SoakGrowth[] = [];
  for (const [key, count] of now.growth) {
    const delta = count - (before.growth.get(key) ?? 0);
    if (delta < GROWTH_FLOOR) continue;
    objects.push(key.startsWith(CLOSURE)
      ? { name: key.slice(CLOSURE.length), kind: 'closure', delta }
      : { name: key, delta });
  }
  objects.sort((a, b) => b.delta - a.delta);

  return {
    detached,
    objects: objects.slice(0, GROWTH_NAMES),
    ...(ranOut ? { note: `Diagnosis ran past ${limit}, so not every chain was walked.` } : {}),
  };
}
