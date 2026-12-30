import { expect, test, type Page } from '@playwright/test';
import { advanceSoakClock } from '../../src/clock.js';

// Playwright's own side of a context, faked, so that each part the merge relies on
// can be taken away or changed. tests/soak/clock-scripts.spec.ts uses a real browser.

interface LogEntry { type: string; time: number; param: number }

class FakeScript {
  source: string;
  dispose?: () => Promise<void>;

  constructor(owner: { initScripts: FakeScript[] }, source: string) {
    this.source = `(() => {\n      ${source}\n    })();`;
    this.dispose = async () => {
      owner.initScripts = owner.initScripts.filter((script) => script !== this);
    };
  }
}

function fakeContext() {
  const pages = [{ initScripts: [] as FakeScript[] }];
  const clock = { _initScripts: [] as FakeScript[] };
  const server = {
    initScripts: [] as FakeScript[],
    clock,
    pages: () => pages,
    possiblyUninitializedPages: () => pages,
    addInitScript: async (_progress: unknown, source: string) => {
      const script = new FakeScript(server, source);
      server.initScripts.push(script);
      return script;
    },
  };
  const call = async (type: string, value: number): Promise<void> => {
    clock._initScripts.push(
      await server.addInitScript(null, `globalThis.__pwClock.controller.log('${type}', ${Date.now()}, ${value})`),
    );
  };
  const context = { _connection: { toImpl: (): unknown => server } };
  const page = {
    context: () => context,
    clock: { runFor: (ms: number) => call('runFor', ms) },
  } as unknown as Page;

  return {
    page,
    context,
    server,
    pages,
    call,
    advance: async (passes: number, ms = 18_000) => {
      for (let i = 0; i < passes; i++) await advanceSoakClock(page, ms);
    },
    /** What a new document's clock would have logged once these scripts have all run. */
    log: (scripts = server.initScripts): string[] => {
      const _log: LogEntry[] = [];
      const controller = {
        _log,
        log: (type: string, time: number, param: number) => _log.push({ type, time, param }),
      };
      for (const { source } of scripts) new Function('globalThis', source)({ __pwClock: { controller } });
      return _log.map((entry) => `${entry.type} ${entry.param}`);
    },
  };
}

// These passes take no time at all, and a real one always takes a few ms.
const realNow = Date.now;
test.beforeEach(() => {
  let now = realNow();
  Date.now = () => now++;
});
test.afterEach(() => {
  Date.now = realNow;
});

/** Adds up runs of `runFor`, which is all a new document does with them. */
function summed(log: string[]): string[] {
  const out: string[] = [];
  for (const entry of log) {
    const [type, ms] = entry.split(' ');
    const last = out.at(-1)?.split(' ');
    if (type === 'runFor' && last?.[0] === 'runFor') out[out.length - 1] = `runFor ${Number(last[1]) + Number(ms)}`;
    else out.push(entry);
  }
  return out;
}

test('a default run leaves every script Playwright added where it was', async () => {
  const { advance, server } = fakeContext();
  await advance(200);
  expect(server.initScripts).toHaveLength(200);
});

test('a long run keeps the scripts few and the total right', async () => {
  const { advance, server, log } = fakeContext();
  await advance(1_000);
  expect(server.initScripts.length).toBeLessThan(60);
  expect(summed(log())).toEqual([`runFor ${1_000 * 18_000}`]);
  // Playwright disposes its own list when it reuses a context, so the merged one has to be on it.
  expect(new Set(server.clock._initScripts)).toEqual(new Set(server.initScripts));
});

test("the flow's own runFor() calls are merged too", async () => {
  const { advance, page, server, log } = fakeContext();
  for (let i = 0; i < 400; i++) {
    await page.clock.runFor(500);
    await advance(1);
  }
  expect(server.initScripts.length).toBeLessThan(110);
  expect(summed(log())).toEqual([`runFor ${400 * 18_500}`]);
});

