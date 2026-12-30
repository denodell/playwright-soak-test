import { constants as bufferConstants } from 'node:buffer';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import type { CDPSession, TestInfo } from '@playwright/test';
import { availableMemoryBytes } from './free-memory.js';
import { diffDigest, digestBaseline } from './heap-analysis.js';
import { readHeapSnapshot, UnexpectedLayout } from './heap-reader.js';
import { parseHeapSnapshot, type HeapSnapshot } from './heap-snapshot.js';
import type { SoakDiagnosis } from './types.js';

// Reading in chunks and walking the graph peaks at about three times the file size, nearly
// all of it outside Node's heap. Nothing there stops the system killing the worker.
const READ_MEMORY_FACTOR = 3.5;

// About four times the file size to parse, plus the text itself while `JSON.parse` runs.
const PARSE_HEAP_FACTOR = 5;

// The page, the fixtures and the test need the other half.
const SPARE_SHARE = 0.5;

// Node can't read a longer file into one string, however much heap is left.
const MAX_TEXT_BYTES = bufferConstants.MAX_STRING_LENGTH;

const SNAPSHOTS = ['baseline', 'after'] as const;

/** Time a stage may take, and the name of the limit that set it. */
interface Budget {
  ms: number;
  limit: string;
}

function withTimeout<T>(work: Promise<T>, { ms, limit }: Budget, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  // The losing promise keeps running, so its rejection is caught here or it goes unhandled.
  work.catch(() => { });
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} ran past ${limit}`)), ms);
  });
  return Promise.race([work, guard]).finally(() => clearTimeout(timer));
}

/** Streamed to disk, since a real app's snapshot runs to hundreds of megabytes. */
async function captureSnapshot(cdp: CDPSession, file: string, budget: Budget): Promise<void> {
  await cdp.send('HeapProfiler.enable');
  await cdp.send('HeapProfiler.collectGarbage');

  const stream = fs.createWriteStream(file);
  // A write can fail on a full disk or a deleted directory, and an unhandled stream
  // `error` would take the Playwright worker down.
  const failures: Error[] = [];
  stream.on('error', (error: Error) => void failures.push(error));

  // CDP can't pause the chunks, so a slow disk buffers them in memory.
  const onChunk = (payload: { chunk: string }): void => {
    if (!failures.length) stream.write(payload.chunk);
  };
  cdp.on('HeapProfiler.addHeapSnapshotChunk', onChunk);

  try {
    await withTimeout(
      cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false }),
      budget,
      'Taking a heap snapshot',
    );
  } finally {
    cdp.off('HeapProfiler.addHeapSnapshotChunk', onChunk);
    if (failures.length) stream.destroy();
    else await new Promise<void>((resolve) => stream.end(() => resolve()));
  }

  if (failures[0]) throw failures[0];
}

function slug(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'run';
}

const snapshotFile = (dir: string, stem: string, which: string): string =>
  path.join(dir, `${stem}-${which}.heapsnapshot`);

/** Two runs in one test share a label and a directory, so this picks a name not already taken. */
async function freeStem(dir: string, label: string): Promise<string> {
  const base = `soak-${slug(label)}`;
  for (let n = 1; ; n++) {
    const stem = n === 1 ? base : `${base}-${n}`;
    const inUse = await Promise.all(
      SNAPSHOTS.map((which) =>
        fsp.access(snapshotFile(dir, stem, which)).then(() => true, () => false),
      ),
    );
    if (!inUse.some(Boolean)) return stem;
  }
}

function spareHeapBytes(): number {
  const stats = v8.getHeapStatistics();
  return Math.max(0, stats.heap_size_limit - stats.used_heap_size);
}

/** Most text this worker can give `JSON.parse`, from the heap it has left. */
export function parseBudgetBytes(): number {
  return (spareHeapBytes() * SPARE_SHARE) / PARSE_HEAP_FACTOR;
}

/** A size, and what there would have to be more of to raise it. */
interface ReadBudget {
  bytes: number;
  from: 'free memory' | 'heap';
}

/** Largest snapshot this worker can read in chunks, from the memory the machine has left. */
export function readBudget(available = availableMemoryBytes()): ReadBudget {
  // With no way to tell, keep to a size that also fits in the heap.
  if (available === null) return { bytes: parseBudgetBytes(), from: 'heap' };
  const memory = (available * SPARE_SHARE) / READ_MEMORY_FACTOR;
  const heap = spareHeapBytes() * SPARE_SHARE;
  return memory < heap ? { bytes: memory, from: 'free memory' } : { bytes: heap, from: 'heap' };
}

const mb = (bytes: number): string => `${Math.round(bytes / 1024 / 1024)}MB`;

const nextStep = (keepSnapshots: boolean): string => keepSnapshots
  ? 'Both are attached, so DevTools → Memory can still open them'
  : 'Set keepSnapshots to attach them, and DevTools → Memory can open them instead';

/** Why the pair was left unread, or null when they are small enough. */
export function oversizeReason(
  bytes: number[],
  { budget = readBudget(), keepSnapshots = false }: { budget?: ReadBudget; keepSnapshots?: boolean } = {},
): string | null {
  const biggest = Math.max(...bytes);
  if (biggest <= budget.bytes) return null;
  return `a snapshot of ${mb(biggest)} is over the ${mb(budget.bytes)} this worker can read with the `
    + `${budget.from} it has left. ${nextStep(keepSnapshots)}`;
}

/** Why text can't go through `JSON.parse`, or null when it can. `what` starts the sentence. */
export function unparsableReason(
  what: string,
  bytes: number,
  {
    budgetBytes = parseBudgetBytes(),
    maxTextBytes = MAX_TEXT_BYTES,
    keepSnapshots = false,
  }: { budgetBytes?: number; maxTextBytes?: number; keepSnapshots?: boolean } = {},
): string | null {
  const tooLong = bytes > maxTextBytes;
  if (!tooLong && bytes <= budgetBytes) return null;
  // More heap doesn't help with the string limit, so that one is named first.
  const limit = tooLong
    ? `the ${mb(maxTextBytes)} Node can read into one string`
    : `the ${mb(budgetBytes)} of heap this worker has left to read it with`;
  return `${what} is ${mb(bytes)}, over ${limit}. ${nextStep(keepSnapshots)}`;
}

export interface HeapDiagnosticsOptions {
  label: string;
  /** Budget for the snapshot work only. The passes in between don't spend it. */
  timeoutMs: number;
  /** Attach the files rather than deleting them once the diff has read them. */
  keepSnapshots?: boolean;
  testInfo?: TestInfo;
  /**
   * Time left before the test's own timeout, less what the report needs. Without
   * it, a slow diagnosis could turn a leak report into a test timeout.
   */
  testTimeLeftMs?: () => number;
}

const TEST_TIMEOUT = "the test's timeout";

export class HeapDiagnostics {
  private readonly cdp: CDPSession;
  private readonly options: HeapDiagnosticsOptions;
  private files: { baseline: string; after: string } | null = null;
  private tempDir: string | null = null;

  private spentMs = 0;
  private note: string | null = null;
  private captured = { baseline: false, after: false };
  private kept = false;

  constructor(cdp: CDPSession, options: HeapDiagnosticsOptions) {
    this.cdp = cdp;
    this.options = options;
  }

  // Called inside a stage, so a folder that can't be written leaves a note, not a failed run.
  private async prepareFiles(): Promise<{ baseline: string; after: string }> {
    const { testInfo, label } = this.options;
    let dir: string;
    if (testInfo) {
      dir = testInfo.outputPath();
      await fsp.mkdir(dir, { recursive: true });
    } else {
      dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'playwright-soak-'));
      this.tempDir = dir;
    }
    const stem = await freeStem(dir, label);
    return { baseline: snapshotFile(dir, stem, 'baseline'), after: snapshotFile(dir, stem, 'after') };
  }

  private budget(): Budget {
    const own = this.options.timeoutMs - this.spentMs;
    const test = this.options.testTimeLeftMs?.() ?? Infinity;
    return test < own ? { ms: test, limit: TEST_TIMEOUT } : { ms: own, limit: 'diagnoseTimeout' };
  }

  /** Runs a stage against the shared budget, leaving a note rather than throwing. */
  private async stage<T>(work: (budget: Budget) => Promise<T>): Promise<T | null> {
    if (this.note) return null;
    const budget = this.budget();
    if (budget.ms <= 0) {
      this.note = budget.limit === TEST_TIMEOUT
        ? 'Diagnosis stopped, to leave the test time to finish before its timeout.'
        : `Diagnosis stopped after ${this.options.timeoutMs}ms (diagnoseTimeout).`;
      return null;
    }
    const startedAt = Date.now();
    try {
      return await work(budget);
    } catch (error) {
      this.note = `Diagnosis stopped: ${error instanceof Error ? error.message : String(error)}`;
      return null;
    } finally {
      this.spentMs += Date.now() - startedAt;
    }
  }

  captureBaseline(): Promise<unknown> {
    return this.stage(async (budget) => {
      this.files = await this.prepareFiles();
      await captureSnapshot(this.cdp, this.files.baseline, budget);
      this.captured.baseline = true;
    });
  }

  captureAfter(): Promise<unknown> {
    return this.stage(async (budget) => {
      if (!this.files || !this.captured.baseline) {
        throw new Error('the baseline snapshot was not taken');
      }
      await captureSnapshot(this.cdp, this.files.after, budget);
      this.captured.after = true;
    });
  }

  private async readSnapshot(file: string, onChunk: () => void): Promise<HeapSnapshot> {
    const { keepSnapshots } = this.options;
    const check = (what: string, bytes: number): void => {
      const reason = unparsableReason(what, bytes, { keepSnapshots });
      if (reason) throw new Error(reason);
    };
    try {
      // The names in a snapshot still go in the heap, and running out of that ends the worker.
      return readHeapSnapshot(file, {
        onChunk,
        onStrings: (bytes) => check('the text in a snapshot', bytes),
      });
    } catch (error) {
      if (!(error instanceof UnexpectedLayout)) throw error;
      // `JSON.parse` reads any layout, or says what's wrong with a damaged file.
      check(`a snapshot has to be read in one go, because ${error.message}. It`, (await fsp.stat(file)).size);
      return parseHeapSnapshot(await fsp.readFile(file, 'utf8'));
    }
  }

  async build(): Promise<SoakDiagnosis> {
    const diff = await this.stage(async (budget) => {
      const { files } = this;
      if (!files || !this.captured.after) {
        throw new Error('both snapshots are needed for a diff');
      }

      // Nothing here gives a timer the chance to fire, so the time limit is checked between
      // chunks and between steps.
      const deadline = Date.now() + budget.ms;
      const outOfTime = (): boolean => Date.now() > deadline;
      const guard = (step: string): void => {
        if (outOfTime()) throw new Error(`${step} ran past ${budget.limit}`);
      };

      const sizes = await Promise.all(SNAPSHOTS.map((which) => fsp.stat(files[which])));
      const oversize = oversizeReason(sizes.map((stat) => stat.size), {
        keepSnapshots: this.options.keepSnapshots,
      });
      if (oversize) throw new Error(oversize);

      // The baseline is reduced to a digest first, so only one snapshot is in memory at a time.
      const before = digestBaseline(
        await this.readSnapshot(files.baseline, () => guard('Parsing the baseline snapshot')),
      );
      guard('Parsing the baseline snapshot');

      const after = await this.readSnapshot(files.after, () => guard('Parsing the second snapshot'));
      guard('Parsing the second snapshot');

      return diffDigest(before, after, { outOfTime, limit: budget.limit });
    });

    const diagnosis: SoakDiagnosis = diff ?? { detached: [], objects: [] };
    if (this.note) diagnosis.note = this.note;

    const attached = this.options.keepSnapshots ? await this.attach() : null;
    if (attached) {
      diagnosis.snapshots = attached;
      this.kept = true;
    } else {
      await this.discard();
    }

    return diagnosis;
  }

  private async attach(): Promise<{ baseline: string; after: string } | null> {
    const { testInfo } = this.options;
    const { files } = this;
    if (!testInfo || !files || !this.captured.after) return null;
    try {
      for (const which of SNAPSHOTS) {
        await testInfo.attach(`soak-heap-${which}`, { path: files[which], contentType: 'application/json' });
      }
      return { ...files };
    } catch {
      return null;
    }
  }

  /** Safe to call more than once. */
  async discard(): Promise<void> {
    if (this.kept) return;
    const files = this.files ? SNAPSHOTS.map((which) => this.files![which]) : [];
    await Promise.all(files.map((file) => fsp.rm(file, { force: true }))).catch(() => { });
    if (this.tempDir) await fsp.rm(this.tempDir, { recursive: true, force: true }).catch(() => { });
  }
}
