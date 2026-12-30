import { expect, test } from '@playwright/test';
import {
  buildRetainerPath,
  diffDigest,
  diffSnapshots,
  digestBaseline,
  growthNameOf,
  pathForNode,
} from '../../src/heap-analysis.js';
import { detachedClassOf, HeapSnapshot, parseHeapSnapshot } from '../../src/heap-snapshot.js';
import { ordinal, rawSnapshot, root, snapshot, type NodeSpec } from './snapshot-builder.js';

// Small graphs, each built to reach a case the hand-written fixtures don't.

function pathTo(graph: Record<string, NodeSpec>, key: string) {
  const heap = snapshot(graph);
  return buildRetainerPath(heap, heap.retainerPath(ordinal(graph, key))!);
}

test.describe('reading a snapshot', () => {
  test('refuses JSON that is not a heap snapshot', () => {
    expect(() => parseHeapSnapshot('{}')).toThrow('not a V8 heap snapshot');
    expect(() => parseHeapSnapshot('{"snapshot":{"meta":{}},"nodes":{}}')).toThrow(
      'not a V8 heap snapshot',
    );
  });

  test('names the field a snapshot is missing', () => {
    const raw = rawSnapshot({ root });
    raw.snapshot.meta.node_fields = raw.snapshot.meta.node_fields.filter((f) => f !== 'id');
    expect(() => new HeapSnapshot(raw)).toThrow('heap snapshot has no "id" field');
  });

  test('copes with a type list or string table it does not recognize', () => {
    const raw = rawSnapshot({
      root: { ...root, edges: [['property', 'x', 'thing']] },
      thing: { type: 'object', name: 'Thing' },
    });
    raw.snapshot.meta.node_types[0] = 'not a list';
    raw.snapshot.meta.edge_types[0] = 'not a list';
    const heap = new HeapSnapshot(raw);
    // The type falls back to its number, which still tells two types apart.
    expect(heap.nodeType(1)).toBe('3');
    expect(heap.edgeTypeOf(0)).toBe('2');

    const bare = rawSnapshot({ root: { ...root, edges: [['property', 'x', 'thing']] }, thing: root });
    delete (bare as { strings?: string[] }).strings;
    const unnamed = new HeapSnapshot(bare);
    expect(unnamed.nodeName(1)).toBe('');
    expect(unnamed.edgeName(0)).toBe('');
  });

  test('the root’s own chain is the root alone', () => {
    expect(snapshot({ root }).retainerPath(0)).toEqual([{ node: 0, edge: null }]);
  });

  test('a node outside the snapshot has no path', () => {
    const heap = snapshot({ root });
    expect(heap.retainerPath(-1)).toBeNull();
    expect(heap.retainerPath(5)).toBeNull();
  });

  test('a detached node named in the old style keeps its name, less the entry count', () => {
    const heap = snapshot({
      root,
      old: { type: 'native', name: 'Detached HTMLDivElement / 3 entries', detached: true },
      unnamed: { type: 'native', name: '', detached: true },
      text: { type: 'native', name: 'some text', detached: true },
    });
    expect(detachedClassOf(heap, 1)).toBe('Detached HTMLDivElement');
    expect(detachedClassOf(heap, 2)).toBe('Detached (unnamed)');
    expect(detachedClassOf(heap, 3)).toBe('Detached some text');
  });
});

test.describe('growthNameOf', () => {
  test('counts an unnamed closure as anonymous and leaves a detached object to the DOM count', () => {
    const heap = snapshot({
      root,
      fn: { type: 'closure', name: '' },
      wrapper: { type: 'object', name: 'HTMLDivElement', detached: true },
    });
    expect(growthNameOf(heap, 1)).toBe('closure (anonymous)');
    expect(growthNameOf(heap, 2)).toBeNull();
  });
});

