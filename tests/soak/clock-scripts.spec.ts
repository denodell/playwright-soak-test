import type { BrowserContext, Page } from '@playwright/test';
import { PAUSE_AFTER_MS, pauseSoakClock, advanceSoakClock, SOAK_START } from '../../src/clock.js';
import { expect, test } from '../../src/index.js';

const STEP_MS = 18_000;

// How many scripts a new popup in this context would be sent.
const initScripts = (context: BrowserContext): number =>
  (context as unknown as {
    _connection: { toImpl: (object: unknown) => { initScripts: unknown[] } };
  })._connection.toImpl(context).initScripts.length;

const appTime = (page: Page): Promise<number> =>
  page.evaluate((start) => Date.now() - start, SOAK_START.getTime() + PAUSE_AFTER_MS);

const frameTime = (page: Page): Promise<number> =>
  page.evaluate((start) => new Promise<number>((resolve) => {
    const frame = document.createElement('iframe');
    frame.onload = () => {
      resolve((frame.contentWindow as Window & typeof globalThis).Date.now() - start);
      frame.remove();
    };
    frame.src = '/fixed/';
    document.body.append(frame);
  }), SOAK_START.getTime() + PAUSE_AFTER_MS);

async function popupTime(page: Page): Promise<number> {
  const [popup] = await Promise.all([
    page.waitForEvent('popup'),
    page.evaluate(() => void window.open('/fixed/')),
  ]);
  await popup.waitForLoadState();
  const time = await appTime(popup);
  await popup.close();
  return time;
}

test('a long run keeps its init scripts few, and new documents start at the right time', async ({ page, soak }) => {
  void soak; // Installs the clock.
  await page.goto('/fixed/');
  await pauseSoakClock(page);
  const context = page.context();

  for (let i = 0; i < 400; i++) {
    await advanceSoakClock(page, STEP_MS);
    if (i % 2) await page.clock.runFor(500);
  }

  const expected = 400 * STEP_MS + 200 * 500;
  expect(initScripts(context)).toBeLessThan(150);
  expect(await appTime(page)).toBe(expected);
  expect(await frameTime(page)).toBe(expected);
  expect(await popupTime(page)).toBe(expected);

  // Time set by hand counts from then on, not from the start.
  await page.clock.setSystemTime(SOAK_START.getTime() + PAUSE_AFTER_MS);
  for (let i = 0; i < 101; i++) await advanceSoakClock(page, STEP_MS);

  expect(await appTime(page)).toBe(101 * STEP_MS);
  expect(await popupTime(page)).toBe(101 * STEP_MS);
  await page.reload();
  expect(await appTime(page)).toBe(101 * STEP_MS);
});
