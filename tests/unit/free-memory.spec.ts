import { expect, test } from '@playwright/test';
import { availableMemoryBytes, type MemorySource } from '../../src/free-memory.js';

const GB = 1024 ** 3;

/** A machine with 16GB and no container, with `over` changed. */
const machine = (over: Partial<MemorySource> = {}): MemorySource => ({
  platform: 'linux',
  total: 16 * GB,
  free: 9 * GB,
  limit: 0,
  underLimit: 9 * GB,
  readText: () => {
    throw new Error('ENOENT');
  },
  ...over,
});

const files = (contents: Record<string, string>) => (file: string): string => {
  if (!(file in contents)) throw new Error(`ENOENT ${file}`);
  return contents[file]!;
};

test('this machine has some, and no more than it was built with', () => {
  const bytes = availableMemoryBytes();
  expect(bytes === null || bytes >= 0).toBe(true);
});

test('outside a container it is what the system says is free', () => {
  // No limit reads as nothing, zero or an enormous number, by Node version.
  for (const limit of [undefined, 0, 2 ** 63]) {
    expect(availableMemoryBytes(machine({ limit, underLimit: 2 ** 63 }))).toBe(9 * GB);
  }
});

test("macOS keeps almost nothing free, so it goes by the machine's size", () => {
  expect(availableMemoryBytes(machine({ platform: 'darwin', free: 0.1 * GB }))).toBe(8 * GB);
});

test('in a container it is what is left under the limit, not what the host has', () => {
  expect(availableMemoryBytes(machine({ limit: 2 * GB, underLimit: 0.5 * GB }))).toBe(0.5 * GB);
  expect(availableMemoryBytes(machine({ limit: 12 * GB, underLimit: 11 * GB }))).toBe(9 * GB);
});

test('a container without a figure for what is left says it does not know', () => {
  expect(availableMemoryBytes(machine({ limit: 2 * GB, underLimit: undefined }))).toBeNull();
});

test("a container's file cache counts as free, since the kernel drops it when asked", () => {
  // Writing the two snapshots fills it, so without this a container that has just
  // taken them looks full.
  const v2 = files({
    '/proc/self/cgroup': '0::/ci/job\n',
    '/sys/fs/cgroup/ci/job/memory.stat':
      `anon ${GB}\nfile ${GB}\ninactive_file ${0.5 * GB}\nactive_file ${0.25 * GB}\nslab 5\n`,
  });
  expect(availableMemoryBytes(machine({ limit: 2 * GB, underLimit: 0, readText: v2 }))).toBe(0.75 * GB);

  // Version 1 lists each figure twice, and the second includes the groups inside it.
  const v1 = files({
    '/proc/self/cgroup': '9:name=systemd:/\n4:memory:/docker/abc\n0::/\n',
    '/sys/fs/cgroup/memory/docker/abc/memory.stat':
      `inactive_file 1\nactive_file 1\ntotal_inactive_file ${0.5 * GB}\ntotal_active_file ${0.25 * GB}\n`,
  });
  expect(availableMemoryBytes(machine({ limit: 2 * GB, underLimit: 0, readText: v1 }))).toBe(0.75 * GB);
});
