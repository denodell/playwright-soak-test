import fs from 'node:fs';
import { expect, installSoakClock, measureSoak, soakLaunchOptions, test } from '../../src/index.js';

// The README suggests this flag for quicker runs, so it can't change what a run counts.
const FLAG = '--disable-frame-rate-limit';

test('the README still suggests the flag tested here', () => {
  expect(fs.readFileSync('README.md', 'utf8')).toContain(FLAG);
});

for (const build of ['fixed', 'leak'] as const) {
  test(`the ${build} build gives the same counts with the flag as without it`, async ({
    playwright,
    baseURL,
  }) => {
    const run = async (extraArgs: string[]) => {
      const browser = await playwright.chromium.launch({
        args: [...soakLaunchOptions.args, ...extraArgs],
      });
      try {
        const page = await browser.newPage({ baseURL });
        await installSoakClock(page);
        await page.goto(`/${build}/`);

        const { leaking, failures, trends } = await measureSoak(
          page,
          async () => {
            await page.getByRole('button', { name: 'Report' }).click();
            await page.locator('#drawer-close').click();
          },
          { passes: 20, diagnose: 'off' },
        );
        return {
          leaking,
          failures: failures.map((f) => f.metric),
          nodes: trends.nodes.total,
          listeners: trends.listeners.total,
        };
      } finally {
        await browser.close();
      }
    };

    const without = await run([]);
    expect(without.leaking).toBe(build === 'leak');
    expect(await run([FLAG])).toEqual(without);
  });
}
