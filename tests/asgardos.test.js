'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const lib = path.join(__dirname, '..', 'rootfs', 'opt', 'lianli-extras', 'lib');
const { AsgardSource, computeAsgardStats, cleanUrl } = require(path.join(lib, 'asgardos'));
const { setPlatform } = require(path.join(lib, 'platform'));
const { buildTemplates, screenFamilies } = require(path.join(lib, 'templates'));

const TB = 1024 ** 4;
const disk = (id, extra = {}) => ({ id, name: id, health: { available: true, temperatureC: 40 }, ...extra });

const nodes = [
  {
    node: 'asg-storage',
    disks: [
      disk('sda', { zpool: 'endgame', health: { available: true, temperatureC: 41 } }),
      disk('sdb', { zpool: 'endgame', health: { available: true, temperatureC: 38, standby: true } }),
      disk('sdc', { bulk: 'media', health: { available: true, temperatureC: 35 } }),
      disk('sdd', { bulk: 'media', health: { available: true, temperatureC: 36, passed: false } }),
      disk('nvme0n1'),
    ],
    zpools: [{ name: 'endgame', health: 'ONLINE', sizeBytes: 10 * TB, freeBytes: 4 * TB }],
    bulk: [{ name: 'media', sizeBytes: 20 * TB, freeBytes: 5 * TB, drives: [{ disk: 'sdc', mounted: true }, { disk: 'sdd', mounted: true }] }],
    local: { sizeBytes: TB, freeBytes: TB / 2 },
  },
  {
    node: 'asg-compute1',
    disks: [disk('sda', { zpool: 'fast', health: { available: true, temperatureC: 60 } })],
    zpools: [{ name: 'fast', health: 'DEGRADED', sizeBytes: TB, freeBytes: TB / 4 }],
  },
];

test('AsgardOS stats cover one node: pools, temperatures, sleeping and bad drives, alerts', () => {
  const stats = computeAsgardStats(nodes, { counts: { critical: 1, warning: 2 } }, 'asg-storage');
  assert.deepStrictEqual(stats.volumes.map((volume) => [volume.key, volume.kind, volume.drives, volume.hottest, volume.usedPct]), [
    ['endgame', 'ZFS', 2, 41, 60],
    ['media', 'Bulk', 2, 36, 75],
    ['local', 'Boot disk', 0, 0, 50],
  ]);
  const { values } = stats;
  assert.strictEqual(values.disk_temp_max, 41);
  assert.strictEqual(values.disks_active, 3, 'the sleeping drive is not counted as awake');
  assert.strictEqual(values.disks_total, 4, 'only drives in a pool count');
  assert.strictEqual(values.disks_bad, 1);
  assert.strictEqual(values.alerts_firing, 3);
  assert.strictEqual(values.parity_errors, 3);
  assert.strictEqual(values.volume_endgame_temp_max, 41);
  assert.strictEqual(values.volume_media_free_tb, 5);
  assert.strictEqual(values.storage_free_tb, 9.5);
  assert.ok(stats.hasTemps && stats.hasArray);
});

test('every node is used when none is set, and an unhealthy pool counts as a problem', () => {
  const stats = computeAsgardStats(nodes, null, '');
  assert.ok(stats.volumes.some((volume) => volume.key === 'asg-compute1_fast' && !volume.healthy));
  assert.strictEqual(stats.values.disks_bad, 2);
  assert.strictEqual(stats.values.disk_temp_max, 60);
  assert.strictEqual(stats.values.alerts_firing, 0);
});

test('only https addresses without credentials are accepted', () => {
  assert.strictEqual(cleanUrl('https://10.0.0.5:8443/some/path'), 'https://10.0.0.5:8443');
  assert.strictEqual(cleanUrl('http://10.0.0.5:8443'), null);
  assert.strictEqual(cleanUrl('https://user:pw@10.0.0.5'), null);
  assert.strictEqual(cleanUrl('not a url'), null);
});

const CA = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----';

