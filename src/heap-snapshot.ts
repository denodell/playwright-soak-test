/**
 * Reader for the V8 heap snapshot format, the same JSON DevTools writes out of
 * Memory → take a heap snapshot.
 *
 * The format is three flat arrays and a dictionary:
 *
 *   snapshot.meta.node_fields   names the fields each node contributes, in order
 *   snapshot.meta.edge_fields   the same for edges
 *   nodes                       every node's fields, end to end, no separators
 *   edges                       every edge's fields, end to end
 *   strings                     names, referenced by index from nodes and edges
 *
 * Edges are stored in node order, so a node's edges start after the edges of
 * every node before it. Adding up the edge counts once up front gives the start
 * of each node's run. An edge's `to_node` is an offset into `nodes`, so divide
 * it by the field count to get a node number back.
 */

export type HeapNodeType =
  | 'hidden'
  | 'array'
  | 'string'
  | 'object'
  | 'code'
  | 'closure'
  | 'regexp'
  | 'number'
  | 'native'
  | 'synthetic'
  | 'concatenated string'
  | 'sliced string'
  | 'symbol'
  | 'bigint'
  | (string & {});

export type HeapEdgeType =
  | 'context'
  | 'element'
  | 'property'
  | 'internal'
  | 'hidden'
  | 'shortcut'
  | 'weak'
  | (string & {});

export interface RawHeapSnapshot {
  snapshot: {
    meta: {
      node_fields: string[];
      node_types: Array<string[] | string>;
      edge_fields: string[];
      edge_types: Array<string[] | string>;
      location_fields?: string[];
    };
    node_count?: number;
    edge_count?: number;
  };
  nodes: number[];
  edges: number[];
  strings: string[];
  /** Missing on older snapshots. */
  locations?: number[];
}

/** Lines and columns count from 1. */
export interface SourceLocation {
  url: string;
  line: number;
  column: number;
}

export interface HeapEdge {
  type: HeapEdgeType;
  /** The property, context variable or element index the edge is stored under. */
  name: string;
  /** Ordinal of the node the edge points at. */
  to: number;
}

/** One hop back up a retainer chain. The first step is the leaked object itself. */
export interface RetainerStep {
  node: number;
  edge: { type: HeapEdgeType; name: string } | null;
}

export interface Reached {
  /** What holds each node on its shortest way out. A starting point holds itself, and -1 is unreached. */
  holder: Int32Array;
  /** The edge from that holder. */
  viaEdge: Int32Array;
  /** The targets that could be reached, nearest first. */
  found: number[];
}

/** The root of every snapshot, and where a retainer walk ends. */
export const ROOT_NODE = 0;

export const DETACHED_PREFIX = 'Detached ';

export const ANONYMOUS = '(anonymous)';

/** The value the `detachedness` node field carries for a node off the page. */
export const DETACHED = 2;

function typeNames(entry: string[] | string | undefined): string[] {
  return Array.isArray(entry) ? entry : [];
}

function fieldOffset(fields: string[], name: string): number {
  const index = fields.indexOf(name);
  if (index < 0) {
    throw new Error(`[playwright-soak-test] heap snapshot has no "${name}" field`);
  }
  return index;
}

export class HeapSnapshot {
  readonly nodeCount: number;
  readonly edgeCount: number;

  private readonly nodes: number[];
  private readonly edges: number[];
  private readonly strings: string[];

  private readonly nodeFieldCount: number;
  private readonly edgeFieldCount: number;
  private readonly nodeTypes: string[];
  private readonly edgeTypes: string[];

  private readonly nodeTypeAt: number;
  private readonly nodeNameAt: number;
  private readonly nodeIdAt: number;
  private readonly nodeSelfSizeAt: number;
  private readonly nodeEdgeCountAt: number;
  /** -1 on snapshots old enough not to carry the field. */
  private readonly nodeDetachedAt: number;

  private readonly edgeTypeAt: number;
  private readonly edgeNameAt: number;
  private readonly edgeTargetAt: number;

  private readonly locations: number[];
  private readonly locationFieldCount: number;
  private readonly locationAt: { object: number; script: number; line: number; column: number };
  private locationOfNode: Map<number, number> | null = null;

