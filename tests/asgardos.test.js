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

const alert = (subject, extra = {}) => ({ subject, state: 'firing', severity: 'warning', ...extra });
const alerts = {
  active: [
    alert('asg-storage/pool/endgame', { severity: 'critical' }),
    alert('asg-storage'),
    alert('asg-storage/disk/sdd'),
    alert('asg-storage', { severity: 'info' }),
    alert('asg-storage', { ackedBy: 'david' }),
    alert('asg-storage', { silencedUntil: '2999-01-01T00:00:00Z' }),
    alert('asg-storage', { silencedUntil: '2000-01-01T00:00:00Z' }),
    alert('asg-storage', { state: 'resolved' }),
    alert('asg-compute1/pool/fast'),
  ],
};

test('AsgardOS stats cover one node: pools, temperatures, sleeping and bad drives, alerts', () => {
  const stats = computeAsgardStats(nodes, alerts, 'asg-storage');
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
  assert.strictEqual(values.parity_errors, 4, 'warning and critical, not acked or silenced, about this node');
  assert.strictEqual(values.parity_errors, 4);
  assert.strictEqual(values.volume_endgame_temp_max, 41);
  assert.strictEqual(values.volume_media_free_tb, 5);
  assert.strictEqual(values.storage_free_tb, 9.5);
  assert.ok(stats.hasTemps && stats.hasArray);
});

test('every node is used when none is set, and an unhealthy pool counts as a problem', () => {
  const stats = computeAsgardStats(nodes, alerts, '');
  assert.ok(stats.volumes.some((volume) => volume.key === 'asg-compute1_fast' && !volume.healthy));
  assert.strictEqual(stats.values.disks_bad, 2);
  assert.strictEqual(stats.values.disk_temp_max, 60);
  assert.strictEqual(stats.values.parity_errors, 5);
  // Drives are grouped under the same node-and-pool names as the pools.
  assert.ok(stats.disks.some((disk) => disk.pool === 'asg-compute1 fast'));
  assert.ok(stats.disks.some((disk) => disk.pool === 'asg-storage endgame'));
});

test('pool keys keep the node across the Realm, even with one node, so screens survive a node joining', () => {
  const stats = computeAsgardStats([nodes[0]], null, '');
  assert.ok(stats.volumes.some((volume) => volume.key === 'asg-storage_endgame'));
});

test('a node that stopped reporting gives no readings', () => {
  const dead = [{ ...nodes[0], alive: false }, nodes[1]];
  assert.throws(() => computeAsgardStats(dead, null, 'asg-storage'), /isn't reporting/);
  const stats = computeAsgardStats(dead, null, '');
  assert.strictEqual(stats.values.disk_temp_max, 60, "the silent node's 41° drive is left out");
});

test('a ZFS pool and a bulk array with the same name get different keys', () => {
  const same = [{ node: 'n', disks: [], zpools: [{ name: 'media', health: 'ONLINE', sizeBytes: TB, freeBytes: 0 }], bulk: [{ name: 'media', sizeBytes: TB, freeBytes: 0, drives: [] }], local: { sizeBytes: TB, freeBytes: 0 } }];
  const keys = computeAsgardStats(same, null, 'n').volumes.map((volume) => volume.key);
  assert.deepStrictEqual(keys, ['media', 'media_bulk', 'local']);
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
    if (url.pathname === '/api/v1/alerts') return { active: [{ subject: 'asg-storage', state: 'firing', severity: 'warning' }] };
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
  assert.strictEqual(stats.values.parity_errors, 1);
  assert.ok(source.view().lastRead);

  // A new process loads it again; saving without a token keeps the old one.
  const again = new AsgardSource({ file, env: {}, request: fakeAsgard(calls) });
  assert.ok(again.configured);
  await again.connect({ url: 'https://10.0.0.5:8443', token: '', node: '' });
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).token, 'secret');

  // Another node of the same Realm (same certificate) keeps the saved token,
  // and only talks to it with that Realm's CA pinned.
  calls.length = 0;
  await again.connect({ url: 'https://10.0.0.50:8443', token: '', node: '' });
  assert.strictEqual(again.view().url, 'https://10.0.0.50:8443');
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).token, 'secret');
  assert.ok(calls.filter((call) => call.token === 'secret').every((call) => call.ca === CA && !call.insecure && call.checkHost));

  // The saved token never goes to an address with another Realm certificate,
  // whether it is a new address or the same one.
  const other = async (url, options) => {
    calls.push({ path: url.pathname, ...options });
    return url.pathname === '/api/v1/realm/ca' ? CA.replace('AAAA', 'BBBB') : fakeAsgard([])(url, options);
  };
  calls.length = 0;
  const elsewhere = new AsgardSource({ file, env: {}, request: other });
  await assert.rejects(elsewhere.connect({ url: 'https://10.0.0.99:8443', token: '', node: '' }), /different Realm certificate/);
  assert.ok(!calls.some((call) => call.token === 'secret'));
  const rotated = new AsgardSource({ file, env: {}, request: other });
  await assert.rejects(rotated.connect({ url: 'https://10.0.0.50:8443', token: '', node: '' }), /different Realm certificate/);
  assert.ok(!calls.some((call) => call.token === 'secret'));
  await rotated.connect({ url: 'https://10.0.0.5:8443', token: 'new', node: '' });
  assert.ok(rotated.view().caFingerprint);

  rotated.disconnect();
  assert.ok(!fs.existsSync(file));
});

