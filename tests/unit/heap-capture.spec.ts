import v8 from 'node:v8';
import { expect, test } from '@playwright/test';
import {
  oversizeReason, parseBudgetBytes, readBudget, unparsableReason,
} from '../../src/heap-capture.js';

const MB = 1024 * 1024;

test.describe('oversizeReason', () => {
  test('a pair the budget covers is fine', () => {
    expect(oversizeReason([50 * MB, 120 * MB], { budget: { bytes: 200 * MB, from: 'heap' } })).toBeNull();
  });

  test('a pair too big to read says so, and points at the files', () => {
    // Reading takes around three times the file size, so past the budget the
    // system can kill the worker, and the whole test run with it. Better to skip
    // the diagnosis than to lose the run.
    const reason = oversizeReason([10 * MB, 400 * MB], {
      budget: { bytes: 200 * MB, from: 'free memory' },
      keepSnapshots: true,
    });
    expect(reason).toContain('400MB');
    expect(reason).toContain('200MB this worker can read with the free memory it has left');
    expect(reason).toContain('attached');
  });

  test('and with the files going, says how to hang on to them instead', () => {
    // Nothing was read, so the snapshots are the only thing left to look at.
    const reason = oversizeReason([640 * MB], { budget: { bytes: 200 * MB, from: 'heap' } });
    expect(reason).toContain('keepSnapshots');
    expect(reason).not.toContain('Both are attached');
  });

  test('the budget comes from the memory the machine has left', () => {
    expect(readBudget(70 * MB)).toEqual({ bytes: 10 * MB, from: 'free memory' });
    expect(readBudget(0).bytes).toBe(0);
    expect(oversizeReason([readBudget().bytes / 2])).toBeNull();
  });

  test('and from the heap, however much memory there is', () => {
    // The names and the walk over the graph still need some.
    const { bytes, from } = readBudget(2 ** 50);
    expect(from).toBe('heap');
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(v8.getHeapStatistics().heap_size_limit);
  });

  test("a container that won't say what it has left gets the smaller limit", () => {
    const { bytes, from } = readBudget(null);
    expect(from).toBe('heap');
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(readBudget(2 ** 50).bytes);
  });
});

test.describe('unparsableReason', () => {
  test('text the heap has room for is fine', () => {
    expect(unparsableReason('It', 50 * MB, { budgetBytes: 200 * MB })).toBeNull();
  });

  test('text that would fill the heap says so', () => {
    const reason = unparsableReason('It', 400 * MB, { budgetBytes: 200 * MB, keepSnapshots: true });
    expect(reason).toContain('It is 400MB, over the 200MB of heap');
    expect(reason).toContain('Both are attached');
  });

  test('past the longest string Node can hold, more heap would not help, so it says that', () => {
    // A worker started with a large --max-old-space-size can have the heap to
    // parse a snapshot that Node still can't read into one string.
    const reason = unparsableReason('It', 700 * MB, { budgetBytes: 1500 * MB, maxTextBytes: 512 * MB });
    expect(reason).toContain('700MB');
    expect(reason).toContain('512MB Node can read into one string');
    expect(reason).not.toContain('heap');
  });

  test('the budget comes from the heap this worker has left, not a fixed number', () => {
    const budget = parseBudgetBytes();
    // Node's own limit is the ceiling, so the budget has to sit under it however
    // the worker was launched.
    expect(budget).toBeGreaterThan(0);
    expect(budget).toBeLessThan(v8.getHeapStatistics().heap_size_limit);
    expect(unparsableReason('It', budget * 2)).not.toBeNull();
    expect(unparsableReason('It', budget / 2)).toBeNull();
  });
});