  /** First edge ordinal belonging to each node, plus a terminator. */
  private readonly firstEdge: Uint32Array;

  // Built on first use, since a diff over node names never needs them.
  private retainerFirst: Uint32Array | null = null;
  private retainerNode: Uint32Array | null = null;
  private retainerEdge: Uint32Array | null = null;

  constructor(raw: RawHeapSnapshot) {
    const meta = raw.snapshot?.meta;
    if (!meta || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) {
      throw new Error('[playwright-soak-test] not a V8 heap snapshot');
    }

    this.nodes = raw.nodes;
    this.edges = raw.edges;
    this.strings = raw.strings ?? [];

    this.nodeFieldCount = meta.node_fields.length;
    this.edgeFieldCount = meta.edge_fields.length;
    this.nodeTypes = typeNames(meta.node_types[0]);
    this.edgeTypes = typeNames(meta.edge_types[0]);

    this.nodeTypeAt = fieldOffset(meta.node_fields, 'type');
    this.nodeNameAt = fieldOffset(meta.node_fields, 'name');
    this.nodeIdAt = fieldOffset(meta.node_fields, 'id');
    this.nodeSelfSizeAt = fieldOffset(meta.node_fields, 'self_size');
    this.nodeEdgeCountAt = fieldOffset(meta.node_fields, 'edge_count');
    this.nodeDetachedAt = meta.node_fields.indexOf('detachedness');

    this.edgeTypeAt = fieldOffset(meta.edge_fields, 'type');
    this.edgeNameAt = fieldOffset(meta.edge_fields, 'name_or_index');
    this.edgeTargetAt = fieldOffset(meta.edge_fields, 'to_node');

    const locationFields = meta.location_fields ?? [];
    this.locations = raw.locations ?? [];
    this.locationFieldCount = locationFields.length;
    this.locationAt = {
      object: locationFields.indexOf('object_index'),
      script: locationFields.indexOf('script_object_index'),
      line: locationFields.indexOf('line'),
      column: locationFields.indexOf('column'),
    };

    this.nodeCount = this.nodes.length / this.nodeFieldCount;
    this.edgeCount = this.edges.length / this.edgeFieldCount;

    this.firstEdge = new Uint32Array(this.nodeCount + 1);
    for (let i = 0; i < this.nodeCount; i++) {
      this.firstEdge[i + 1] = this.firstEdge[i]! + this.nodes[i * this.nodeFieldCount + this.nodeEdgeCountAt]!;
    }
  }

  nodeType(node: number): HeapNodeType {
    const index = this.nodes[node * this.nodeFieldCount + this.nodeTypeAt]!;
    return this.nodeTypes[index] ?? String(index);
  }

  nodeName(node: number): string {
    return this.strings[this.nodes[node * this.nodeFieldCount + this.nodeNameAt]!] ?? '';
  }

  /** Only stable from one snapshot to the next if `HeapProfiler` stayed on in between. */
  nodeId(node: number): number {
    return this.nodes[node * this.nodeFieldCount + this.nodeIdAt]!;
  }

  nodeSelfSize(node: number): number {
    return this.nodes[node * this.nodeFieldCount + this.nodeSelfSizeAt]!;
  }

  /** 0 unknown, 1 attached, 2 detached. Always 0 when the snapshot has no such field. */
  nodeDetachedness(node: number): number {
    if (this.nodeDetachedAt < 0) return 0;
    return this.nodes[node * this.nodeFieldCount + this.nodeDetachedAt]!;
  }

  nodeLocation(node: number): SourceLocation | null {
    const at = this.locationAt;
    if (Math.min(at.object, at.script, at.line, at.column) < 0) return null;

    // Built on first use, since only an unnamed function in a chain needs it.
    if (!this.locationOfNode) {
      this.locationOfNode = new Map();
      for (let i = 0; i < this.locations.length; i += this.locationFieldCount) {
        this.locationOfNode.set(this.locations[i + at.object]! / this.nodeFieldCount, i);
      }
    }

    const i = this.locationOfNode.get(node);
    if (i === undefined) return null;
    const script = this.nodeName(this.locations[i + at.script]! / this.nodeFieldCount);
    const url = /^system \/ Script \/ (.+)$/.exec(script)?.[1];
    if (!url) return null;
    // V8 counts from 0. Editors and stack traces count from 1.
    return { url, line: this.locations[i + at.line]! + 1, column: this.locations[i + at.column]! + 1 };
  }

