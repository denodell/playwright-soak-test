import fs from 'node:fs';
import { HeapSnapshot, type NumberList, type RawHeapSnapshot } from './heap-snapshot.js';

/**
 * Reads a heap snapshot file a chunk at a time. The number arrays are over 90% of
 * the file and go straight into typed arrays, which take 4 bytes a number and sit
 * outside Node's heap. Only the strings go through `JSON.parse`, in batches.
 *
 * It accepts the compact JSON V8 writes, and throws `UnexpectedLayout` on anything
 * else rather than guess. The caller can then give the whole file to `JSON.parse`.
 */

const CHUNK_BYTES = 4 * 1024 * 1024;

// The part before `nodes` is about 1KB of field names.
const MAX_HEAD_BYTES = 64 * 1024;

const START = '{"snapshot":';
const NODES_KEY = '"nodes":[';

const MAX_UINT32 = 0xffffffff;

const QUOTE = 0x22;
const COMMA = 0x2c;
const MINUS = 0x2d;
const ZERO = 0x30;
const NINE = 0x39;
const COLON = 0x3a;
const OPEN_ARRAY = 0x5b;
const BACKSLASH = 0x5c;
const CLOSE_ARRAY = 0x5d;
const CLOSE_OBJECT = 0x7d;

const isSpace = (c: number): boolean => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;

export class UnexpectedLayout extends Error {}

export interface ReadOptions {
  chunkBytes?: number;
  /** Called before each chunk is read. Throwing from it stops the read. */
  onChunk?: () => void;
  /** Called with the most bytes the strings can take up, before any are read. */
  onStrings?: (bytes: number) => void;
}

class ChunkReader {
  readonly buffer: Buffer;
  readonly size: number;
  /** The unread part of `buffer`. */
  at = 0;
  end = 0;
  private taken = 0;

  constructor(
    private readonly fd: number,
    chunkBytes: number,
    private readonly onChunk?: () => void,
  ) {
    this.buffer = Buffer.allocUnsafe(chunkBytes);
    this.size = fs.fstatSync(fd).size;
  }

  get bytesLeft(): number {
    return this.size - this.taken + this.end - this.at;
  }

  /** Replaces the buffer with the next chunk, or returns false at the end of the file. */
  more(): boolean {
    this.onChunk?.();
    this.at = 0;
    this.end = fs.readSync(this.fd, this.buffer, 0, this.buffer.length, null);
    this.taken += this.end;
    return this.end > 0;
  }

  /** For the loops that can't finish without another chunk. */
  mustHaveMore(): void {
    if (!this.more()) throw new UnexpectedLayout('it ends partway through');
  }

  byte(): number {
    if (this.at === this.end) this.mustHaveMore();
    return this.buffer[this.at++]!;
  }

  byteAfterSpace(): number {
    let c = this.byte();
    while (isSpace(c)) c = this.byte();
    return c;
  }

  expect(wanted: number): void {
    if (this.byteAfterSpace() !== wanted) throw new UnexpectedLayout('its sections are not laid out as expected');
  }

  onlySpaceLeft(): boolean {
    for (;;) {
      if (this.at === this.end && !this.more()) return true;
      if (!isSpace(this.buffer[this.at++]!)) return false;
    }
  }
}

/** Everything up to and including `"nodes":[`. */
function readHead(input: ChunkReader): RawHeapSnapshot['snapshot'] {
  let text = '';
  // A quote inside a JSON string is escaped, so this can't match in the middle of one.
  while (!text.endsWith(NODES_KEY)) {
    const c = input.byte();
    text += String.fromCharCode(c);
    if (c > 0x7f || text.length > MAX_HEAD_BYTES || !text.startsWith(START.slice(0, text.length))) {
      throw new UnexpectedLayout('its header is not one V8 writes');
    }
  }
  const beforeComma = /^(.*),\s*$/s.exec(text.slice(0, -NODES_KEY.length));
  let head: Partial<RawHeapSnapshot>;
  try {
    head = JSON.parse(`${beforeComma?.[1]}}`);
  } catch {
    throw new UnexpectedLayout('its header is not one V8 writes');
  }
  const { snapshot, ...others } = head;
  if (!snapshot?.meta?.node_fields || !snapshot.meta.edge_fields || Object.keys(others).length) {
    throw new UnexpectedLayout('its header is not one V8 writes');
  }
  return snapshot;
}