test.describe('buildRetainerPath', () => {
  test('names an unnamed leaked object by its type, and an unnamed function as anonymous', () => {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'window']] },
      window: {
        type: 'native',
        name: 'Window / https://example.test',
        edges: [['property', 'cb', 'fn'], ['property', 'onTick', 'callback']],
      },
      fn: { type: 'closure', name: '', edges: [['context', 'held', 'leaf']] },
      leaf: { type: 'object', name: '', detached: true },
      callback: { type: 'closure', name: '' },
    };
    expect(pathTo(graph, 'leaf')).toEqual([
      { node: 'Window', edge: { type: 'property', name: 'cb' } },
      { node: '(anonymous)', kind: 'closure', edge: { type: 'context', name: 'held' } },
      { node: '(object)' },
    ]);
    expect(pathTo(graph, 'callback')).toEqual([
      { node: 'Window', edge: { type: 'property', name: 'onTick' } },
      { node: '(anonymous)', kind: 'closure' },
    ]);
  });

  test('keeps only the unnamed function nearest the leak, since the rest are usually a framework’s', () => {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'window']] },
      window: { type: 'native', name: 'Window / https://example.test', edges: [['property', 'store', 'outer']] },
      outer: { type: 'closure', name: '', edges: [['context', 'listeners', 'inner']] },
      inner: { type: 'closure', name: '', edges: [['context', 'row', 'leaf']] },
      leaf: { type: 'native', name: '<li>', detached: true },
    };
    expect(pathTo(graph, 'leaf')).toEqual([
      // The outer one folds into the window, and passes up the variable it held.
      { node: 'Window', edge: { type: 'context', name: 'listeners' } },
      { node: '(anonymous)', kind: 'closure', edge: { type: 'context', name: 'row' } },
      { node: '<li>' },
    ]);
  });

  // A minified callback, where V8 counts lines and columns from 0.
  const script = 'system / Script / http://localhost:4173/assets/index-B3f9xK.js';
  const minified: Record<string, NodeSpec> = {
    root: { ...root, edges: [['element', 1, 'window']] },
    window: {
      type: 'native',
      name: 'Window / http://localhost:4173',
      edges: [['element', 1, 'listener'], ['property', 'onSave', 'named'], ['property', 'lost', 'unplaced']],
    },
    listener: { type: 'native', name: 'EventListener', edges: [['element', 1, 'callback']] },
    callback: {
      type: 'closure',
      name: '',
      location: { script: 'script', line: 3, column: 505 },
      edges: [['context', 'e', 'hint']],
    },
    hint: { type: 'native', name: '<p class="filters-hint">', detached: true },
    named: {
      type: 'closure',
      name: 'onSave',
      location: { script: 'script', line: 9, column: 12 },
      edges: [['context', 'form', 'form']],
    },
    form: { type: 'native', name: '<form>', detached: true },
    unplaced: {
      type: 'closure',
      name: '',
      location: { script: 'eval', line: 0, column: 0 },
      edges: [['context', 'cell', 'cell']],
    },
    cell: { type: 'native', name: '<td>', detached: true },
    script: { type: 'hidden', name: script },
    eval: { type: 'hidden', name: '' },
  };

  test('says where an unnamed function is defined, counting from 1', () => {
    expect(pathTo(minified, 'hint')).toEqual([
      { node: 'Window' },
      { node: 'EventListener' },
      {
        node: '(anonymous)',
        kind: 'closure',
        edge: { type: 'context', name: 'e' },
        location: { url: 'http://localhost:4173/assets/index-B3f9xK.js', line: 4, column: 506 },
      },
      { node: '<p class="filters-hint">' },
    ]);
  });

  test('leaves the location off a function with a name, or one in a script with no URL', () => {
    expect(pathTo(minified, 'form').find((hop) => hop.kind === 'closure')).toEqual({
      node: 'onSave', kind: 'closure', edge: { type: 'context', name: 'form' },
    });
    expect(pathTo(minified, 'cell').find((hop) => hop.kind === 'closure')).toEqual({
      node: '(anonymous)', kind: 'closure', edge: { type: 'context', name: 'cell' },
    });
  });

  test('a function the snapshot has no location for has none', () => {
    const heap = snapshot(minified);
    expect(heap.nodeLocation(ordinal(minified, 'window'))).toBeNull();
    expect(snapshot({ root }).nodeLocation(0)).toBeNull();
  });

  test('a DOM wrapper and the object behind it read as one window, not two', () => {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'native']] },
      native: { type: 'native', name: 'Window / https://example.test', edges: [['internal', 'js', 'js']] },
      js: { type: 'object', name: 'Window', edges: [['property', 'cache', 'leaf']] },
      leaf: { type: 'native', name: '<li>', detached: true },
    };
    expect(pathTo(graph, 'leaf')).toEqual([
      { node: 'Window', edge: { type: 'property', name: 'cache' } },
      { node: '<li>' },
    ]);
  });

  test('an object literal reached by index joins the name above as [index]', () => {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'window']] },
      window: { type: 'native', name: 'Window / https://example.test', edges: [['property', 'rows', 'list']] },
      list: { type: 'object', name: 'Object', edges: [['element', 2, 'leaf']] },
      leaf: { type: 'native', name: '<li>', detached: true },
    };
    expect(pathTo(graph, 'leaf')).toEqual([
      { node: 'Window', edge: { type: 'property', name: 'rows[2]' } },
      { node: '<li>' },
    ]);
  });

  test('an object literal with no name on either side just drops out', () => {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'window']] },
      window: { type: 'native', name: 'Window / https://example.test', edges: [['internal', 'x', 'a']] },
      a: { type: 'object', name: 'Object', edges: [['property', 'b', 'b']] },
      b: { type: 'object', name: 'Object', edges: [['internal', 'y', 'leaf']] },
      leaf: { type: 'native', name: '<li>', detached: true },
    };
    expect(pathTo(graph, 'leaf')).toEqual([{ node: 'Window' }, { node: '<li>' }]);
  });

  test('a module with no generator passes its own slot up', () => {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'window']] },
      window: { type: 'native', name: 'Window / https://example.test', edges: [['property', 'lazy', 'mod']] },
      mod: { type: 'object', name: 'Module', edges: [['property', 'panel', 'leaf']] },
      leaf: { type: 'native', name: '<section>', detached: true },
    };
    expect(pathTo(graph, 'leaf')).toEqual([
      { node: 'Window', edge: { type: 'property', name: 'panel' } },
      { node: '<section>' },
    ]);
  });

  test('a module held without a name leaves the hop above without one', () => {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'window']] },
      window: { type: 'native', name: 'Window / https://example.test', edges: [['property', 'lazy', 'mod']] },
      mod: { type: 'object', name: 'Module', edges: [['internal', 'x', 'leaf']] },
      leaf: { type: 'native', name: '<section>', detached: true },
    };
    expect(pathTo(graph, 'leaf')).toEqual([{ node: 'Window' }, { node: '<section>' }]);
  });

  test('a module straight off the root has nothing above it to pass its slot to', () => {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'mod']] },
      mod: { type: 'object', name: 'Module', edges: [['property', 'panel', 'leaf']] },
      leaf: { type: 'native', name: '<section>', detached: true },
    };
    expect(pathTo(graph, 'leaf')).toEqual([{ node: '<section>' }]);
  });

  test('a pending timer held without a name has no slot either', () => {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'window']] },
      window: { type: 'native', name: 'Window / https://example.test', edges: [['property', '__pwClock', 'clock']] },
      clock: { type: 'object', name: 'ClockController', edges: [['internal', 'x', 'fn']] },
      fn: { type: 'closure', name: 'tick', edges: [['context', 'tile', 'leaf']] },
      leaf: { type: 'native', name: '<div>', detached: true },
    };
    expect(pathTo(graph, 'leaf')).toEqual([
      { node: 'a pending timer', kind: 'timer' },
      { node: 'tick', kind: 'closure', edge: { type: 'context', name: 'tile' } },
      { node: '<div>' },
    ]);
  });
});

