import type { CDPSession, Page } from '@playwright/test';
import type { SoakCounts } from './stats.js';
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

// Chrome 158 sometimes needs up to three more collections to free a React app's last pass.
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

/**
 * Collects, then reads. A count above `baseline` gets more collections, in case it
 * includes something that hasn't been freed yet.
 *
 * A real leak never comes back down to the baseline, so that alone would give each
 * of its readings every collection, and on a big page each one is slow. With
 * `expected`, a reading that matches it exactly stops there, even after one collection.
 */
export async function readMetrics(
  cdp: CDPSession,
  options: { gcPasses: number; baseline?: SoakMetrics; expected?: SoakCounts | undefined },
): Promise<SoakMetrics> {
  await updateLayout(cdp);

  const { gcPasses, baseline, expected } = options;
  // I found React apps need this garbage collection to happen twice
  let collections = expected ? Math.min(1, gcPasses) : gcPasses;
  for (let i = 0; i < collections; i++) {
    await cdp.send('HeapProfiler.collectGarbage');
  }

  let metrics = await currentMetrics(cdp);
  if (!baseline || gcPasses === 0) return metrics;

  for (; collections < gcPasses + EXTRA_COLLECTIONS; collections++) {
    if (metrics.nodes === expected?.nodes && metrics.listeners === expected.listeners) break;
    const above = metrics.nodes > baseline.nodes || metrics.listeners > baseline.listeners;
    if (collections >= gcPasses && !above) break;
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