/** Numbers up to the closing bracket. With `expected`, exactly that many. */
function readNumbers(input: ChunkReader, expected?: number): NumberList {
  // Each number takes a digit and a comma or bracket, so a damaged count can't ask for more
  // memory than the file could fill.
  if (expected !== undefined && !(expected * 2 <= input.size)) {
    throw new UnexpectedLayout('its counts do not match its size');
  }
  let out: Uint32Array | Float64Array = new Uint32Array(expected ?? 1024);
  let count = 0;
  let value = 0;
  let negative = false;
  let digits = false;
  let ended = false;

  for (;;) {
    const { buffer, end } = input;
    for (let i = input.at; i < end; i++) {
      const c = buffer[i]!;
      if (c >= ZERO && c <= NINE) {
        // `1 2` and `01` aren't JSON.
        if (ended || (digits && value === 0)) throw new UnexpectedLayout('it has a damaged number');
        value = value * 10 + (c - ZERO);
        digits = true;
      } else if (c === COMMA || c === CLOSE_ARRAY) {
        if (digits) {
          if (value > MAX_UINT32 || negative) {
            // A 4GB buffer's size, say, would wrap around to a small one.
            if (value > Number.MAX_SAFE_INTEGER) throw new UnexpectedLayout('it has a damaged number');
            if (out instanceof Uint32Array) out = Float64Array.from(out);
            if (negative) value = -value;
          }
          if (count === out.length && expected === undefined) {
            const grown: Uint32Array | Float64Array =
              out instanceof Uint32Array ? new Uint32Array(count * 2) : new Float64Array(count * 2);
            grown.set(out);
            out = grown;
          }
          out[count++] = value;
        } else if (c === COMMA || count > 0 || negative) {
          throw new UnexpectedLayout('it has a missing number');
        }
        if (c === CLOSE_ARRAY) {
          input.at = i + 1;
          if (expected !== undefined && count !== expected) {
            throw new UnexpectedLayout('its counts do not match its contents');
          }
          return count === out.length ? out : out.slice(0, count);
        }
        value = 0;
        negative = digits = ended = false;
      } else if (isSpace(c)) {
        ended = digits || negative;
      } else if (c === MINUS && !digits && !negative) {
        negative = true;
      } else {
        throw new UnexpectedLayout('it has something other than a number in a list of them');
      }
    }
    input.mustHaveMore();
  }
}

/** Strings up to the closing bracket, parsed a chunk's worth at a time. */
function readStrings(input: ChunkReader): string[] {
  const strings: string[] = [];
  // Whatever a chunk ends partway through, a string or even a character, waits here for the rest.
  let pending: Buffer[] = [];

  const parse = (last: Buffer): void => {
    let text = Buffer.concat([...pending, last]).toString('utf8');
    pending = [];
    if (strings.length) {
      // The comma after the last batch.
      if (!/^[ \n\r\t]*,/.test(text)) throw new UnexpectedLayout('its strings are damaged');
      text = text.slice(text.indexOf(',') + 1);
    }
    try {
      for (const string of JSON.parse(`[${text}]`) as string[]) strings.push(string);
    } catch {
      throw new UnexpectedLayout('its strings are damaged');
    }
  };

  let inString = false;
  let escaped = false;
  for (;;) {
    const { buffer, at, end } = input;
    let cut = at;
    for (let i = at; i < end; i++) {
      const c = buffer[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (c === BACKSLASH) escaped = true;
        else if (c === QUOTE) {
          inString = false;
          cut = i + 1;
        }
      } else if (c === QUOTE) {
        inString = true;
      } else if (c === CLOSE_ARRAY) {
        if (cut > at) parse(buffer.subarray(at, cut));
        // Nothing can come between the last string and the bracket.
        for (const rest of [...pending, buffer.subarray(cut, i)]) {
          if (!rest.every(isSpace)) throw new UnexpectedLayout('its strings are damaged');
        }
        input.at = i + 1;
        return strings;
      }
    }
    if (cut > at) parse(buffer.subarray(at, cut));
    // Copied, because the next chunk goes into the same buffer.
    if (cut < end) pending.push(Buffer.from(buffer.subarray(cut, end)));
    input.mustHaveMore();
  }
}

function readKey(input: ChunkReader): string {
  input.expect(QUOTE);
  let key = '';
  for (let c = input.byte(); c !== QUOTE && key.length < 100; c = input.byte()) {
    key += String.fromCharCode(c);
  }
  // Any other name could hold an escape, or something JSON doesn't allow.
  if (!/^[a-z_]+$/.test(key)) throw new UnexpectedLayout('its sections are not laid out as expected');
  input.expect(COLON);
  input.expect(OPEN_ARRAY);
  return key;
}

export function readHeapSnapshot(file: string, options: ReadOptions = {}): HeapSnapshot {
  const fd = fs.openSync(file, 'r');
  try {
    const input = new ChunkReader(fd, options.chunkBytes ?? CHUNK_BYTES, options.onChunk);
    const snapshot = readHead(input);
    const { meta } = snapshot;
    // A missing count makes NaN, which no size check passes.
    const expected = new Map([
      ['nodes', Number(snapshot.node_count) * meta.node_fields.length],
      ['edges', Number(snapshot.edge_count) * meta.edge_fields.length],
    ]);

    const numbers = new Map<string, NumberList>();
    let strings: string[] | null = null;
    // `readHead` has already read the first key.
    for (let key = 'nodes'; ; key = readKey(input)) {
      if (key === 'snapshot' || numbers.has(key) || (key === 'strings' && strings)) {
        throw new UnexpectedLayout('it has a section twice');
      }
      if (key === 'strings') {
        options.onStrings?.(input.bytesLeft);
        strings = readStrings(input);
      } else {
        const list = readNumbers(input, expected.get(key));
        // Only the names are remembered for sections the diagnosis doesn't use.
        numbers.set(key, expected.has(key) || key === 'locations' ? list : []);
      }
      const next = input.byteAfterSpace();
      if (next === CLOSE_OBJECT) break;
      if (next !== COMMA) throw new UnexpectedLayout('its sections are not laid out as expected');
    }

    const nodes = numbers.get('nodes');
    const edges = numbers.get('edges');
    if (!nodes || !edges || !strings || !input.onlySpaceLeft()) {
      throw new UnexpectedLayout('its sections are not laid out as expected');
    }
    return new HeapSnapshot({ snapshot, nodes, edges, strings, locations: numbers.get('locations') });
  } finally {
    fs.closeSync(fd);
  }
}
