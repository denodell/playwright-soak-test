import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { installSoakClock } from '../../src/clock.js';
import { measureSoak, runSoak, SoakLeakError } from '../../src/soak.js';
import type { SoakOptions } from '../../src/types.js';
import { FakeCdp, fakePage, fakeTestInfo } from './fakes.js';

// The runner against a fake page, for the cases the browser tests can't set up:
// no `--expose-gc`, no test around the run, and a clock that was never installed.

// A snapshot the parser rejects, so a run gets all the way to reading it and stops there.
const UNREADABLE_SNAPSHOT =
  '{"snapshot":{"meta":{"node_fields":[],"node_types":[[]],"edge_fields":[],"edge_types":[[]]}},'
  + '"nodes":[],"edges":[],"strings":[]}';

const flatPage = (exposeGc = true) => {
  const cdp = new FakeCdp().metrics(() => ({ Nodes: 500, JSEventListeners: 10, JSHeapUsedSize: 1e6 }));
  return fakePage({ cdp, evaluate: async () => exposeGc });
};

test('the clock has to be installed before a run that uses it', async () => {
  const { page, sessionsOpened } = flatPage();
  await expect(runSoak(page, async () => { })).rejects.toThrow(
    'The virtual clock has to be installed before the app loads.',
  );
  // It stops before touching the page.
  expect(sessionsOpened()).toBe(0);
});

test('outside a test the run is labelled generically and nothing is attached', async () => {
  const { page } = flatPage();
  const result = await measureSoak(page, async () => { }, {
    clock: false,
    passes: 4,
    warmup: 2,
    diagnose: 'off',
  });
  expect(result.label).toBe('soak run');
  expect(result.leaking).toBe(false);
  expect(result.clock).toEqual({ enabled: false, advanceMs: 0, virtualElapsedMs: null });
});

test('outside a test, a failing run still gets its diagnosis', async () => {
  let nodes = 500;
  const cdp = new FakeCdp().metrics(() => ({ Nodes: (nodes += 10) }));
  cdp.streams(UNREADABLE_SNAPSHOT);
  const { page } = fakePage({ cdp });
  const result = await measureSoak(page, async () => { }, {
    clock: false,
    passes: 6,
    warmup: 2,
    nodeThreshold: 5,
  });
  expect(result.leaking).toBe(true);
  // With no test, only diagnoseTimeout limits it, and it ran as far as reading the snapshots.
  expect(result.diagnosis?.note).toContain('heap snapshot has no "type" field');
});

test('without --expose-gc it warns once, however many runs there are', async () => {
  const warnings: string[] = [];
  const counts: number[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args.join(' '));
  try {
    for (let i = 0; i < 2; i++) {
      const { page } = flatPage(false);
      const result = await measureSoak(page, async () => { }, {
        clock: false,
        passes: 4,
        warmup: 2,
        diagnose: 'off',
      });
      expect(result.exposeGc).toBe(false);
      counts.push(warnings.length);
    }
  } finally {
    console.warn = original;
  }

  // The worker may have warned before this test, so only the second run is sure to be silent.
  expect(counts[1]).toBe(counts[0]);
  for (const warning of warnings) expect(warning).toContain('launchOptions: soakLaunchOptions');
});

