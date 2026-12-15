'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ConfigManager, parseConfig } = require('../lib/config');
const { versionedStore } = require('../lib/store');
const { CONFIG_URL, memoryStore, portalConfig } = require('./helpers');

function managerWith(raw) {
  let fetches = 0;
  const transport = async (req) => {
    assert.equal(req.url, CONFIG_URL);
    fetches += 1;
    return { status: 200, body: JSON.stringify(portalConfig()) };
  };
  const settings = memoryStore({ configFetchedAt: Date.now() });
  for (const [k, v] of Object.entries(raw)) settings.set(k, v);
  return { manager: new ConfigManager({ transport, store: versionedStore(settings) }), fetches: () => fetches };
}

test('a configuration stored by another version (another stamp, or none) is fetched again, not used', async () => {
  // A cached copy without portalUrl must not reach the login, which would fail with "Invalid URL".
  const fresh = parseConfig(JSON.stringify(portalConfig()));
  const { portalUrl, ...older } = fresh;
  for (const stored of [older, { v: 0, value: older }]) {
    const { manager, fetches } = managerWith({ config: stored });
    assert.equal(manager.current, null);
    const cfg = await manager.ensure();
    assert.equal(fetches(), 1);
    assert.equal(cfg.portalUrl, portalUrl);
  }
});

test('a cached configuration of this version is used without a fetch', async () => {
  const { manager, fetches } = managerWith({ config: { v: 1, value: parseConfig(JSON.stringify(portalConfig())) } });
  const cfg = await manager.ensure();
  assert.equal(fetches(), 0);
  assert.ok(cfg.portalUrl && cfg.authEndpoint);
});
