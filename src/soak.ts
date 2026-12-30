import type { Page, TestInfo } from '@playwright/test';
import { attachCdp, EXTRA_COLLECTIONS, hasExposeGc, readMetrics } from './cdp.js';
import {
  advanceSoakClock,
  isSoakClockInstalled,
  pauseSoakClock,
  virtualElapsedMs,
} from './clock.js';
import { buildFailureMessage } from './diagnose.js';
import { HeapDiagnostics } from './heap-capture.js';
import { ResponseWait } from './response-wait.js';
import { formatCount, formatElapsed, formatSigned, percentGrowth, trendOf } from './stats.js';
import type {
  ResolvedSoakOptions,
  SoakAction,
  SoakDiagnosis,
  SoakFailure,
  SoakMetrics,
  SoakOptions,
  SoakResult,
  SoakRunOptions,
  SoakSample,
} from './types.js';

export class SoakLeakError extends Error {
  readonly result: SoakResult;

  constructor(message: string, result: SoakResult) {
    super(message);
    this.name = 'SoakLeakError';
    this.result = result;
  }
}

// Launch options that make collection reliable. Set as `launchOptions` in your config.
export const soakLaunchOptions: { args: string[] } = {
  args: ['--js-flags=--expose-gc'],
};

const DEFAULTS = {
  passes: 200,
  warmup: 5,
  nodeThreshold: 100,
  listenerThreshold: 0,
  heapThresholdPercent: null,
  gcPasses: 2,
  tracePasses: 25,
  waitForResponseTimeout: 5_000,
  progressEveryMs: 30_000,
  clockAdvanceMs: 18_000,
  diagnose: 'on-failure',
  diagnoseTimeout: 60_000,
  keepSnapshots: false,
} as const;

// Left for the report, the attachments and teardown once the snapshot work stops.
const TEST_RESERVE_MS = 5_000;

const testStarts = new WeakMap<TestInfo, number>();

/** Records when the test's timeout started counting, if nothing has yet. */
export function markTestStart(testInfo: TestInfo): void {
  if (!testStarts.has(testInfo)) testStarts.set(testInfo, Date.now());
}

function testTimeLeftMs(testInfo: TestInfo): () => number {
  const startedAt = testStarts.get(testInfo) ?? Date.now();
  // Read each time, since `test.setTimeout()` can change it partway through.
  return () => (testInfo.timeout
    ? startedAt + testInfo.timeout - TEST_RESERVE_MS - Date.now()
    : Infinity);
}

