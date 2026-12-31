import type { Page } from '@playwright/test';
import { expect, test } from '../../src/index.js';
import type { SoakOptions, SoakResult } from '../../src/index.js';

// Waits that `waitForResponse` can end early, and the ones it can't without changing the
// readings. Transitions, workers and `scheduler.postTask` all keep real time while the
// virtual clock is paused, so each can set off a request after the clock has stopped.

const PASSES = 14;
const WARMUP = 3;
const TIMEOUT_MS = 3_000;
const FEED = '**/api/feed';

test.use({
  soakOptions: {
    passes: PASSES,
    warmup: WARMUP,
    waitForResponse: FEED,
    waitForResponseTimeout: TIMEOUT_MS,
    diagnose: 'off',
  },
});

/**
 * An app that leaks nothing, but holds a listener while a request is on its way. A reading
 * taken too early counts that listener.
 */
async function openApp(page: Page, script: string, serverMs = 0): Promise<void> {
  await page.route('http://app.test/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/') {
      await route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><div id="box" style="transition: opacity .4s">box</div><script>
          let polls = 0;
          async function poll() {
            const held = () => {};
            addEventListener('resize', held);
            try {
              await (await fetch('/api/feed', { cache: 'no-store' })).text();
            } catch { }
            removeEventListener('resize', held);
          }
          function pollAfterFade() {
            box.style.opacity = box.style.opacity === '0' ? '1' : '0';
            box.addEventListener('transitionend', poll, { once: true });
          }
          const pollLate = (delay) => scheduler.postTask(poll, { delay });
          ${script}
        </script>`,
      });
      return;
    }
    // Never answered, so it stays open.
    if (pathname === '/stream') return;
    if (serverMs) await new Promise((resolve) => setTimeout(resolve, serverMs));
    await route.fulfill({ json: [1, 2, 3] });
  });
  await page.goto('http://app.test/');
}

interface Measured {
  result: SoakResult;
  /** Passes that sat out the whole timeout. */
  waitedInFull: number;
}

async function measure(
  soak: { measure(flow: () => Promise<void>, options?: SoakOptions): Promise<SoakResult> },
  options: SoakOptions = {},
  flow: (pass: number) => Promise<void> = async () => { },
): Promise<Measured> {
  const starts: number[] = [];
  const result = await soak.measure(async () => {
    starts.push(Date.now());
    await flow(starts.length);
  }, options);
  starts.push(Date.now());
  const waitedInFull = starts.slice(1).filter((at, i) => at - starts[i]! >= TIMEOUT_MS).length;
  return { result, waitedInFull };
}

function expectClean(result: SoakResult): void {
  expect(result.trends.listeners.total).toBe(0);
  expect(result.trends.nodes.total).toBe(0);
  expect(result.leaking).toBe(false);
}

test('a pass that sends no request moves on, and still counts as a timeout', async ({ page, soak }) => {
  await openApp(page, 'setInterval(poll, 30_000);');
  const { result, waitedInFull } = await measure(soak);
  // 252 seconds of app time has 8 polls in it, so 6 of the 14 passes go without.
  expect(result.responseTimeouts).toBe(6);
  // Those before a key reading, or before the first response.
  expect(waitedInFull).toBeLessThanOrEqual(3);
  expectClean(result);
});

test('requests that never get through end the wait too', async ({ page, soak }) => {
  await openApp(page, 'setInterval(poll, 18_000);');
  const { result, waitedInFull } = await measure(soak, {}, async (pass) => {
    if (pass === WARMUP + 2) await page.route(FEED, (route) => route.abort('connectionfailed'));
  });
  expect(result.responseTimeouts).toBe(PASSES - WARMUP - 1);
  // Only the last pass.
  expect(waitedInFull).toBe(1);
  expectClean(result);
});

test('a response that takes longer than the quiet period is waited for', async ({ page, soak }) => {
  await openApp(page, 'setInterval(poll, 18_000);', 600);
  const { result } = await measure(soak);
  expect(result.responseTimeouts).toBe(0);
  expectClean(result);
});

test('a request that waits for another one first is still waited for', async ({ page, soak }) => {
  await openApp(
    page,
    `setInterval(async () => {
      await (await fetch('/api/token')).text();
      await poll();
    }, 18_000);`,
    400,
  );
  const { result } = await measure(soak, { waitForResponse: /\/api\/feed$/ });
  expect(result.responseTimeouts).toBe(0);
  expectClean(result);
});

test('an EventSource left open does not hold every wait', async ({ page, soak }) => {
  await openApp(page, 'setInterval(poll, 30_000);');
  const { waitedInFull } = await measure(soak, {}, async (pass) => {
    if (pass === 1) await page.evaluate(() => void new EventSource('/stream'));
  });
  expect(waitedInFull).toBeLessThanOrEqual(3);
});

test.describe('requests that start late', () => {
  test('one set off by a transition is waited for', async ({ page, soak }) => {
    await openApp(
      page,
      `setInterval(() => (++polls > ${WARMUP} && polls % 3 === 0 ? pollAfterFade() : poll()), 18_000);`,
    );
    const { result } = await measure(soak);
    expect(result.responseTimeouts).toBe(0);
    expectClean(result);
  });

  test('a delay that every request has is learned during the warmup', async ({ page, soak }) => {
    await openApp(page, 'setInterval(() => pollLate(500), 18_000);');
    const { result } = await measure(soak);
    expect(result.responseTimeouts).toBe(0);
    expectClean(result);
  });

  test('one in the last pass is waited for', async ({ page, soak }) => {
    await openApp(
      page,
      `setInterval(() => (++polls === ${PASSES} ? pollLate(600) : poll()), 18_000);`,
    );
    const { result } = await measure(soak);
    expect(result.responseTimeouts).toBe(0);
    expectClean(result);
  });

  test('one that slips into the next pass does not leave the rest a response behind', async ({ page, soak }) => {
    await openApp(
      page,
      `setInterval(() => (++polls === ${WARMUP + 2} ? pollLate(400) : poll()), 18_000);`,
      200,
    );
    // Short enough that the last pass is long past the one that ended early.
    const { result } = await measure(soak, { waitForResponseTimeout: 1_000 });
    expect(result.responseTimeouts).toBe(1);
    expectClean(result);
  });

  test('one a worker sets off is waited for', async ({ page, soak }) => {
    await openApp(
      page,
      `const source = 'onmessage = () => setTimeout(() => postMessage(0), 600)';
      const worker = new Worker(URL.createObjectURL(new Blob([source])));
      worker.onmessage = poll;
      setInterval(() => (++polls > ${WARMUP} ? worker.postMessage(0) : poll()), 18_000);`,
    );
    const { result } = await measure(soak);
    expect(result.responseTimeouts).toBe(0);
    expectClean(result);
  });

  test('timers that run after page.clock.resume() are waited for', async ({ page, soak }) => {
    // Its next poll is due a second after the clock stops moving.
    await openApp(page, 'setTimeout(function again() { poll(); setTimeout(again, 19_000); }, 19_000);');
    const { result } = await measure(soak, { waitForResponseTimeout: 5_000 }, async (pass) => {
      if (pass === 1) await page.clock.resume();
    });
    expect(result.responseTimeouts).toBe(0);
    expectClean(result);
  });
});

test('cleanup that takes real time is done by the last reading', async ({ page, soak }) => {
  // The last pass gets its response at once, right after a pass that ended early.
  await openApp(
    page,
    `setInterval(poll, 36_000);
    setInterval(() => {
      const held = () => {};
      addEventListener('scroll', held);
      if (++polls === ${PASSES}) removeEventListener('scroll', held);
      else scheduler.postTask(() => removeEventListener('scroll', held), { delay: 1_500 });
    }, 18_000);`,
  );
  const { result } = await measure(soak, { warmup: 4 });
  expectClean(result);
});

test.describe('the warning when nothing matches', () => {
  async function warningsFrom(run: () => Promise<unknown>): Promise<string[]> {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args.join(' '));
    try {
      await run();
    } finally {
      console.warn = original;
    }
    return warnings.filter((w) => w.includes('waitForResponse'));
  }

  test('names the option, once', async ({ page, soak }) => {
    await openApp(page, 'setInterval(poll, 18_000);');
    const typo = { waitForResponse: '**/api/feeds', waitForResponseTimeout: 300 };
    const warnings = await warningsFrom(async () => {
      expect((await soak.measure(async () => { }, typo)).responseTimeouts).toBe(PASSES);
      await soak.measure(async () => { }, typo);
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('No response matched `waitForResponse` in any of the 14 passes');
  });

  test('stays quiet for a poller too slow to poll during the warmup', async ({ page, soak }) => {
    await openApp(page, 'setInterval(poll, 90_000); setTimeout(() => {}, 1_000);');
    const warnings = await warningsFrom(async () => {
      const result = await soak.measure(async () => { }, { waitForResponseTimeout: 300 });
      expect(result.responseTimeouts).toBe(12);
    });
    expect(warnings).toEqual([]);
  });
});
