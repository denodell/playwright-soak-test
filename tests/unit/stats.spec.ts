import { expect, test } from '@playwright/test';
import {
  classifyShape,
  expectedCounts,
  formatElapsed,
  formatPercent,
  formatPerPass,
  formatSigned,
  linearFit,
  percentGrowth,
  sparkline,
  trendOf,
} from '../../src/stats.js';
import { mergeSoakOptions, resolveSoakOptions } from '../../src/soak.js';
import { describeMetrics } from '../../src/diagnose.js';
import type { SoakResult, SoakSample } from '../../src/types.js';

function samples(values: number[]): SoakSample[] {
  return values.map((nodes, i) => ({ pass: i, nodes, heap: 0, listeners: 0, documents: 1 }));
}

test.describe('linearFit', () => {
  test('recovers the slope of a straight line', () => {
    const points = Array.from({ length: 10 }, (_, i) => ({ x: i, y: 100 + i * 40 }));
    const { slope, r2 } = linearFit(points);
    expect(slope).toBeCloseTo(40, 6);
    expect(r2).toBeCloseTo(1, 6);
  });

  test('calls a flat series a perfect fit with a slope of zero', () => {
    const { slope, r2 } = linearFit(Array.from({ length: 8 }, (_, i) => ({ x: i, y: 43 })));
    expect(slope).toBe(0);
    expect(r2).toBe(1);
  });

  test('reports a poor fit for a scattered series', () => {
    const noisy = [3, -2, 5, -4, 1, 6, -3, 2].map((y, x) => ({ x, y }));
    expect(linearFit(noisy).r2).toBeLessThan(0.5);
  });

  test('needs two points to say anything', () => {
    expect(linearFit([{ x: 0, y: 5 }])).toEqual({ slope: 0, r2: 1 });
  });
});

test.describe('classifyShape', () => {
  test('calls steady growth linear', () => {
    const s = samples([0, 40, 80, 120, 160, 200, 240]);
    const { slope, r2 } = linearFit(s.map((x) => ({ x: x.pass, y: x.nodes })));
    expect(classifyShape(s, 'nodes', slope, r2, 240).shape).toBe('linear');
  });

  test('calls a single jump a step, and says which pass it landed on', () => {
    const s = samples([0, 0, 150, 150, 150, 150, 150]);
    const { slope, r2 } = linearFit(s.map((x) => ({ x: x.pass, y: x.nodes })));
    const shape = classifyShape(s, 'nodes', slope, r2, 150);
    expect(shape.shape).toBe('step');
    expect(shape.stepAtPass).toBe(2);
  });

  test('calls an early climb settled, even though it fits a line badly', () => {
    const curve = Array.from({ length: 12 }, (_, i) => Math.round(1000 * (1 - Math.exp(-i / 1.5))));
    const s = samples(curve);
    const { slope, r2 } = linearFit(s.map((x) => ({ x: x.pass, y: x.nodes })));
    expect(classifyShape(s, 'nodes', slope, r2, curve[11]! - curve[0]!).shape).toBe('settled');
    expect(r2).toBeLessThan(0.9);
  });

  test('finds the halfway point by pass, when the early passes are read more often', () => {
    // The shape of Chrome's undo history filling up: 4 nodes a pass until pass 330,
    // then nothing. Every pass is read up to 25, and every 25th after that.
    const passes = [...Array.from({ length: 26 }, (_, i) => i)];
    for (let pass = 50; pass <= 700; pass += 25) passes.push(pass);
    const s = passes.map((pass) => ({
      pass, nodes: Math.min(pass, 330) * 4, heap: 0, listeners: 0, documents: 1,
    }));
    const { slope, r2 } = linearFit(s.map((x) => ({ x: x.pass, y: x.nodes })));
    expect(classifyShape(s, 'nodes', slope, r2, 1320).shape).toBe('settled');
  });

  test('keeps steady growth linear rather than settled', () => {
    const curve = Array.from({ length: 12 }, (_, i) => i * 40);
    const s = samples(curve);
    const { slope, r2 } = linearFit(s.map((x) => ({ x: x.pass, y: x.nodes })));
    expect(classifyShape(s, 'nodes', slope, r2, curve[11]!).shape).toBe('linear');
  });

  test('calls no growth flat', () => {
    const s = samples([43, 43, 43, 43, 43]);
    expect(classifyShape(s, 'nodes', 0, 1, 0).shape).toBe('flat');
  });

  test('calls jitter noisy', () => {
    const s = samples([43, 44, 43, 42, 44, 43, 44, 42]);
    const { slope, r2 } = linearFit(s.map((x) => ({ x: x.pass, y: x.nodes })));
    expect(classifyShape(s, 'nodes', slope, r2, -1).shape).toBe('noisy');
  });
});