test.describe('readings between the baseline and the last one', () => {
  const PANEL = 203;

  /**
   * A page that keeps `keeps(pass)` nodes for good, and on some passes removes a panel
   * that Chrome only frees after `slow(pass)` collections. Passes count from the baseline.
   */
  function slowToFree(keeps: (pass: number) => number, slow: (pass: number) => number) {
    const WARMUP = 5;
    let pass = -WARMUP;
    let collections = 0;
    let removed: number[] = [];
    const cdp = new FakeCdp().metrics(() => ({ Nodes: 500 + keeps(pass) + PANEL * removed.length }));
    cdp.handlers['HeapProfiler.collectGarbage'] = () => {
      collections++;
      removed = removed.map((left) => left - 1).filter((left) => left > 0);
      return {};
    };
    const { page } = fakePage({ cdp });
    const run = async (options: SoakOptions = {}) => {
      const result = await measureSoak(page, async () => {
        pass++;
        if (pass > 0 && slow(pass)) removed.push(slow(pass));
      }, { clock: false, diagnose: 'off', warmup: WARMUP, ...options });
      const wrong = result.samples.filter((s) => s.nodes !== 500 + keeps(s.pass)).map((s) => s.pass);
      return { result, wrong, collections };
    };
    return run;
  }

  // A mix of one to five collections, the most a reading gets.
  const mixed = (pass: number) => (pass % 3 === 0 ? 1 + (pass % 5) : 0);

  test('are exact on a page whose removed elements need several collections', async () => {
    const clean = await slowToFree(() => 0, mixed)();
    expect(clean.wrong).toEqual([]);
    expect(clean.result.trends.nodes.shape).toBe('flat');

    const leak = await slowToFree((pass) => 40 * Math.max(0, pass), mixed)();
    expect(leak.wrong).toEqual([]);
    expect(leak.result.trends.nodes).toMatchObject({ shape: 'linear', perPass: 40, total: 195 * 40 });
  });

  test('are exact when growth is followed by a panel that is slow to free', async () => {
    // One panel kept for good, then one the same size that needs a second collection.
    // Expecting the latest growth to repeat would take the second for another kept one.
    for (const at of [1, 2, 10, 96]) {
      const run = slowToFree((pass) => (pass >= at ? PANEL : 0), (pass) => (pass > at ? 2 : 0));
      const { result, wrong } = await run();
      expect(wrong).toEqual([]);
      expect(result.trends.nodes).toMatchObject({ shape: 'step', total: PANEL });
    }
  });

  test('are exact when a climb stops on a pass that is slow to free', async () => {
    // Pass 32 is the first reading after it stops. The 280 nodes it would have added by
    // then are enough to hide the panel.
    const run = slowToFree(
      (pass) => 40 * Math.min(25, Math.max(0, pass)),
      (pass) => (pass === 32 ? 2 : 0),
    );
    const { result, wrong } = await run();
    expect(wrong).toEqual([]);
    expect(result.trends.nodes.shape).toBe('settled');
  });

  test('cost one collection each while the counts are steady', async () => {
    // The baseline has 5 and the last reading 2, or 5 on a leak.
    const clean = await slowToFree(() => 0, () => 0)();
    expect(clean.result.samples).toHaveLength(48);
    expect(clean.collections).toBe(5 + 46 + 2);

    // A leak's first two get all 5, because nothing has shown the rate holds yet.
    const leak = await slowToFree((pass) => 40 * Math.max(0, pass), () => 0)();
    expect(leak.collections).toBe(5 + 2 * 5 + 44 + 5);
  });

  test('get as many as gcPasses says when it is set', async () => {
    const steady = () => slowToFree(() => 0, () => 0);
    expect((await steady()({ gcPasses: 2 })).collections).toBe(5 + 47 * 2);
    expect((await steady()({ gcPasses: 1 })).collections).toBe(4 + 47);
    expect((await steady()({ gcPasses: 0 })).collections).toBe(0);

    const leak = slowToFree((pass) => 40 * Math.max(0, pass), () => 0);
    expect((await leak({ gcPasses: 2 })).collections).toBe(5 + 47 * 5);
  });
});

test('a run in a test with no timeout leaves the diagnosis its own limit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soak-runner-'));
  try {
    let nodes = 500;
    const cdp = new FakeCdp().metrics(() => ({ Nodes: (nodes += 10) }));
    cdp.streams(UNREADABLE_SNAPSHOT);
    const { page } = fakePage({ cdp });
    await installSoakClock(page);
    const { testInfo, attached } = fakeTestInfo(dir, { timeout: 0, title: 'grows every pass' });

    const error = await runSoak(page, async () => { }, {
      passes: 6,
      warmup: 2,
      nodeThreshold: 5,
      testInfo,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SoakLeakError);
    const { result } = error as SoakLeakError;
    expect(result.label).toBe('grows every pass');
    expect(result.clock.enabled).toBe(true);
    // The snapshots got as far as parsing, which a test with no timeout never cuts short.
    expect(result.diagnosis?.note).toBe(
      'Diagnosis stopped: [playwright-soak-test] heap snapshot has no "type" field',
    );
    expect(attached.map((a) => a.name)).toEqual(['soak-metrics']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
