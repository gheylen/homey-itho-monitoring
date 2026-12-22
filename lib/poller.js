'use strict';

/**
 * A self-rescheduling poll loop with exponential back-off, reset by a
 * success. Runs never overlap: a timer that fires during a run, or a
 * restart while one is in flight, queues one run for when it ends. A
 * stopped poller never reschedules, even when a run that was in flight at
 * stop() finishes later.
 */
class Poller {
  /**
   * @param {object} o
   * @param {() => number} o.intervalMs the normal period, read on every reschedule
   * @param {() => Promise<void>} o.run throws to signal a failure
   * @param {number} [o.maxBackoffMs]
   * @param {object} o.timers `{ setTimeout, clearTimeout }`
   */
  constructor({
    intervalMs, run, maxBackoffMs = 30 * 60 * 1000, timers,
  }) {
    this.intervalMs = intervalMs;
    this.runFn = run;
    this.maxBackoffMs = maxBackoffMs;
    this.timers = timers;
    this.failures = 0;
    this._timer = null;
    this._running = null;
    this._queued = false;
    /** The delay asked by a start() during a run. */
    this._next = null;
    this._stopped = true;
  }

  get running() {
    return !this._stopped;
  }

  /** Whether a run is in flight. */
  get busy() {
    return this._running !== null;
  }

  /** The delay after the current number of consecutive failures. */
  nextDelay() {
    const base = this.intervalMs();
    if (this.failures === 0) return base;
    return Math.max(base, Math.min(base * 2 ** this.failures, this.maxBackoffMs));
  }

  start(firstDelayMs = 0) {
    this._stopped = false;
    if (this._running) this._next = firstDelayMs;
    this._schedule(firstDelayMs);
  }

  stop() {
    this._stopped = true;
    this._queued = false;
    this._next = null;
    this._clear();
  }

  /** Run now (or join the run in flight) and resolve or reject with its outcome. */
  async trigger() {
    if (this._running) return this._running;
    this._clear();
    return this._tick();
  }

  _clear() {
    if (this._timer) {
      this.timers.clearTimeout(this._timer);
      this._timer = null;
    }
  }

  _schedule(delayMs) {
    this._clear();
    if (this._stopped) return;
    this._timer = this.timers.setTimeout(() => {
      this._timer = null;
      if (this._running) {
        this._queued = true;
        return;
      }
      // run reports its own failures (it logs them); here a failure only lengthens the next delay
      this._tick().catch(() => {});
    }, delayMs);
  }

  _tick() {
    this._running = (async () => {
      try {
        await this.runFn();
        this.failures = 0;
      } catch (err) {
        this.failures += 1;
        throw err;
      } finally {
        this._running = null;
        const queued = this._queued;
        const next = this._next;
        this._queued = false;
        this._next = null;
        if (!this._stopped) this._schedule(queued ? 0 : next ?? this.nextDelay());
      }
    })();
    return this._running;
  }
}

module.exports = { Poller };
