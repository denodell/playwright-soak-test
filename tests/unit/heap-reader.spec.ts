import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { readHeapSnapshot, UnexpectedLayout, type ReadOptions } from '../../src/heap-reader.js';
import { parseHeapSnapshot, type HeapSnapshot } from '../../src/heap-snapshot.js';
import { chromeText, rawSnapshot, root } from './snapshot-builder.js';

let dir: string;
test.beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soak-reader-'));
});
test.afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function read(contents: string | Buffer, options?: ReadOptions): HeapSnapshot {
  const file = path.join(dir, 'test.heapsnapshot');
  fs.writeFileSync(file, contents);
  return readHeapSnapshot(file, options);
}

/** Everything the public methods return, to compare two readings of one file. */
function contentsOf(snapshot: HeapSnapshot) {
  return Array.from({ length: snapshot.nodeCount }, (_, node) => ({
    type: snapshot.nodeType(node),
    name: snapshot.nodeName(node),
    id: snapshot.nodeId(node),
    size: snapshot.nodeSelfSize(node),
    detachedness: snapshot.nodeDetachedness(node),
    location: snapshot.nodeLocation(node),
    edges: snapshot.edgesFrom(node),
  }));
}

const raw = rawSnapshot({
  root: { ...root, edges: [['element', 1, 'window']] },
  window: {
    type: 'object',
    name: 'Window / https://example.test/caf\u00e9',
    edges: [['property', 'quote " and \\', 'closure'], ['element', 12, 'closure'], ['hidden', 3, 'script']],
  },
  closure: {
    type: 'closure',
    name: '',
    edges: [['context', '\u6f22\u5b57 \u{1f600}', 'div']],
    location: { script: 'script', line: 3, column: 41 },
  },
  div: { type: 'native', name: '<div class="],}\\">', id: 4_000_000_001, detached: true },
  script: { type: 'code', name: 'system / Script / https://example.test/app.js' },
});
const text = chromeText(raw);
const wanted = contentsOf(parseHeapSnapshot(text));

test('reads what JSON.parse does, wherever the chunks fall', () => {
  for (let chunkBytes = 1; chunkBytes <= 64; chunkBytes++) {
    expect(contentsOf(read(text, { chunkBytes })), `${chunkBytes} bytes`).toEqual(wanted);
  }
  expect(contentsOf(read(text))).toEqual(wanted);
});