function fakeAsgard(calls) {
  return async (url, options) => {
    calls.push({ path: url.pathname + url.search, ...options });
    if (url.pathname === '/api/v1/realm/ca') return CA;
    if (url.pathname === '/api/v1/storage/nodes') return nodes;
    if (url.pathname === '/api/v1/alerts') return { counts: { warning: 1 } };
    throw new Error('unexpected');
  };
}

test('connecting from the System page pins the Realm CA and saves the token privately', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lianli-asgard-'));
  const file = path.join(dir, 'asgardos.json');
  const calls = [];
  const source = new AsgardSource({ file, env: {}, request: fakeAsgard(calls) });
  assert.strictEqual(source.configured, false);
  await source.connect({ url: 'https://10.0.0.5:8443/', token: ' secret ', node: 'asg-storage' });
  assert.ok(calls[0].insecure, 'the CA is fetched once without checking');
  assert.ok(calls.slice(1).every((call) => call.ca === CA && call.token === 'secret' && !call.insecure));
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  const view = source.view();
  assert.strictEqual(view.url, 'https://10.0.0.5:8443');
  assert.ok(!JSON.stringify(view).includes('secret'), 'the token never goes to the browser');
  const stats = await source.readStats();
  assert.strictEqual(stats.values.alerts_firing, 1);
  assert.ok(source.view().lastRead);

  // A new process loads it again; saving without a token keeps the old one.
  const again = new AsgardSource({ file, env: {}, request: fakeAsgard(calls) });
  assert.ok(again.configured);
  await again.connect({ url: 'https://10.0.0.5:8443', token: '', node: '' });
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).token, 'secret');
  again.disconnect();
  assert.ok(!fs.existsSync(file));
});

test('a bad node name or a non-certificate answer is refused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lianli-asgard-'));
  const source = new AsgardSource({ file: path.join(dir, 'a.json'), env: {}, request: fakeAsgard([]) });
  await assert.rejects(source.connect({ url: 'https://h:8443', token: 't', node: 'nope' }), /no node called nope/);
  const html = new AsgardSource({ file: path.join(dir, 'b.json'), env: {}, request: async () => '<html>' });
  await assert.rejects(html.connect({ url: 'https://h:8443', token: 't', node: '' }), /Realm certificate/);
  await assert.rejects(source.connect({ url: 'http://h', token: 't', node: '' }), /https/);
});

test('a connection AsgardOS set up comes from the environment and cannot be changed here', async () => {
  const env = { ASGARDOS_URL: 'https://10.0.0.5:8443', ASGARDOS_TOKEN: 'tok', ASGARDOS_CA: CA, ASGARDOS_NODE: 'asg-storage' };
  const source = new AsgardSource({ file: '/nonexistent/x.json', env, request: fakeAsgard([]) });
  assert.ok(source.managed && source.configured);
  assert.strictEqual(source.view().node, 'asg-storage');
  await assert.rejects(source.connect({ url: 'https://other', token: 'x', node: '' }), /AsgardOS set up/);
  assert.throws(() => source.disconnect(), /AsgardOS set up/);
});

test('a failed read keeps the error and reports no stats', async () => {
  const env = { ASGARDOS_URL: 'https://10.0.0.5:8443', ASGARDOS_TOKEN: 'tok', ASGARDOS_CA: CA };
  const source = new AsgardSource({ env, request: async () => { throw new Error('AsgardOS refused the API token'); } });
  assert.strictEqual(await source.readStats(), null);
  assert.strictEqual(source.view().error, 'AsgardOS refused the API token');
});

test('screens and alerts are named after the platform', () => {
  try {
    setPlatform('AsgardOS');
    const volumes = [{ name: 'endgame', key: 'endgame' }];
    const names = buildTemplates('/run/lianli-stats', volumes).map((item) => item.name);
    assert.ok(names.includes('AsgardOS: Drives, endgame'));
    assert.ok(names.includes('AsgardOS alert: Alerts firing'));
    assert.ok(!names.some((name) => name.includes('Unraid')));
    assert.ok(screenFamilies(volumes).some((family) => family.group === 'AsgardOS'));
  } finally {
    setPlatform('Unraid');
  }
  assert.ok(buildTemplates('/run/lianli-stats').some((item) => item.name === 'Unraid alert: Parity errors'));
});
