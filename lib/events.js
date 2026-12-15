'use strict';

/**
 * The last app events for the status page: a ring buffer of redacted log
 * lines, in memory only (a restart starts it empty). It keeps at most
 * EVENTS_MAX lines and about EVENTS_MAX_BYTES.
 */
const EVENTS_MAX = 50;
const EVENTS_MAX_BYTES = 20 * 1024;
const LINE_MAX_CHARS = 400;

class EventLog {
  /**
   * @param {object} o
   * @param {(text: string) => string} o.redact applied before a line is kept
   */
  constructor({ now = Date.now, redact = (text) => text } = {}) {
    this.now = now;
    this.redact = redact;
    this.items = [];
  }

  add(text) {
    const line = this.redact(String(text)).slice(0, LINE_MAX_CHARS);
    this.items.push({ at: this.now(), text: line });
    if (this.items.length > EVENTS_MAX) this.items.splice(0, this.items.length - EVENTS_MAX);
    while (this.items.length > 1 && Buffer.byteLength(JSON.stringify(this.items)) > EVENTS_MAX_BYTES) this.items.shift();
  }

  /** Newest first. */
  list() {
    return this.items.slice().reverse();
  }
}

module.exports = { EventLog, EVENTS_MAX, EVENTS_MAX_BYTES };