  edgeTypeOf(edge: number): HeapEdgeType {
    const index = this.edges[edge * this.edgeFieldCount + this.edgeTypeAt]!;
    return this.edgeTypes[index] ?? String(index);
  }

  /** Element and hidden edges store an index here; everything else stores a string. */
  edgeName(edge: number): string {
    const raw = this.edges[edge * this.edgeFieldCount + this.edgeNameAt]!;
    const type = this.edgeTypeOf(edge);
    if (type === 'element' || type === 'hidden') return String(raw);
    return this.strings[raw] ?? '';
  }

  edgeTarget(edge: number): number {
    return this.edges[edge * this.edgeFieldCount + this.edgeTargetAt]! / this.nodeFieldCount;
  }

  /** Ordinals of the edges leaving `node`, as a half-open range. */
  edgeRange(node: number): [number, number] {
    return [this.firstEdge[node]!, this.firstEdge[node + 1]!];
  }

  edgesFrom(node: number): HeapEdge[] {
    const [from, to] = this.edgeRange(node);
    const out: HeapEdge[] = [];
    for (let e = from; e < to; e++) {
      out.push({ type: this.edgeTypeOf(e), name: this.edgeName(e), to: this.edgeTarget(e) });
    }
    return out;
  }

  retainersOf(node: number): Array<{ from: number; type: HeapEdgeType; name: string }> {
    this.buildRetainers();
    const first = this.retainerFirst!;
    const out: Array<{ from: number; type: HeapEdgeType; name: string }> = [];
    for (let i = first[node]!; i < first[node + 1]!; i++) {
      const edge = this.retainerEdge![i]!;
      out.push({ from: this.retainerNode![i]!, type: this.edgeTypeOf(edge), name: this.edgeName(edge) });
    }
    return out;
  }

  /** Counting sort of every edge by its target, in typed arrays rather than a map. */
  private buildRetainers(): void {
    if (this.retainerFirst) return;

    // How many edges point at each node, then a running total of those counts.
    const first = new Uint32Array(this.nodeCount + 1);
    for (let e = 0; e < this.edgeCount; e++) first[this.edgeTarget(e) + 1]!++;
    for (let n = 0; n < this.nodeCount; n++) first[n + 1]! += first[n]!;

    const cursor = first.slice();
    const retainerNode = new Uint32Array(this.edgeCount);
    const retainerEdge = new Uint32Array(this.edgeCount);
    for (let n = 0; n < this.nodeCount; n++) {
      const [from, to] = this.edgeRange(n);
      for (let e = from; e < to; e++) {
        const slot = cursor[this.edgeTarget(e)]!++;
        retainerNode[slot] = n;
        retainerEdge[slot] = e;
      }
    }

    this.retainerFirst = first;
    this.retainerNode = retainerNode;
    this.retainerEdge = retainerEdge;
  }