test('reads escaped characters, and a new line after each string as older versions write', () => {
  const escaped = text
    .replace(/[^\0-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .replace(/"strings":.*/s, (strings) => strings.replaceAll('","', '",\n"'));
  expect(escaped).toContain('\\ud83d\\ude00');
  for (const chunkBytes of [1, 2, 3, 5, 7, 64, 4096]) {
    expect(contentsOf(read(escaped, { chunkBytes }))).toEqual(wanted);
  }
});

test('a size over 4GB is kept whole, and so is a negative number', () => {
  const big = structuredClone(raw);
  big.nodes[3] = 2 ** 32;
  big.nodes[9] = 5_000_000_000;
  big.locations![3] = -1;
  const snapshot = read(chromeText(big));
  expect(snapshot.nodeSelfSize(0)).toBe(2 ** 32);
  expect(snapshot.nodeSelfSize(1)).toBe(5_000_000_000);
  expect(contentsOf(snapshot)).toEqual(contentsOf(parseHeapSnapshot(chromeText(big))));
});

test('a list longer than it first made room for is kept whole', () => {
  const long = structuredClone(raw);
  const real = long.locations as number[];
  // The last entry is the one that counts, so it has to survive the list growing.
  long.locations = [...Array.from({ length: 600 }, () => [24, 1, 0, 0, 0]).flat(), ...real];
  expect(contentsOf(read(chromeText(long)))).toEqual(wanted);
  long.locations[3] = -1;
  expect(contentsOf(read(chromeText(long)))).toEqual(wanted);
});

test('a file cut short anywhere is refused', () => {
  const bytes = Buffer.from(text);
  for (let length = 0; length < bytes.length; length++) {
    expect(() => read(bytes.subarray(0, length)), `${length} bytes`).toThrow(UnexpectedLayout);
  }
});

test('a damaged file is refused, or reads the same as JSON.parse reads it', () => {
  // One byte at a time, over the whole file. Refusing is fine, since JSON.parse then has a go.
  // What it must never do is give an answer JSON.parse wouldn't.
  const bytes = Buffer.from(text);
  let refused = 0;
  for (let at = 0; at < bytes.length; at++) {
    for (const damage of ['"', ',', ']', '}', '[', '0', '7', '-', ' ', '\\', 'x', '\n', '.']) {
      const damaged = Buffer.from(bytes);
      damaged[at] = damage.charCodeAt(0);
      let snapshot: HeapSnapshot;
      try {
        snapshot = read(damaged, { chunkBytes: 512 });
      } catch {
        refused++;
        continue;
      }
      expect(contentsOf(snapshot), `${damage} at ${at}`).toEqual(
        contentsOf(parseHeapSnapshot(damaged.toString('utf8'))),
      );
    }
  }
  expect(refused).toBeGreaterThan(bytes.length);
});

test('other layouts are refused, for JSON.parse to read', () => {
  const change = (from: string | RegExp, to: string): string => {
    expect(text).toMatch(from);
    return text.replace(from, to);
  };
  const layouts: Record<string, string> = {
    'spaced out': JSON.stringify(JSON.parse(text), null, 2),
    'keys in another order': `{"nodes":[],${text.slice(1)}`,
    'no counts': change(/,"node_count":\d+/, ''),
    'a count the file is too small for': change(/"node_count":\d+/, '"node_count":4000000000'),
    'a count that is off by one': change(/"edge_count":\d+/, '"edge_count":4'),
    'a trace tree with something in it': change('"trace_tree":[]', '"trace_tree":[1,0,[]]'),
    'a section that is not a list': change('"samples":[]', '"samples":{}'),
    'a section twice': change('"samples":[]', '"nodes":[]'),
    'an escaped key': change('"samples"', '"\\u0073amples"'),
    'no edges': change(/"edges":\[.*?\],/s, ''),
    'no strings': change(/,\n"strings":.*/s, '}'),
    'no field names': change('"node_fields"', '"fields"'),
    'a number too long to hold': change('"locations":[', '"locations":[99999999999999999999,'),
    'something after the end': `${text}{}`,
    'no nodes in the first 64KB': `{"snapshot":"${'x'.repeat(70_000)}"}`,
  };
  for (const [name, layout] of Object.entries(layouts)) {
    expect(() => read(layout), name).toThrow(UnexpectedLayout);
  }
  expect(contentsOf(read(`${text} \n`))).toEqual(wanted);
});

test('the fixtures, written to be read by eye, are refused too', () => {
  const fixtures = fileURLToPath(new URL('../fixtures', import.meta.url));
  for (const name of fs.readdirSync(fixtures).filter((f) => f.endsWith('.heapsnapshot'))) {
    expect(() => readHeapSnapshot(path.join(fixtures, name)), name).toThrow(UnexpectedLayout);
  }
});

test('it can be stopped between chunks', () => {
  let chunks = 0;
  const onChunk = (): void => {
    if (++chunks === 3) throw new Error('out of time');
  };
  expect(() => read(text, { chunkBytes: 100, onChunk })).toThrow('out of time');
  expect(chunks).toBe(3);
});

test('it says how much text there is before reading any', () => {
  const sizes: number[] = [];
  read(text, { chunkBytes: 10, onStrings: (bytes) => sizes.push(bytes) });
  expect(sizes).toEqual([Buffer.byteLength(text.slice(text.indexOf('"strings":[') + '"strings":['.length))]);
});
