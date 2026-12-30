import fs from 'node:fs';
import os from 'node:os';

/** What the machine says about its memory. Tests swap it for one with other answers. */
export interface MemorySource {
  platform: string;
  total: number;
  free: number;
  /** The container's limit. Undefined, zero or past `total` when there isn't one, by Node version. */
  limit: number | undefined;
  /** What the container has left under its limit. Missing before Node 20.13. */
  underLimit: number | undefined;
  readText: (file: string) => string;
}

const thisMachine = (): MemorySource => ({
  platform: process.platform,
  total: os.totalmem(),
  free: os.freemem(),
  limit: process.constrainedMemory(),
  underLimit: process.availableMemory?.(),
  readText: (file) => fs.readFileSync(file, 'utf8'),
});

/**
 * A container's use counts the files it has read and written lately, the snapshots
 * among them. The kernel drops those when memory runs short, so they're free too.
 */
function containerFileCache(readText: MemorySource['readText']): number {
  try {
    const groups = readText('/proc/self/cgroup');
    const v1 = /^\d+:memory:(.*)$/m.exec(groups);
    const stat = v1
      ? readText(`/sys/fs/cgroup/memory${v1[1]}/memory.stat`)
      : readText(`/sys/fs/cgroup${/^0::(.*)$/m.exec(groups)![1]}/memory.stat`);
    const fields = v1 ? /^total_(?:in)?active_file (\d+)$/gm : /^(?:in)?active_file (\d+)$/gm;
    return [...stat.matchAll(fields)].reduce((sum, [, bytes]) => sum + Number(bytes), 0);
  } catch {
    // Not laid out like this everywhere. Counting the cache as used is the safe side.
    return 0;
  }
}

/** Memory this process could still take, or null when a container won't say. */
export function availableMemoryBytes(source: MemorySource = thisMachine()): number | null {
  const { platform, total, free, limit, underLimit } = source;
  // macOS keeps almost nothing free on a healthy machine, and swaps rather than kill a process.
  if (platform === 'darwin') return total / 2;
  if (!limit || limit >= total) return free;
  if (underLimit === undefined) return null;
  return Math.min(free, underLimit + containerFileCache(source.readText));
}