  /**
   * The shortest way out to every target in one pass, from the root and anything `startAt` picks.
   * `rank` puts a node off until everything ranked lower has been reached. Weak edges are skipped.
   */
  reachAll(
    targets: number[],
    {
      startAt,
      rank,
    }: { startAt: (node: number) => boolean; rank: (node: number) => number },
  ): Reached {
    const holder = new Int32Array(this.nodeCount).fill(-1);
    const viaEdge = new Int32Array(this.nodeCount);
    const order = new Uint32Array(this.nodeCount);
    const weak = this.edgeTypes.indexOf('weak');
    const later: number[][] = [];
    const found: number[] = [];
    const wanted = new Uint8Array(this.nodeCount);
    for (const node of targets) wanted[node] = 1;
    let count = 0;

    // A starting point is its own holder.
    for (let node = 0; node < this.nodeCount; node++) {
      if (node !== ROOT_NODE && !startAt(node)) continue;
      holder[node] = node;
      order[count++] = node;
    }

    for (let head = 0; found.length < targets.length; ) {
      while (head < count && found.length < targets.length) {
        const from = order[head++]!;
        if (wanted[from]) found.push(from);
        const end = this.firstEdge[from + 1]!;
        for (let edge = this.firstEdge[from]!; edge < end; edge++) {
          const to = this.edgeTarget(edge);
          if (holder[to] !== -1) continue;
          if (this.edges[edge * this.edgeFieldCount + this.edgeTypeAt] === weak) continue;
          holder[to] = from;
          viaEdge[to] = edge;
          const wait = rank(to);
          if (wait) (later[wait] ??= []).push(to);
          else order[count++] = to;
        }
      }
      const next = later.findIndex((nodes) => nodes?.length);
      if (next < 0) break;
      for (const node of later[next]!) order[count++] = node;
      later[next] = [];
    }

    return { holder, viaEdge, found };
  }

  /** Shortest chain back to the root, leaf first, or null. Weak edges are skipped. */
  retainerPath(
    node: number,
    {
      skipRetainer,
      stopAt,
    }: { skipRetainer?: (holder: number) => boolean; stopAt?: (holder: number) => boolean } = {},
  ): RetainerStep[] | null {
    if (node < 0 || node >= this.nodeCount) return null;
    this.buildRetainers();

    // A node with a parent has been seen. The leaked node is its own parent.
    const parent = new Int32Array(this.nodeCount).fill(-1);
    const viaEdge = new Int32Array(this.nodeCount);

    const queue = [node];
    parent[node] = node;
    let head = 0;
    let top = node === ROOT_NODE ? node : -1;

    while (head < queue.length && top < 0) {
      const current = queue[head++]!;
      const first = this.retainerFirst!;
      for (let i = first[current]!; i < first[current + 1]!; i++) {
        const holder = this.retainerNode![i]!;
        if (parent[holder] !== -1) continue;
        const edge = this.retainerEdge![i]!;
        if (this.edgeTypeOf(edge) === 'weak') continue;
        if (holder !== ROOT_NODE && skipRetainer?.(holder)) continue;

        parent[holder] = current;
        viaEdge[holder] = edge;

        if (holder === ROOT_NODE || stopAt?.(holder)) {
          top = holder;
          break;
        }
        queue.push(holder);
      }
    }

    if (top < 0) return null;

    const steps: RetainerStep[] = [];
    for (let current = top; ; current = parent[current]!) {
      const edge = viaEdge[current]!;
      steps.push({
        node: current,
        edge: current === node ? null : { type: this.edgeTypeOf(edge), name: this.edgeName(edge) },
      });
      if (current === node) break;
    }
    return steps.reverse();
  }
}

export function parseHeapSnapshot(json: string): HeapSnapshot {
  return new HeapSnapshot(JSON.parse(json) as RawHeapSnapshot);
}

/** Tag only, so `<div class="a">` and `<div id="b">` count as one class. */
function elementClass(name: string): string {
  const tag = /^<([a-zA-Z][\w-]*)/.exec(name);
  return tag ? `<${tag[1]!.toLowerCase()}>` : name || '(unnamed)';
}

/** DevTools adds "/ 3 entries" to some names, and the number changes run to run. */
function withoutEntryCount(name: string): string {
  return name.replace(/ \/ \d+ entries$/, '');
}

/**
 * Chromium marks detached nodes two ways. Current versions set `detachedness`
 * and name the node after its markup. Older ones put "Detached" in the name.
 */
export function detachedClassOf(snapshot: HeapSnapshot, node: number): string | null {
  const name = snapshot.nodeName(node);

  if (snapshot.nodeDetachedness(node) === DETACHED) {
    return name.startsWith(DETACHED_PREFIX)
      ? withoutEntryCount(name)
      : `${DETACHED_PREFIX}${elementClass(name)}`;
  }

  return snapshot.nodeType(node) === 'native' && name.startsWith(DETACHED_PREFIX)
    ? withoutEntryCount(name)
    : null;
}