test.describe('trendOf', () => {
  test('reports growth per pass alongside the total', () => {
    const s = samples([200, 240, 280, 320, 360]);
    const trend = trendOf(s, 'nodes', 200, 360);
    expect(trend.perPass).toBeCloseTo(40, 6);
    expect(trend.total).toBe(160);
    expect(trend.shape).toBe('linear');
  });
});

test.describe('percentGrowth', () => {
  test('measures against the baseline', () => {
    expect(percentGrowth(100, 110)).toBeCloseTo(10, 6);
  });

  test('returns zero when the baseline is zero', () => {
    expect(percentGrowth(0, 500)).toBe(0);
  });
});

test.describe('sparkline', () => {
  test('climbs with the readings', () => {
    const line = sparkline([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(line).toBe('▁▂▃▄▅▆▇█');
  });

  test('draws a flat series flat', () => {
    expect(sparkline([43, 43, 43, 43])).toBe('▁▁▁▁');
  });

  test('draws a wobble flat rather than filling the height', () => {
    expect(sparkline([43, 44, 43, 42, 44, 43], { floor: 3 })).toBe('▁▁▁▁▁▁');
    expect(sparkline([43, 44, 43, 42, 47, 43], { floor: 3 })).not.toBe('▁▁▁▁▁▁');
  });

  test('buckets a long run down to the width', () => {
    expect(sparkline(Array.from({ length: 500 }, (_, i) => i)).length).toBe(24);
    expect(sparkline(Array.from({ length: 500 }, (_, i) => i), { width: 10 }).length).toBe(10);
  });

  test('says nothing when there is nothing to draw', () => {
    expect(sparkline([])).toBe('');
  });
});

test.describe('the heap floor', () => {
  function heapResult(growthPercent: number): SoakResult {
    const base = 1_000_000;
    const readings = Array.from({ length: 12 }, (_, i) => ({
      pass: i,
      nodes: 36,
      listeners: 157,
      heap: base * (1 + (growthPercent / 100) * (i / 11)),
      documents: 1,
    }));
    const first = readings[0]!;
    const last = readings[11]!;
    return {
      label: 'run',
      passes: 100,
      warmup: 5,
      baseline: first,
      after: last,
      samples: readings,
      trends: {
        nodes: trendOf(readings, 'nodes', first.nodes, last.nodes),
        listeners: trendOf(readings, 'listeners', first.listeners, last.listeners),
        heap: trendOf(readings, 'heap', first.heap, last.heap),
      },
      failures: [],
      leaking: false,
      thresholds: { nodes: 100, listeners: 0, heap: null },
      clock: { enabled: false, advanceMs: 0, virtualElapsedMs: null },
      exposeGc: true,
      responseTimeouts: 0,
    };
  }

  const heapLine = (growthPercent: number): string => describeMetrics(heapResult(growthPercent))[2]!;

  test('draws a clean build flat', () => {
    expect(heapLine(2)).toContain('▁▁▁▁▁▁▁▁▁▁▁▁');
    expect(heapLine(3.97)).toContain('▁▁▁▁▁▁▁▁▁▁▁▁');
  });

  test('draws once the growth clears the floor', () => {
    expect(heapLine(6.24)).toContain('█');
    expect(heapLine(10)).toContain('█');
  });
});

test.describe('expectedCounts', () => {
  const readings = (...counts: Array<[pass: number, nodes: number, listeners?: number]>): SoakSample[] =>
    counts.map(([pass, nodes, listeners = 5]) => ({ pass, nodes, listeners, heap: 0, documents: 1 }));

  test('expects the baseline again until something grows', () => {
    expect(expectedCounts(readings([0, 60]), 1)).toEqual({ nodes: 60, listeners: 5 });
    expect(expectedCounts(readings([0, 60], [1, 60]), 2)).toEqual({ nodes: 60, listeners: 5 });
  });

  test('carries a steady climb on, however many passes apart the readings are', () => {
    const steady = readings([0, 60, 5], [24, 1020, 29], [25, 1060, 30]);
    expect(expectedCounts(steady, 32)).toEqual({ nodes: 1340, listeners: 37 });
    const wider = readings([24, 1020, 29], [25, 1060, 30], [32, 1340, 37]);
    expect(expectedCounts(wider, 40)).toEqual({ nodes: 1660, listeners: 45 });
  });

  test('carries a steady fall on too', () => {
    expect(expectedCounts(readings([1, 900], [2, 880], [3, 860]), 4)?.nodes).toBe(840);
  });

  test('expects nothing after a single gap of growth, since that may be a one-off', () => {
    expect(expectedCounts(readings([0, 60], [1, 263]), 2)).toBeUndefined();
    expect(expectedCounts(readings([4, 60], [5, 60], [6, 263]), 7)).toBeUndefined();
    expect(expectedCounts(readings([5, 60], [6, 263], [7, 263]), 8)).toBeUndefined();
    // Level again, so it's back to one collection a reading.
    expect(expectedCounts(readings([6, 263], [7, 263], [8, 263]), 9)?.nodes).toBe(263);
  });

  test('needs both counts to be steady', () => {
    expect(expectedCounts(readings([1, 60, 5], [2, 60, 5], [3, 60, 6]), 4)).toBeUndefined();
  });
});

test.describe('resolveSoakOptions', () => {
  test('defaults to 200 passes with a 5-pass warmup', () => {
    const o = resolveSoakOptions();
    expect(o.passes).toBe(200);
    expect(o.warmup).toBe(5);
    expect(o.nodeThreshold).toBe(100);
    expect(o.listenerThreshold).toBe(0);
    expect(o.heapThresholdPercent).toBeNull();
    expect(o.gcPasses).toBe(2);
    expect(o.clock).toEqual({ advanceMs: 18_000 });
  });

  test('lets a run override the config defaults', () => {
    const o = resolveSoakOptions(mergeSoakOptions({ passes: 100 }, { passes: 20, nodeThreshold: 5 }));
    expect(o.passes).toBe(20);
    expect(o.nodeThreshold).toBe(5);
  });

  test('keeps the clock off when either level turns it off', () => {
    expect(mergeSoakOptions({ clock: false }, {}).clock).toBe(false);
    expect(mergeSoakOptions({}, { clock: false }).clock).toBe(false);
    expect(mergeSoakOptions({ clock: false }, { clock: { advanceMs: 100 } }).clock).toBe(false);
  });

  test('samples about 25 times across the measured window', () => {
    expect(resolveSoakOptions({ passes: 205, warmup: 5 }).sampleEvery).toBe(8);
  });

  test('refuses a run with nothing left to measure', () => {
    expect(() => resolveSoakOptions({ passes: 6, warmup: 5 })).toThrow(/at least 2 after the warmup/);
  });

  test('takes every option a run sets over the default', () => {
    const waitForResponse = '**/api/**';
    expect(
      resolveSoakOptions({
        passes: 40,
        warmup: 2,
        nodeThreshold: 10,
        listenerThreshold: 1,
        heapThresholdPercent: 5,
        gcPasses: 3,
        progressEveryMs: 0,
        tracePasses: 4,
        sampleEvery: 3,
        waitForResponse,
        waitForResponseTimeout: 250,
        clock: { advanceMs: 1_000 },
        label: 'named',
        diagnose: 'always',
        diagnoseTimeout: 5_000,
        keepSnapshots: true,
      }),
    ).toEqual({
      passes: 40,
      warmup: 2,
      nodeThreshold: 10,
      listenerThreshold: 1,
      heapThresholdPercent: 5,
      gcPasses: 3,
      progressEveryMs: 0,
      tracePasses: 4,
      sampleEvery: 3,
      waitForResponse,
      waitForResponseTimeout: 250,
      clock: { advanceMs: 1_000 },
      label: 'named',
      diagnose: 'always',
      diagnoseTimeout: 5_000,
      keepSnapshots: true,
    });
  });

  test('keeps the clock at its default advance when only part of it is set', () => {
    expect(resolveSoakOptions({ clock: {} }).clock).toEqual({ advanceMs: 18_000 });
  });
});

test.describe('formatting', () => {
  test('a run reads in seconds, then minutes, then hours', () => {
    expect(formatElapsed(42_000)).toBe('42s');
    expect(formatElapsed(5 * 60_000)).toBe('5m');
    expect(formatElapsed(125 * 60_000)).toBe('2h 5m');
  });

  test('a count that went down keeps its minus sign', () => {
    expect(formatSigned(-1234)).toBe('-1,234');
    expect(formatPercent(-2.5)).toBe('-2.50%');
  });

  test('growth per pass keeps fewer decimals the bigger it is', () => {
    expect(formatPerPass(150)).toBe('+150');
    expect(formatPerPass(-3.25)).toBe('-3.3');
    expect(formatPerPass(0.125)).toBe('+0.13');
  });

  test('readings all taken at one pass fit as flat rather than dividing by zero', () => {
    expect(linearFit([{ x: 3, y: 1 }, { x: 3, y: 9 }])).toEqual({ slope: 0, r2: 1 });
  });
});