test('a read that finishes after a disconnect is thrown away', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lianli-asgard-'));
  let release;
  const slow = async (url, options) => {
    if (url.pathname === '/api/v1/storage/nodes' && release === undefined) await new Promise((resolve) => { release = resolve; });
    return fakeAsgard([])(url, options);
  };
  const source = new AsgardSource({ file: path.join(dir, 'a.json'), env: {}, request: fakeAsgard([]) });
  await source.connect({ url: 'https://h:8443', token: 't', node: '' });
  source.request = slow;
  const reading = source.readStats();
  await new Promise((resolve) => setImmediate(resolve));
  source.disconnect();
  release();
  assert.strictEqual(await reading, null);
  assert.strictEqual(source.view().lastRead, null);
});

test('an incomplete connection from AsgardOS says what is wrong', () => {
  const noCa = new AsgardSource({ env: { ASGARDOS_URL: 'https://h:8443', ASGARDOS_TOKEN: 't' } });
  assert.ok(noCa.managed && !noCa.configured);
  assert.match(noCa.view().error, /ASGARDOS_CA/);
  const http = new AsgardSource({ env: { ASGARDOS_URL: 'http://h:8443', ASGARDOS_TOKEN: 't', ASGARDOS_CA: CA } });
  assert.match(http.view().error, /ASGARDOS_URL/);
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

// Real TLS: a Realm CA, and node certificates with and without the address.
function realmCerts() {
  const { execFileSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lianli-tls-'));
  const run = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  run('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=Realm CA');
  const leaf = (name, san) => {
    fs.writeFileSync(path.join(dir, `${name}.ext`), `subjectAltName=${san}\nextendedKeyUsage=serverAuth\n`);
    run('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`);
    run('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', `${name}.pem`, '-days', '1', '-extfile', `${name}.ext`);
    return { key: fs.readFileSync(path.join(dir, `${name}.key`)), cert: fs.readFileSync(path.join(dir, `${name}.pem`)) };
  };
  return { dir, ca: fs.readFileSync(path.join(dir, 'ca.pem'), 'utf8').trim(), here: leaf('here', 'IP:127.0.0.1'), elsewhere: leaf('elsewhere', 'IP:10.9.9.9,DNS:elsewhere') };
}

function realmNode(ca, pair, seen) {
  const https = require('node:https');
  const server = https.createServer(pair, (req, res) => {
    if (req.url.startsWith('/api/v1/realm/ca')) return res.end(ca);
    seen.push(req.headers.authorization || '');
    res.setHeader('Content-Type', 'application/json');
    res.end(req.url === '/api/v1/storage/nodes' ? JSON.stringify(nodes) : '{"active":[]}');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('at a new address the saved token only goes to a node whose certificate names that address', async (t) => {
  let certs;
  try {
    certs = realmCerts();
  } catch {
    t.skip('openssl is not installed');
    return;
  }
  const file = path.join(certs.dir, 'asgardos.json');
  const seen = [];
  const good = await realmNode(certs.ca, certs.here, seen);
  const bad = await realmNode(certs.ca, certs.elsewhere, seen);
  try {
    fs.writeFileSync(file, JSON.stringify({ url: 'https://10.0.0.5:8443', token: 'secret', ca: certs.ca, node: '' }));
    const source = new AsgardSource({ file, env: {} });
    await assert.rejects(source.connect({ url: `https://127.0.0.1:${bad.address().port}`, token: '', node: '' }), /not issued for it/);
    assert.deepStrictEqual(seen, [], 'the token never reached the node with the other certificate');
    await source.connect({ url: `https://127.0.0.1:${good.address().port}`, token: '', node: '' });
    assert.ok(seen.includes('Bearer secret'));
    // With a pasted token the address is trusted as before (nodes are often reached by an address their certificate lacks).
    seen.length = 0;
    await source.connect({ url: `https://127.0.0.1:${bad.address().port}`, token: 'pasted', node: '' });
    assert.ok(seen.includes('Bearer pasted'));
  } finally {
    good.close();
    bad.close();
    fs.rmSync(certs.dir, { recursive: true, force: true });
  }
});
