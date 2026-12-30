import type { Page, Request } from '@playwright/test';
import type { SoakOptions } from './types.js';

/** The shortest silence that ends a wait. */
const QUIET_MS = 250;
/** How many times longer than the longest gap seen so far a silence has to be. */
const GAP_FACTOR = 4;
/** Long enough for the page's clock to show that it's running. */
const CLOCK_CHECK_MS = 10;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface ResponseWaitOptions {
  match: NonNullable<SoakOptions['waitForResponse']>;
  timeoutMs: number;
  /** Off when the page's timers run by themselves, so a request can start at any time. */
  canEndEarly: boolean;
}

/**
 * The wait for `waitForResponse`. A pass that sent no request would sit out the
 * whole timeout, so this follows the page's requests and moves on once there's
 * nothing left to wait for.
 */
export class ResponseWait {
  /** Passes in which no matching response arrived. */
  misses = 0;
  /** Whether a matching response has arrived in any pass. */
  seen = false;

  private readonly inFlight = new Set<Request>();
  private lastActivity = 0;
  private largestGap = 0;
  private waitingSince: number | null = null;
  /** When the latest pass that ended early would have reached its timeout. */
  private owedUntil = 0;
  private pending = new AbortController();

  constructor(private readonly page: Page, private readonly options: ResponseWaitOptions) {
    if (!options.canEndEarly) return;
    page.on('request', this.started);
    page.on('requestfinished', this.ended);
    page.on('requestfailed', this.ended);
  }

  dispose(): void {
    this.pending.abort();
    if (!this.options.canEndEarly) return;
    this.page.off('request', this.started);
    this.page.off('requestfinished', this.ended);
    this.page.off('requestfailed', this.ended);
  }

  /**
   * Call before the flow, so a response it sets off counts. The function it returns
   * does the waiting, once the clock has moved. `inFull` rules out an early end.
   */
  begin(): (inFull: boolean) => Promise<void> {
    const { match, timeoutMs, canEndEarly } = this.options;
    const startedAt = Date.now();
    const pending = (this.pending = new AbortController());
    const { signal } = pending;
    let arrived = false;

    const settled = this.page
      .waitForResponse(
        // Older versions of Playwright ignore the signal, so stop calling the matcher too.
        typeof match === 'function' ? (response) => signal.aborted || match(response) : match,
        { timeout: timeoutMs, signal },
      )
      .then(() => void (arrived = true), () => { });

    return async (inFull) => {
      this.waitingSince = Date.now();
      // Workers keep real time, so one of them can set off a request late.
      if (inFull || !canEndEarly || this.page.workers().length > 0) {
        await settled;
      } else if (await this.goesQuiet(settled)) {
        pending.abort();
        this.owedUntil = startedAt + timeoutMs;
      }
      this.waitingSince = null;

      if (!arrived) {
        this.misses++;
        return;
      }
      this.seen = true;
      if (!this.owedUntil) return;

      // An earlier pass ended early, so this response could be one it gave up on, with this
      // pass's own still on the way. Every later pass would then run one response behind.
      if (inFull) await sleep(this.owedUntil - Date.now());
      while (this.inFlight.size > 0 && Date.now() < startedAt + timeoutMs) await sleep(CLOCK_CHECK_MS);
      if (Date.now() >= this.owedUntil) this.owedUntil = 0;
    };
  }

  private readonly started = (request: Request): void => {
    const now = Date.now();
    if (this.waitingSince !== null && this.inFlight.size === 0) {
      const gap = now - Math.max(this.waitingSince, this.lastActivity);
      this.largestGap = Math.max(this.largestGap, gap);
    }
    this.lastActivity = now;
    // Stays open for as long as the page does, so it would hold every wait.
    if (request.resourceType() !== 'eventsource') this.inFlight.add(request);
  };

  private readonly ended = (request: Request): void => {
    if (this.inFlight.delete(request)) this.lastActivity = Date.now();
  };

  /** True once the page goes quiet, or false if `settled` comes first. */
  private async goesQuiet(settled: Promise<void>): Promise<boolean> {
    let over = false;
    const end = settled.then(() => void (over = true));

    while (!over) {
      const quietMs = Math.max(QUIET_MS, this.largestGap * GAP_FACTOR);
      const quietAt = Math.max(this.waitingSince ?? 0, this.lastActivity) + quietMs;
      const left = this.inFlight.size > 0 ? quietMs : quietAt - Date.now();
      if (left > 0) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([end, new Promise((resolve) => (timer = setTimeout(resolve, left)))]);
        clearTimeout(timer);
        continue;
      }

      const before = this.lastActivity;
      const still = await Promise.race([end, this.isStill()]);
      // A request can start while the page is being asked.
      if (still && this.inFlight.size === 0 && this.lastActivity === before) return true;
      if (still === false) this.lastActivity = Date.now();
    }
    return false;
  }

  /**
   * False when the page could still start a request by itself: a transition is
   * playing, or something called `page.clock.resume()` and its timers are running.
   */
  private async isStill(): Promise<boolean> {
    const look = (): Promise<{ now: number; animating: boolean }> =>
      this.page.evaluate(() => ({
        now: Date.now(),
        // One that repeats forever, like a spinner, never gets as far as an end event.
        animating: document.getAnimations().some((animation) =>
          animation.playState === 'running'
          && Number.isFinite(animation.effect?.getComputedTiming().endTime)),
      }));

    try {
      const first = await look();
      await sleep(CLOCK_CHECK_MS);
      const second = await look();
      return first.now === second.now && !second.animating;
    } catch {
      // The page is navigating, or it has closed, which ends the wait anyway.
      return false;
    }
  }
}