for (const type of ['setSystemTime', 'setFixedTime', 'pauseAt', 'resume', 'fastForward', 'install']) {
  test(`nothing is merged across ${type}()`, async () => {
    const { advance, call, log } = fakeContext();
    await advance(230);
    await call(type, 42);
    await advance(230);
    expect(summed(log())).toEqual([`runFor ${230 * 18_000}`, `${type} 42`, `runFor ${230 * 18_000}`]);
  });
}

test('nothing is merged across a script the test added to the context', async () => {
  const { advance, server, log } = fakeContext();
  await advance(230);
  const own = await server.addInitScript(null, "globalThis.__pwClock.controller.log('own', 0, 0)");
  await advance(230);
  expect(server.initScripts).toContain(own);
  expect(summed(log())).toEqual([`runFor ${230 * 18_000}`, 'own 0', `runFor ${230 * 18_000}`]);
});

test('a script the test adds to a page starts the merging again from there', async () => {
  const { advance, server, pages } = fakeContext();
  await advance(260);
  const before = [...server.initScripts];
  // It isn't in the context's list, so where it falls among those has to be worked out.
  pages[0]!.initScripts.push(new FakeScript(server, 'Date.now()'));
  await advance(300);
  expect(server.initScripts.slice(0, before.length)).toEqual(before);
  expect(server.initScripts.length).toBeLessThan(before.length + 110);
});

test('a document that starts halfway through the swap counts the time once', async () => {
  const { advance, server, log } = fakeContext();
  const seen: string[][] = [];
  const add = server.addInitScript;
  server.addInitScript = async (progress, source) => {
    const script = await add(progress, source);
    if (source.includes('merged')) seen.push(summed(log()));
    return script;
  };
  await advance(300);
  expect(seen).toEqual([[`runFor ${249 * 18_000}`], [`runFor ${299 * 18_000}`]]);
});

test('waits for a page that is still opening', async () => {
  const { advance, server, pages } = fakeContext();
  server.pages = () => [];
  await advance(260);
  expect(server.initScripts).toHaveLength(260);
  server.pages = () => pages;
  await advance(40);
  expect(server.initScripts.length).toBeLessThan(10);
});

test.describe('falls back to leaving the scripts alone', () => {
  type Fake = ReturnType<typeof fakeContext>;
  const cases: Record<string, (fake: Fake) => void> = {
    'when the browser is remote': ({ context }) => { delete (context._connection as { toImpl?: unknown }).toImpl; },
    'when there is no connection to look at': ({ context }) => { delete (context as { _connection?: object })._connection; },
    "when Playwright doesn't know the context": ({ context }) => { context._connection.toImpl = () => undefined; },
    'when the lookup throws': ({ context }) => {
      context._connection.toImpl = () => { throw new Error('gone'); };
    },
    'when a script cannot be disposed': ({ server }) => {
      const add = server.addInitScript;
      server.addInitScript = async (progress, source) => {
        const script = await add(progress, source);
        delete script.dispose;
        return script;
      };
    },
    'when a script is written differently': ({ server }) => {
      const add = server.addInitScript;
      server.addInitScript = (progress, source) => add(progress, `${source}; void 0`);
    },
    "when Playwright can't list its pages": ({ server }) => {
      Object.defineProperty(server, 'possiblyUninitializedPages', { value: undefined });
    },
    "when the clock's own list is missing": ({ server }) => { server.clock = {} as never; },
    'when adding a script takes different arguments': ({ server }) => {
      const add = server.addInitScript;
      server.addInitScript = (progress, source) => add(progress, progress ? String(progress) : source);
    },
    'when the replacement cannot be added': ({ server }) => {
      const add = server.addInitScript;
      server.addInitScript = async (progress, source) => {
        if (source.includes('merged')) throw new Error('Target closed');
        return add(progress, source);
      };
    },
  };

  for (const [name, change] of Object.entries(cases)) {
    test(name, async () => {
      const fake = fakeContext();
      change(fake);
      await fake.advance(300);
      expect(fake.server.initScripts).toHaveLength(300);
      expect(summed(fake.log())).toEqual([`runFor ${300 * 18_000}`]);
    });
  }
});
