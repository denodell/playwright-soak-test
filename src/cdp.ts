import type { CDPSession, Page } from '@playwright/test';
import type { SoakMetrics } from './types.js';

const sessions = new WeakMap<Page, CDPSession>();

export async function attachCdp(page: Page): Promise<CDPSession> {
  const existing = sessions.get(page);
  if (existing) return existing;

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  await cdp.send('HeapProfiler.enable');

  sessions.set(page, cdp);

  return cdp;
}

export async function detachCdp(page: Page): Promise<void> {
  const cdp = sessions.get(page);
  if (!cdp) return;

  sessions.delete(page);

  try {
    await cdp.detach();
  } catch { }
}

// Chrome keeps some references to removed elements until it next updates the
// page's layout, so a reading taken the moment a flow ends can count a component
// that's already gone. Asking for the page's size makes it update straight away.
// It uses no timers, so the virtual clock doesn't get in the way.
async function updateLayout(cdp: CDPSession): Promise<void> {
  try {
    await cdp.send('Runtime.evaluate', {
      expression: 'void document.documentElement?.getBoundingClientRect()',
    });
  } catch { }
}

// On Chrome 158 a React app's last pass sometimes takes up to three more collections
// to free, so a reading above the baseline gets them before it counts.
export const EXTRA_COLLECTIONS = 3;

async function currentMetrics(cdp: CDPSession): Promise<SoakMetrics> {
  const { metrics } = await cdp.send('Performance.getMetrics');
  const read = (name: string): number => metrics.find((m) => m.name === name)?.value ?? 0;

  return {
    heap: read('JSHeapUsedSize'),
    nodes: read('Nodes'),
    listeners: read('JSEventListeners'),
    documents: read('Documents'),
  };
}

export async function readMetrics(
  cdp: CDPSession,
  options: { gcPasses: number; baseline?: SoakMetrics },
): Promise<SoakMetrics> {
  await updateLayout(cdp);

  // I found React apps need this garbage collection to happen twice
  for (let i = 0; i < options.gcPasses; i++) {
    await cdp.send('HeapProfiler.collectGarbage');
  }

  let metrics = await currentMetrics(cdp);
  const { baseline } = options;
  if (!baseline || options.gcPasses === 0) return metrics;

  for (let i = 0; i < EXTRA_COLLECTIONS; i++) {
    if (metrics.nodes <= baseline.nodes && metrics.listeners <= baseline.listeners) break;
    await cdp.send('HeapProfiler.collectGarbage');
    metrics = await currentMetrics(cdp);
  }
  return metrics;
}

export async function hasExposeGc(page: Page): Promise<boolean> {
  try {
    // Tells us if Chromium launched with `--js-flags=--expose-gc`
    return await page.evaluate(() => typeof (globalThis as { gc?: unknown }).gc === 'function');
  } catch {
    return false;
  }
}
