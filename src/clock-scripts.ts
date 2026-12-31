import type { BrowserContext, Page } from '@playwright/test';

// Every `page.clock` call leaves a script on the browser context that replays the
// call in each new document, and Playwright never removes one. A run makes at
// least one call a pass, so by pass 10,000 opening a popup takes seconds.
//
// This swaps the ones left by `runFor()` for a single script with their total.
// Playwright still moves the clock itself. Only its leftovers are touched, and
// they're private, so anything unexpected here leaves them exactly as they were.

interface InitScript {
  source: string;
  dispose: () => Promise<void>;
}

/** The parts of Playwright's own context object used here. */
interface ServerContext {
  initScripts: InitScript[];
  clock: { _initScripts: InitScript[] };
  pages: () => ServerPage[];
  possiblyUninitializedPages: () => ServerPage[];
  addInitScript: (
    progress: { race: <T>(work: T) => T },
    source: string,
  ) => Promise<InitScript>;
}

interface ServerPage {
  initScripts: InitScript[];
}

interface MergeState {
  steps: number;
  /** Scripts added to a page rather than the context, as they were at `since`. */
  pageScripts: Set<InitScript> | null;
  since: number;
}

// The default 200 passes never get this far, so they run as if this file weren't here.
const MERGE_AFTER_STEPS = 200;
const MERGE_EVERY_STEPS = 50;

const RUN_FOR =
  /^\(\(\) => \{\s*(\/\* merged \*\/[^\n]*\n\s*)?globalThis\.__pwClock\.controller\.log\('runFor', (\d+), (\d+)\);?\s*\}\)\(\);$/;

const states = new WeakMap<BrowserContext, MergeState>();

/** Call before each clock step, when the page is between a flow and its timers. */
export async function mergeClockScripts(page: Page): Promise<void> {
  try {
    const context = page.context();
    const state = states.get(context) ?? { steps: 0, pageScripts: null, since: 0 };
    states.set(context, state);

    const step = ++state.steps;
    if (step !== 1 && (step <= MERGE_AFTER_STEPS || step % MERGE_EVERY_STEPS !== 0)) return;

    const server = serverContext(context);
    if (server) await merge(server, state);
  } catch { }
}

// Set when Playwright runs in this process, which it does unless the browser is remote.
function serverContext(context: BrowserContext): ServerContext | undefined {
  const { _connection } = context as unknown as {
    _connection?: { toImpl?: (object: unknown) => ServerContext | undefined };
  };
  return _connection?.toImpl?.(context);
}

async function merge(server: ServerContext, state: MergeState): Promise<void> {
  const pages = server.possiblyUninitializedPages();

  // A page's own scripts are in a separate list, so there's no telling which clock
  // calls they come after. Merging across one would change the time it sees, so
  // when there's a new one, only calls made from now on are merged.
  const pageScripts = new Set(pages.flatMap((p) => p.initScripts));
  const known = state.pageScripts;
  if (!known || [...pageScripts].some((script) => !known.has(script))) {
    state.pageScripts = pageScripts;
    state.since = Date.now();
    return;
  }

  // A page that's still opening has its own copy of the list, and could miss the swap.
  if (pages.length !== server.pages().length) return;

  // Back from the newest, up to the first script that isn't a `runFor()`. The order
  // matters around calls like `setSystemTime()`, so nothing moves past one.
  const old: InitScript[] = [];
  let total = 0;
  let newest = 0;
  for (const script of [...server.initScripts].reverse()) {
    const [, merged, time, ms] = RUN_FOR.exec(script.source) ?? [];
    if (Number(time ?? 0) <= state.since || typeof script.dispose !== 'function') break;
    old.push(script);
    newest ||= Number(time);
    total += Number(ms);
    if (merged) break;
  }
  const { clock } = server;
  if (old.length < 2 || !Array.isArray(clock._initScripts)) return;

  // A document can start while both the old scripts and the new one are in place.
  // The new one drops what the old ones logged, so that time isn't counted twice.
  const source =
    '/* merged */ for (const log = globalThis.__pwClock.controller._log;' +
    ` log?.at(-1)?.type === 'runFor' && log.at(-1).time > ${state.since};) log.pop();\n` +
    `globalThis.__pwClock.controller.log('runFor', ${newest}, ${total})`;
  const replacement = await server.addInitScript({ race: (work) => work }, source);
  if (!RUN_FOR.test(replacement.source)) return replacement.dispose();

  // Playwright's own list, which it clears when it reuses a context for another test.
  clock._initScripts = clock._initScripts.filter((script) => !old.includes(script));
  clock._initScripts.push(replacement);

  await Promise.all(old.map((script) => script.dispose()));
}
