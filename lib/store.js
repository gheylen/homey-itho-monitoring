'use strict';

/**
 * Every stored value (app settings and each heat pump's store) is saved as
 * `{ v, value }`, stamped with its key's version below. Bump a version when
 * the shape of its value changes: a copy with another stamp reads as null,
 * so it is fetched, seeded or asked again (a login: Repair), never half-used.
 */
const VERSIONS = Object.freeze({
  // app settings
  config: 1,
  configFetchedAt: 1,
  session: 1,
  credentials: 1,
  loginBackoff: 1,
  loginExpired: 1,
  deviceInfoCheckedAt: 1,
  // a heat pump's store
  dataAt: 1,
  kwhHistory: 1,
  kwhBaseline: 1,
  faults: 1,
  hwRun: 1,
  hwLowDay: 1,
  flagsSeen: 1,
  pressureLow: 1,
  heater: 1,
  settingsRenamed: 1,
});

function versionOf(key) {
  if (!Object.hasOwn(VERSIONS, key)) throw new Error(`No version for the stored key ${key} (lib/store.js)`);
  return VERSIONS[key];
}

/** A `{ get, set }` store over a raw one, stamping on write and discarding another stamp on read. */
function versionedStore(raw) {
  return {
    get(key) {
      const v = versionOf(key);
      const stored = raw.get(key);
      return stored && typeof stored === 'object' && stored.v === v && Object.hasOwn(stored, 'value') ? stored.value : null;
    },
    set(key, value) {
      return raw.set(key, value === null || value === undefined ? null : { v: versionOf(key), value });
    },
  };
}

module.exports = { versionedStore };