const warned = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[playwright-soak-test] ${message}`);
}

export function mergeSoakOptions(base: SoakOptions = {}, override: SoakOptions = {}): SoakOptions {
  const merged: SoakOptions = { ...base, ...override };
  if (base.clock === false || override.clock === false) merged.clock = false;
  return merged;
}

export function resolveSoakOptions(
  options: SoakOptions = {},
  fallbackLabel = 'soak run',
): ResolvedSoakOptions {
  const passes = options.passes ?? DEFAULTS.passes;
  const warmup = options.warmup ?? DEFAULTS.warmup;
  const measured = passes - warmup;

  if (measured < 2) {
    throw new Error(
      `[playwright-soak-test] passes (${passes}) must leave at least 2 after the warmup` +
      ` (${warmup}). Raise passes or lower warmup.`,
    );
  }

  return {
    passes,
    warmup,
    nodeThreshold: options.nodeThreshold ?? DEFAULTS.nodeThreshold,
    listenerThreshold: options.listenerThreshold ?? DEFAULTS.listenerThreshold,
    heapThresholdPercent: options.heapThresholdPercent ?? DEFAULTS.heapThresholdPercent,
    gcPasses: options.gcPasses ?? DEFAULTS.gcPasses,
    progressEveryMs: options.progressEveryMs ?? DEFAULTS.progressEveryMs,
    tracePasses: options.tracePasses ?? DEFAULTS.tracePasses,
    sampleEvery: options.sampleEvery ?? Math.max(1, Math.ceil(measured / 25)),
    waitForResponseTimeout: options.waitForResponseTimeout ?? DEFAULTS.waitForResponseTimeout,
    clock:
      options.clock === false
        ? false
        : { advanceMs: options.clock?.advanceMs ?? DEFAULTS.clockAdvanceMs },
    waitForResponse: options.waitForResponse,
    label: options.label ?? fallbackLabel,
    diagnose: options.diagnose ?? DEFAULTS.diagnose,
    diagnoseTimeout: options.diagnoseTimeout ?? DEFAULTS.diagnoseTimeout,
    keepSnapshots: options.keepSnapshots ?? DEFAULTS.keepSnapshots,
  };
}

async function executeSoak(
  page: Page,
  action: SoakAction,
  { testInfo, ...options }: SoakRunOptions,
  throwOnLeak: boolean,
): Promise<SoakResult> {
  const opts = resolveSoakOptions(options, testInfo?.title);
  // The fixture has usually done this already. Without it, the first run's start is the best guess.
  if (testInfo) markTestStart(testInfo);
  const clockInstalled = isSoakClockInstalled(page);

  if (opts.clock && !clockInstalled) {
    throw new Error(
      '[playwright-soak-test] The virtual clock has to be installed before the app loads.' +
      ' Use the `soak` fixture, or call `installSoakClock(page)` ahead of your first' +
      ' `page.goto`, or turn the clock off with `soakOptions: { clock: false }`.',
    );
  }

  const cdp = await attachCdp(page);

  if (clockInstalled) await pauseSoakClock(page);

  const exposeGc = await hasExposeGc(page);
  if (!exposeGc) {
    warnOnce(
      'expose-gc',
      'Forced collection is advisory in this browser, so node counts can wobble between reads.' +
      ' Adding `launchOptions: soakLaunchOptions` to your Playwright config makes it exact.',
    );
  }

  const read = (baseline: SoakMetrics): Promise<SoakMetrics> =>
    readMetrics(cdp, { gcPasses: opts.gcPasses, baseline });

  const startedAt = Date.now();
  let lastReportAt = startedAt;
  let done = 0;
  let baselineMetrics: SoakMetrics | null = null;
  let latestMetrics: SoakMetrics | null = null;

  const reportProgress = (): void => {
    if (!opts.progressEveryMs) return;
    const now = Date.now();
    if (now - lastReportAt < opts.progressEveryMs) return;
    lastReportAt = now;

    const counts =
      baselineMetrics && latestMetrics
        ? `nodes ${formatSigned(latestMetrics.nodes - baselineMetrics.nodes)},` +
        ` listeners ${formatSigned(latestMetrics.listeners - baselineMetrics.listeners)}`
        : 'warming up';

    console.log(
      `[playwright-soak-test] ${opts.label}: ${formatCount(done)}/${formatCount(opts.passes)}` +
      ` passes, ${formatElapsed(now - startedAt)}, ${counts}`,
    );
  };

  const responses =
    opts.waitForResponse === undefined
      ? null
      : new ResponseWait(page, {
        match: opts.waitForResponse,
        timeoutMs: opts.waitForResponseTimeout,
        // A timeout of 0 asks to wait for as long as it takes.
        canEndEarly: Boolean(opts.clock) && opts.waitForResponseTimeout > 0,
      });

  const onePass = async (): Promise<void> => {
    const landed = responses?.begin();
    await action();
    if (opts.clock) await advanceSoakClock(page, opts.clock.advanceMs);
    // The verdict rests on the readings after these two passes, so neither is cut short.
    const beforeKeyReading = done === opts.warmup - 1 || done === opts.passes - 1;
    // Until one response has arrived, there's no telling how late they start.
    const unproven = done < opts.warmup && !responses?.seen;
    await landed?.(beforeKeyReading || unproven);
  };

  let heap: HeapDiagnostics | null = null;

  // A flow that throws would otherwise leave the baseline snapshot on disk, and the page
  // with listeners on it.
  try {
    for (let i = 0; i < opts.warmup; i++) {
      await onePass();
      done++;
      reportProgress();
    }

    const baseline = await readMetrics(cdp, {
      gcPasses: opts.gcPasses && opts.gcPasses + EXTRA_COLLECTIONS,
    });
    // Taken on every run with diagnosis on, since the outcome isn't known yet.
    heap =
      opts.diagnose === 'off'
        ? null
        : new HeapDiagnostics(cdp, {
          label: opts.label,
          timeoutMs: opts.diagnoseTimeout,
          keepSnapshots: opts.keepSnapshots,
          testInfo,
          ...(testInfo ? { testTimeLeftMs: testTimeLeftMs(testInfo) } : {}),
        });
    await heap?.captureBaseline();

    baselineMetrics = baseline;
    latestMetrics = baseline;
    const samples: SoakSample[] = [{ pass: 0, ...baseline }];
    const measured = opts.passes - opts.warmup;

    for (let pass = 1; pass <= measured; pass++) {
      await onePass();
      done++;
      const traced = pass <= opts.tracePasses;
      const sampled = pass % opts.sampleEvery === 0;
      if (pass !== measured && (traced || sampled)) {
        const sample = await read(baseline);
        latestMetrics = sample;
        samples.push({ pass, ...sample });
      }
      reportProgress();
    }

    if (responses && !responses.seen) {
      warnOnce(
        `waitForResponse ${String(opts.waitForResponse)}`,
        `No response matched \`waitForResponse\` in any of the ${formatCount(opts.passes)} passes` +
        ` of "${opts.label}". Check the pattern against the URL your app requests, and that the` +
        ' request gets a response.',
      );
    }

    const after = await read(baseline);
    samples.push({ pass: measured, ...after });

    const trends = {
      nodes: trendOf(samples, 'nodes', baseline.nodes, after.nodes),
      listeners: trendOf(samples, 'listeners', baseline.listeners, after.listeners),
      heap: trendOf(samples, 'heap', baseline.heap, after.heap),
    };

    const failures: SoakFailure[] = [];
    if (trends.listeners.total > opts.listenerThreshold) {
      failures.push({
        metric: 'listeners',
        growth: trends.listeners.total,
        threshold: opts.listenerThreshold,
        trend: trends.listeners,
      });
    }
    if (trends.nodes.total > opts.nodeThreshold) {
      failures.push({
        metric: 'nodes',
        growth: trends.nodes.total,
        threshold: opts.nodeThreshold,
        trend: trends.nodes,
      });
    }
    if (opts.heapThresholdPercent !== null) {
      const pct = percentGrowth(baseline.heap, after.heap);
      if (pct > opts.heapThresholdPercent) {
        failures.push({
          metric: 'heap',
          growth: pct,
          threshold: opts.heapThresholdPercent,
          trend: trends.heap,
        });
      }
    }

    let diagnosis: SoakDiagnosis | undefined;
    // A snapshot forces a collection, so it has to come after the last reading.
    if (heap && (opts.diagnose === 'always' || failures.length > 0)) {
      await heap.captureAfter();
      diagnosis = await heap.build();
    }

    const result: SoakResult = {
      label: opts.label,
      passes: opts.passes,
      warmup: opts.warmup,
      baseline,
      after,
      samples,
      trends,
      failures,
      leaking: failures.length > 0,
      thresholds: {
        nodes: opts.nodeThreshold,
        listeners: opts.listenerThreshold,
        heap: opts.heapThresholdPercent,
      },
      clock: {
        enabled: Boolean(opts.clock),
        advanceMs: opts.clock ? opts.clock.advanceMs : 0,
        virtualElapsedMs: clockInstalled ? await virtualElapsedMs(page) : null,
      },
      exposeGc,
      responseTimeouts: responses?.misses ?? 0,
      ...(diagnosis ? { diagnosis } : {}),
    };

    if (testInfo) {
      await testInfo.attach('soak-metrics', {
        body: JSON.stringify(result),
        contentType: 'application/json',
      });
    }

    if (result.leaking && throwOnLeak) throw new SoakLeakError(buildFailureMessage(result), result);

    return result;
  } finally {
    responses?.dispose();
    await heap?.discard();
  }
}

export function runSoak(
  page: Page,
  action: SoakAction,
  options: SoakRunOptions = {},
): Promise<SoakResult> {
  return executeSoak(page, action, options, true);
}

export function measureSoak(
  page: Page,
  action: SoakAction,
  options: SoakRunOptions = {},
): Promise<SoakResult> {
  return executeSoak(page, action, options, false);
}