test.describe('pathForNode', () => {
  const chainTo = (graph: Record<string, NodeSpec>, key: string) =>
    pathForNode(snapshot(graph), ordinal(graph, key));

  test('a node nothing leads to has no path', () => {
    const graph: Record<string, NodeSpec> = {
      root,
      island: { type: 'native', name: '<li>', detached: true },
    };
    expect(chainTo(graph, 'island')).toEqual([]);
  });

  test('takes a path through V8’s own roots when there is no other', () => {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'handles']] },
      handles: { type: 'synthetic', name: '(Global handles)', edges: [['element', 0, 'leaf']] },
      leaf: { type: 'native', name: '<li>', detached: true },
    };
    expect(chainTo(graph, 'leaf')).toEqual([{ node: '<li>' }]);
  });

  // Chrome 158's chain for a listener left on the window. The root only links to
  // (GC roots), and Blink's objects are named after their C++ classes.
  const newerChrome: Record<string, NodeSpec> = {
    root: { ...root, edges: [['element', 1, 'handles']] },
    handles: { type: 'synthetic', name: '(Global handles)', edges: [['internal', '13 / DevTools console', 'injected']] },
    injected: { type: 'object', name: 'InjectedScript', edges: [['property', 'window', 'window']] },
    window: { type: 'native', name: 'Window / https://example.test', edges: [['element', 23, 'targetData']] },
    targetData: { type: 'native', name: 'blink::EventTargetData', edges: [['element', 14, 'map']] },
    map: {
      type: 'native',
      name: 'blink::HeapVectorBacking<std::pair<blink::AtomicString, cppgc::internal::BasicMember<blink::BasicHeapVector<blink::RegisteredEventListener>>>>',
      edges: [['element', 1, 'vector']],
    },
    vector: {
      type: 'native',
      name: 'blink::BasicHeapVector<blink::internal::HeapCollectionType::kGCed, cppgc::internal::BasicMember<blink::RegisteredEventListener>, 1>',
      edges: [['element', 20, 'registered']],
    },
    registered: { type: 'native', name: 'blink::RegisteredEventListener', edges: [['element', 1, 'listener']] },
    listener: { type: 'native', name: 'EventListener', edges: [['element', 1, 'v8Listener']] },
    v8Listener: { type: 'native', name: 'V8EventListener', edges: [['element', 1, 'onResize']] },
    onResize: { type: 'closure', name: 'onResize', edges: [['internal', 'context', 'scope']] },
    scope: { type: 'object', name: 'system / Context / scope @63261', edges: [['context', 'root', 'drawer']] },
    drawer: { type: 'native', name: '<section class="report-drawer">', detached: true },
  };

  test('starts at the window when the root has no link to it', () => {
    expect(chainTo(newerChrome, 'drawer')).toEqual([
      { node: 'Window' },
      { node: 'EventListener' },
      { node: 'onResize', kind: 'closure', edge: { type: 'context', name: 'root' } },
      { node: '<section class="report-drawer">' },
    ]);
  });

  test('leaves out the C++ containers Blink keeps listeners in', () => {
    const names = pathTo(newerChrome, 'drawer').map((hop) => hop.node);
    expect(names.some((name) => name.includes('::') || name.includes('Heap'))).toBe(false);
    expect(names).not.toContain('RegisteredEventListener');
  });

  test('names the window the same when Chrome says which kind of global it is', () => {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'handles']] },
      handles: { type: 'synthetic', name: '(Global handles)', edges: [['internal', 2, 'global']] },
      global: {
        type: 'object',
        name: 'Window [JSGlobalObject] / https://example.test',
        edges: [['property', 'lastPanel', 'leaf']],
      },
      leaf: { type: 'native', name: '<li>', detached: true },
    };
    expect(chainTo(graph, 'leaf')).toEqual([
      { node: 'Window', edge: { type: 'property', name: 'lastPanel' } },
      { node: '<li>' },
    ]);
  });

  test('shortens the C++ name of an object Blink keeps for itself, and marks it', () => {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'window']] },
      window: { type: 'native', name: 'Window / https://example.test', edges: [['element', 3, 'document']] },
      document: { type: 'native', name: 'HTMLDocument', edges: [['element', 7, 'undo']] },
      undo: { type: 'native', name: 'blink::UndoStack', edges: [['element', 1, 'steps']] },
      steps: { type: 'native', name: 'WTF::Deque<blink::Member<blink::UndoStep>>', edges: [['element', 0, 'step']] },
      step: { type: 'native', name: 'blink::UndoStep', edges: [['element', 2, 'leaf']] },
      leaf: { type: 'native', name: '<p>', detached: true },
    };
    expect(chainTo(graph, 'leaf')).toEqual([
      { node: 'Window' },
      { node: 'HTMLDocument' },
      { node: 'UndoStack', kind: 'browser' },
      { node: 'UndoStep', kind: 'browser' },
      { node: '<p>' },
    ]);
  });

  test('and through DevTools’ detached grouping as a last resort', () => {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'group']] },
      group: { type: 'native', name: 'Detached DOM tree / 1 entries', edges: [['element', 0, 'leaf']] },
      leaf: { type: 'native', name: '<li>', detached: true },
    };
    expect(chainTo(graph, 'leaf')).toEqual([
      { node: 'Detached DOM tree / 1 entries', kind: 'browser' },
      { node: '<li>' },
    ]);
  });
});

