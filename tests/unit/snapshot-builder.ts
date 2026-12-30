import { HeapSnapshot, type RawHeapSnapshot } from '../../src/heap-snapshot.js';

const NODE_TYPES = ['hidden', 'array', 'string', 'object', 'code', 'closure', 'regexp', 'number',
  'native', 'synthetic'];
const EDGE_TYPES = ['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak'];

/** `[type, property name or element index, key of the node it points at]` */
export type EdgeSpec = [type: string, name: string | number, to: string];

export interface NodeSpec {
  type: string;
  name: string;
  /** Defaults to the node's position, so two graphs share ids only when asked to. */
  id?: number;
  detached?: boolean;
  edges?: EdgeSpec[];
  /** Where a function is defined, counting from 0 as V8 does, in the script node with that key. */
  location?: { script: string; line: number; column: number };
}

/**
 * Lays a graph written as an object out in V8's flat format, the first entry
 * being the root. Shorter to read than a hand-written fixture for a graph made
 * to reach one branch.
 */
export function rawSnapshot(graph: Record<string, NodeSpec>): RawHeapSnapshot {
  const keys = Object.keys(graph);
  const FIELDS = 6;
  const strings: string[] = [''];
  const stringIndex = (s: string): number => {
    const at = strings.indexOf(s);
    if (at >= 0) return at;
    strings.push(s);
    return strings.length - 1;
  };
  const nodes: number[] = [];
  const edges: number[] = [];
  const locations: number[] = [];

  keys.forEach((key, i) => {
    const spec = graph[key]!;
    const specEdges = spec.edges ?? [];
    nodes.push(
      NODE_TYPES.indexOf(spec.type),
      stringIndex(spec.name),
      spec.id ?? i + 1,
      0,
      specEdges.length,
      spec.detached ? 2 : 1,
    );
    if (spec.location) {
      const script = keys.indexOf(spec.location.script);
      if (script < 0) throw new Error(`no node ${spec.location.script}`);
      locations.push(i * FIELDS, script, script * FIELDS, spec.location.line, spec.location.column);
    }
    for (const [type, name, to] of specEdges) {
      const target = keys.indexOf(to);
      if (target < 0) throw new Error(`no node ${to}`);
      const isIndex = type === 'element' || type === 'hidden';
      edges.push(
        EDGE_TYPES.indexOf(type),
        isIndex ? Number(name) : stringIndex(String(name)),
        target * FIELDS,
      );
    }
  });

  return {
    snapshot: {
      meta: {
        node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'detachedness'],
        node_types: [NODE_TYPES, 'string', 'number', 'number', 'number', 'number'],
        edge_fields: ['type', 'name_or_index', 'to_node'],
        edge_types: [EDGE_TYPES, 'string_or_number', 'node'],
        ...(locations.length
          ? { location_fields: ['object_index', 'script_id', 'script_object_index', 'line', 'column'] }
          : {}),
      },
    },
    nodes,
    edges,
    strings,
    ...(locations.length ? { locations } : {}),
  };
}

/** The compact text Chrome writes, which `readHeapSnapshot` can read in chunks. */
export function chromeText(raw: RawHeapSnapshot): string {
  const { meta } = raw.snapshot;
  const counts = {
    node_count: raw.nodes.length / meta.node_fields.length,
    edge_count: raw.edges.length / meta.edge_fields.length,
  };
  return [
    `{"snapshot":${JSON.stringify({ meta, ...counts })}`,
    `"nodes":[${raw.nodes.join()}]`,
    `"edges":[${raw.edges.join()}]`,
    '"trace_function_infos":[]',
    '"trace_tree":[]',
    '"samples":[]',
    `"locations":[${(raw.locations ?? []).join()}]`,
    // Chrome 158 added this one, and it has negative numbers in it.
    '"scopes":[6,-2,0,0,0]',
    `"strings":${JSON.stringify(raw.strings)}}`,
  ].join(',\n');
}

export function snapshot(graph: Record<string, NodeSpec>): HeapSnapshot {
  return new HeapSnapshot(rawSnapshot(graph));
}

/** The ordinal of a node by its key in the graph it was built from. */
export function ordinal(graph: Record<string, NodeSpec>, key: string): number {
  return Object.keys(graph).indexOf(key);
}

export const root: NodeSpec = { type: 'synthetic', name: '(GC roots)' };