test.describe('diffDigest', () => {
  test('out of time before the first walk, it keeps the counts and says why the chains are missing', () => {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'window']] },
      window: {
        type: 'native',
        name: 'Window / https://example.test',
        edges: [['property', 'a', 'one'], ['property', 'b', 'two']],
      },
      one: { type: 'native', name: '<li>', detached: true },
      two: { type: 'native', name: '<li>', detached: true },
    };
    const before = digestBaseline(snapshot({ root }));
    const diagnosis = diffDigest(before, snapshot(graph), { outOfTime: () => true, limit: "the test's timeout" });

    expect(diagnosis.detached).toEqual([
      { className: 'Detached <li>', baseline: 0, after: 2, delta: 2, retainerPath: [] },
    ]);
    expect(diagnosis.note).toBe("Diagnosis ran past the test's timeout, so not every chain was walked.");
  });
});

test.describe('which node stands for a class', () => {
  type Edges = NonNullable<NodeSpec['edges']>;

  /** A window holding `cached` sections in an array and `leaked` ones through resize listeners. */
  function page({ cached = 0, leaked = 0 }: { cached?: number; leaked?: number }) {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'window']] },
      window: { type: 'native', name: 'Window / https://example.test' },
      cache: { type: 'object', name: 'Array' },
    };
    const windowEdges: Edges = [['property', 'keptOnPurpose', 'cache']];
    const cacheEdges: Edges = [];
    for (let i = 0; i < cached; i++) {
      graph[`kept${i}`] = { type: 'native', name: '<section>', detached: true };
      cacheEdges.push(['element', i, `kept${i}`]);
    }
    for (let i = 0; i < leaked; i++) {
      graph[`listener${i}`] = { type: 'native', name: 'EventListener', edges: [['element', 1, `fn${i}`]] };
      graph[`fn${i}`] = { type: 'closure', name: 'onResize', edges: [['context', 'panel', `gone${i}`]] };
      graph[`gone${i}`] = { type: 'native', name: '<section>', detached: true, edges: [['element', 1, `text${i}`]] };
      graph[`text${i}`] = { type: 'native', name: '<p>', detached: true };
      windowEdges.push(['element', 10 + i, `listener${i}`]);
    }
    graph.window!.edges = windowEdges;
    graph.cache!.edges = cacheEdges;
    return snapshot(graph);
  }

  const chainOf = (before: HeapSnapshot, after: HeapSnapshot, className = 'Detached <section>') =>
    diffSnapshots(before, after).detached
      .find((d) => d.className === className)!
      .retainerPath.map((hop) => hop.node + (hop.edge ? `.${hop.edge.name}` : ''));

  const LISTENER = ['Window', 'EventListener', 'onResize.panel', '<section>'];

  test('leaves a cache the page keeps alone, and names the listener that leaked', () => {
    expect(chainOf(page({ cached: 1 }), page({ cached: 1, leaked: 6 }))).toEqual(LISTENER);
  });

  test('finds a steady leak that was already going at the baseline', () => {
    expect(chainOf(page({ cached: 20, leaked: 5 }), page({ cached: 20, leaked: 11 }))).toEqual(LISTENER);
  });

  test('goes by which grew most when the cache grew a little too', () => {
    expect(chainOf(page({ cached: 1, leaked: 5 }), page({ cached: 3, leaked: 11 }))).toEqual(LISTENER);
    expect(chainOf(page({ cached: 1, leaked: 5 }), page({ cached: 9, leaked: 7 }))).toEqual([
      // The first slot that was empty at the baseline.
      'Window.keptOnPurpose', 'Array.1', '<section>',
    ]);
  });

  test('gives what is inside a leaked element the same chain, one step longer', () => {
    expect(chainOf(page({ cached: 1 }), page({ cached: 1, leaked: 6 }), 'Detached <p>'))
      .toEqual([...LISTENER, '<p>']);
  });

  /** One window property per section. */
  function globals(names: string[], more: Record<string, NodeSpec> = {}, edges: Edges = []) {
    const graph: Record<string, NodeSpec> = {
      root: { ...root, edges: [['element', 1, 'window']] },
      window: {
        type: 'native',
        name: 'Window / https://example.test',
        edges: [...names.map((name): Edges[number] => ['property', name, name]), ...edges],
      },
      ...more,
    };
    for (const name of names) graph[name] = { type: 'native', name: '<section>', detached: true };
    return snapshot(graph);
  }

  test('counts globals that only differ by a number, or are all new, as one leak', () => {
    const cache = (size: number): [Record<string, NodeSpec>, Edges] => {
      const items = Array.from({ length: size }, (_, i) => `item${i}`);
      return [{
        cache: { type: 'object', name: 'Set', edges: items.map((key): Edges[number] => ['internal', key, key]) },
        ...Object.fromEntries(items.map((key) => [key, { type: 'native', name: '<section>', detached: true }])),
      }, [['property', 'cache', 'cache']]];
    };
    expect(chainOf(globals([], ...cache(1)), globals(['cb_1', 'cb_2', 'cb_3'], ...cache(3))))
      .toEqual(['Window.cb_1', '<section>']);
    expect(chainOf(globals(['cb_qk'], ...cache(1)), globals(['cb_qk', 'cb_xf', 'cb_az', 'cb_pd'], ...cache(3))))
      .toEqual(['Window.cb_xf', '<section>']);
  });

  test('tells apart two functions with the same name by where they are defined', () => {
    const listeners = (kept: number, leaked: number): HeapSnapshot => {
      const graph: Record<string, NodeSpec> = {
        root: { ...root, edges: [['element', 1, 'window']] },
        window: { type: 'native', name: 'Window / https://example.test' },
        script: { type: 'hidden', name: 'system / Script / https://example.test/app.js' },
      };
      const edges: Edges = [];
      const add = (key: string, line: number): void => {
        graph[key] = {
          type: 'closure', name: '', location: { script: 'script', line, column: 0 },
          edges: [['context', 'el', `${key}-el`]],
        };
        graph[`${key}-el`] = { type: 'native', name: '<section>', detached: true };
        edges.push(['element', edges.length, key]);
      };
      for (let i = 0; i < kept; i++) add(`kept${i}`, 9);
      for (let i = 0; i < leaked; i++) add(`leaked${i}`, 19);
      graph.window!.edges = edges;
      return snapshot(graph);
    };
    const [section] = diffSnapshots(listeners(3, 0), listeners(3, 4)).detached;
    expect(section!.retainerPath.at(-2)!.location!.line).toBe(20);
  });

  test('follows a linked list to the item nearest the root', () => {
    const list = (length: number): HeapSnapshot => {
      const graph: Record<string, NodeSpec> = {
        root: { ...root, edges: [['element', 1, 'window']] },
        window: { type: 'native', name: 'Window / https://example.test', edges: [['property', 'list', 'item0']] },
      };
      for (let i = 0; i < length; i++) {
        graph[`item${i}`] = {
          type: 'object', name: 'Item',
          edges: [['property', 'el', `el${i}`], ...(i + 1 < length ? [['property', 'next', `item${i + 1}`] as Edges[number]] : [])],
        };
        graph[`el${i}`] = { type: 'native', name: '<section>', detached: true };
      }
      return snapshot(graph);
    };
    expect(chainOf(list(2), list(9))).toEqual(['Window.list', 'Item.el', '<section>']);
  });

  test('prints no chain when most of the growth is in nodes nothing leads to', () => {
    const island = { type: 'native', name: '<section>', detached: true };
    expect(chainOf(globals([]), globals(['lastPanel'], { a: island, b: island }))).toEqual([]);
  });

  test('counts what only V8’s roots or DevTools’ grouping node lead to', () => {
    const graph = (size: number): HeapSnapshot => {
      const items = Array.from({ length: size }, (_, i) => `item${i}`);
      const toItems = items.map((key, i): Edges[number] => ['element', i, key]);
      return snapshot({
        root: { ...root, edges: [['element', 1, 'group'], ['element', 2, 'handles']] },
        group: { type: 'native', name: 'Detached DOM tree / 9 entries', edges: [...toItems, ['element', 99, 'grouped']] },
        handles: { type: 'synthetic', name: '(Global handles)', edges: toItems },
        grouped: { type: 'native', name: '<nav>', detached: true },
        ...Object.fromEntries(items.map((key) => [key, { type: 'native', name: '<section>', detached: true }])),
      });
    };
    // The handles are tried before the grouping node, which is only there to hold them all.
    expect(chainOf(graph(1), graph(4))).toEqual(['<section>']);
  });
});
