'use strict';

// Reads drive temperatures, pool usage and firing alerts from an AsgardOS
// Realm's API, for the same LCD screens, fan curves and alerts that use
// Unraid's files on Unraid. It only reads what AsgardOS already collected, so
// it never wakes a sleeping drive. A view-only API token is enough.
//
// The connection comes from the environment when AsgardOS installed the app
// with "Let this app read this Realm's stats" (ASGARDOS_URL, ASGARDOS_TOKEN,
// ASGARDOS_CA, ASGARDOS_NODE), or from the dashboard's System page.

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');

const BYTES_PER_TB = 1024 ** 4;
const REQUEST_TIMEOUT_MS = 5000;
const MAX_RESPONSE = 16 * 1024 * 1024;
const HEALTHY_POOL = new Set(['ONLINE']);

const { round, usedPct, volumeKey } = require('./unraid');

// A drive's temperature, or 0 when it is asleep or has no reading.
function diskTemp(disk) {
  const health = disk.health;
  if (!health?.available || health.standby || disk.spindown?.power === 'standby') return 0;
  const temp = Number(health.temperatureC);
  return Number.isFinite(temp) && temp > 0 ? temp : 0;
}

function diskBad(disk) {
  const health = disk.health || {};
  return health.passed === false || Boolean(health.failing) || (disk.newBadSectors || 0) > 0 || (disk.newLinkErrors || []).length > 0;
}

const hottest = (disks) => Math.max(0, ...disks.map(diskTemp));

// The pools on the chosen node (every node when none is set): ZFS pools, bulk
// arrays and the node's built-in local storage, each with its member drives.
// With one node chosen, names are the pool names; across the whole Realm they
// always carry the node, so screen ids don't change when a node joins.
function volumesOf(nodes, prefixed) {
  const volumes = [];
  for (const node of nodes) {
    // A node that stopped reporting has old readings: leave its drives out.
    const disks = node.alive === false ? [] : node.disks || [];
    const label = (name) => (prefixed ? `${node.node} ${name}` : name);
    const add = (name, kind, size, free, healthy, members) => {
      for (const disk of members) disk.poolLabel = disk.poolLabel || label(name);
      volumes.push({ name: label(name), kind, size, free, healthy, members });
    };
    for (const pool of node.zpools || []) {
      add(pool.name, 'ZFS', pool.sizeBytes || 0, pool.freeBytes || 0, HEALTHY_POOL.has(pool.health), disks.filter((disk) => disk.zpool === pool.name));
    }
    for (const bulk of node.bulk || []) {
      const ids = new Set((bulk.drives || []).map((drive) => drive.disk));
      const healthy = !bulk.error && (bulk.drives || []).every((drive) => !drive.problem && drive.mounted);
      add(bulk.name, 'Bulk', bulk.sizeBytes || 0, bulk.freeBytes || 0, healthy, disks.filter((disk) => disk.bulk === bulk.name || ids.has(disk.id)));
    }
    if (node.local?.sizeBytes) add('local', 'Boot disk', node.local.sizeBytes, node.local.freeBytes || 0, true, []);
  }
  // A ZFS pool and a bulk array may share a name: the second gets its kind added.
  const seen = new Set();
  return volumes.filter((volume) => volume.size > 0).map((volume) => {
    let { name } = volume;
    if (seen.has(volumeKey(name))) name = `${name} ${volume.kind.toLowerCase()}`;
    seen.add(volumeKey(name));
    return { ...volume, name };
  });
}

// Firing warning and critical alerts nobody acknowledged or silenced, about
// the chosen node (subjects start with the node's name) or the whole Realm.
function firingAlerts(alertsView, nodeName, now = Date.now()) {
  return (alertsView?.active || []).filter((alert) => alert.state === 'firing'
    && (alert.severity === 'warning' || alert.severity === 'critical')
    && !alert.ackedBy
    && !(alert.silencedUntil && Date.parse(alert.silencedUntil) > now)
    && (!nodeName || alert.subject === nodeName || String(alert.subject || '').startsWith(`${nodeName}/`))).length;
}

function computeAsgardStats(storageNodes, alertsView, nodeName, now = Date.now()) {
  const nodes = (storageNodes || []).filter((node) => !nodeName || node.node === nodeName)
    .map((node) => ({ ...node, disks: (node.disks || []).map((disk) => ({ ...disk })) }));
  if (nodeName && nodes[0]?.alive === false) throw new Error(`${nodeName} isn't reporting to AsgardOS right now`);
  const volumes = volumesOf(nodes, !nodeName);
  // Drives that belong to a pool, like Unraid's array and pool drives.
  const pooled = new Set(volumes.flatMap((volume) => volume.members));
  const disks = pooled.size ? [...pooled] : nodes.filter((node) => node.alive !== false).flatMap((node) => node.disks).filter((disk) => disk.health?.available);
  const temps = disks.map(diskTemp).filter((temp) => temp > 0);
  const bad = disks.filter(diskBad);
  const badPools = volumes.filter((volume) => !volume.healthy);
  const total = volumes.reduce((sum, volume) => ({ size: sum.size + volume.size, free: sum.free + volume.free }), { size: 0, free: 0 });
  const firing = firingAlerts(alertsView, nodeName, now);

  return {
    values: {
      disk_temp_max: temps.length ? Math.max(...temps) : 0,
      disk_temp_avg: temps.length ? round(temps.reduce((a, b) => a + b, 0) / temps.length) : 0,
      disks_active: temps.length,
      disks_total: disks.length,
      disk_errors: disks.reduce((sum, disk) => sum + (disk.newBadSectors || 0), 0),
      disks_bad: bad.length + badPools.length,
      storage_used_pct: round(usedPct(total)),
      storage_free_tb: round(total.free / BYTES_PER_TB),
      volume_max_used_pct: round(Math.max(0, ...volumes.map(usedPct))),
      array_used_pct: round(usedPct(total)),
      array_free_tb: round(total.free / BYTES_PER_TB),
      cache_used_pct: 0,
      // AsgardOS has no parity count: this slot holds its firing alerts.
      parity_errors: firing,
      sync_pct: 0,
      array_started: volumes.length ? 1 : 0,
      ...Object.fromEntries(volumes.flatMap((volume) => [
        [`volume_${volumeKey(volume.name)}_used_pct`, round(usedPct(volume))],
        [`volume_${volumeKey(volume.name)}_free_tb`, round(volume.free / BYTES_PER_TB)],
        [`volume_${volumeKey(volume.name)}_temp_max`, hottest(volume.members)],
        [`volume_${volumeKey(volume.name)}_active`, volume.members.filter((disk) => diskTemp(disk) > 0).length],
      ])),
    },
    hasTemps: temps.length > 0,
    hasArray: volumes.length > 0,
    volumes: volumes.map((volume) => ({
      name: volume.name,
      key: volumeKey(volume.name),
      kind: volume.kind,
      healthy: volume.healthy,
      drives: volume.members.length,
      hottest: hottest(volume.members),
      usedPct: round(usedPct(volume)),
      freeTb: round(volume.free / BYTES_PER_TB),
      sizeTb: round(volume.size / BYTES_PER_TB),
    })),
    disks: disks.map((disk) => {
      const temp = diskTemp(disk);
      return {
        name: disk.name || disk.id,
        type: 'Drive',
        pool: disk.poolLabel || 'Drives',
        temp: temp || null,
        errors: disk.newBadSectors || 0,
        bad: diskBad(disk),
      };
    }),
    arrayState: volumes.length ? 'STARTED' : 'NO POOLS',
  };
}

const fingerprint = (pem) => {
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');
  return crypto.createHash('sha256').update(der).digest('hex').toUpperCase().match(/../g).join(':');
};

function cleanUrl(value) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  return url.origin;
}

class AsgardSource {
  constructor({ file, env = process.env, request = httpsRequest } = {}) {
    this.file = file;
    this.request = request;
    const managed = env.ASGARDOS_URL && env.ASGARDOS_TOKEN;
    this.managed = Boolean(managed);
    const config = managed
      ? { url: cleanUrl(env.ASGARDOS_URL), token: env.ASGARDOS_TOKEN.trim(), ca: (env.ASGARDOS_CA || '').trim(), node: (env.ASGARDOS_NODE || '').trim() }
      : this.load();
    // Bumped on every connect and disconnect, so a read that started before
    // one can't put the old Realm's stats back.
    this.generation = 0;
    this.reset(config);
  }

  load() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return { url: cleanUrl(saved.url), token: String(saved.token || ''), ca: String(saved.ca || ''), node: String(saved.node || '') };
    } catch {
      return { url: null, token: '', ca: '', node: '' };
    }
  }

  get configured() {
    return Boolean(this.config.url && this.config.token && this.config.ca);
  }

  // What the System page shows. Never includes the token itself.
  view() {
    const { url, node } = this.config;
    return {
      configured: this.configured,
      managed: this.managed,
      url,
      node: node || null,
      caFingerprint: this.caFingerprint,
      lastRead: this.lastRead,
      error: this.lastError || this.setupProblem(),
    };
  }

  // Why a connection AsgardOS set up can't be used, if it can't.
  setupProblem() {
    if (!this.managed || this.configured) return null;
    if (!this.config.url) return 'AsgardOS gave this app an address that is not https (ASGARDOS_URL). Reinstall the app from the AsgardOS App Store.';
    return 'AsgardOS gave this app no Realm certificate (ASGARDOS_CA). Reinstall the app from the AsgardOS App Store.';
  }

  get(pathname, config = this.config) {
    return this.request(new URL(pathname, config.url), { token: config.token, ca: config.ca, checkHost: config.checkHost === true });
  }

  async read(config = this.config) {
    const [nodes, alertsView] = await Promise.all([
      this.get('/api/v1/storage/nodes', config),
      this.get('/api/v1/alerts', config).catch(() => null),
    ]);
    if (!Array.isArray(nodes)) throw new Error('AsgardOS sent an unexpected storage list');
    if (config.node && !nodes.some((node) => node.node === config.node)) throw new Error(`AsgardOS has no node called ${config.node}`);
    return computeAsgardStats(nodes, alertsView, config.node);
  }

  // The stats, or null when the read failed or the connection changed meanwhile.
  async readStats() {
    const generation = this.generation;
    try {
      if (!this.configured) throw new Error('AsgardOS is not connected');
      const stats = await this.read();
      if (generation !== this.generation) return null;
      this.lastRead = new Date().toISOString();
      this.lastError = null;
      return { available: true, error: null, ...stats };
    } catch (error) {
      if (generation === this.generation) this.lastError = error.message;
      return null;
    }
  }

  // The Realm's CA, fetched once without checking (trust on first use). The
  // person sees its fingerprint and can compare it with AsgardOS's Access page.
  async fetchCa(url) {
    const pem = await this.request(new URL('/api/v1/realm/ca?download=1', url), { insecure: true, raw: true });
    const text = String(pem).trim();
    if (!/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/.test(text)) throw new Error('That address did not send an AsgardOS Realm certificate');
    return text;
  }

  // Saves a connection from the System page after checking it works.
  async connect({ url, token, node }) {
    this.refuseManaged();
    const origin = cleanUrl(url);
    if (!origin) throw new Error('Use the AsgardOS address that starts with https://');
    const ca = await this.fetchCa(origin);
    // The saved token is kept when the new address has the same Realm
    // certificate, so moving to another node of the same Realm needs no new
    // token. At a new address, the first read also checks that the server's
    // own certificate was issued for that address, so the token only goes to
    // the Realm node that lives there. A different certificate means a
    // different Realm, which needs its own token.
    const pasted = String(token || '').trim();
    const sameRealm = Boolean(this.config.ca) && ca === this.config.ca;
    const next = { url: origin, token: pasted || (sameRealm ? this.config.token : ''), ca, node: String(node || '').trim() };
    if (!next.token) {
      throw new Error(this.config.token && this.config.ca
        ? 'That address has a different Realm certificate. Paste a view-only API token for it.'
        : 'Paste a view-only API token from AsgardOS');
    }
    const moved = !pasted && origin !== this.config.url;
    try {
      await this.read({ ...next, checkHost: moved });
    } catch (error) {
      if (moved && error.code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
        throw new Error("That address's certificate is not issued for it. Paste the token again to use this address.");
      }
      throw error;
    }
    this.reset(next);
    this.save();
  }

  disconnect() {
    this.refuseManaged();
    this.reset({ url: null, token: '', ca: '', node: '' });
    try {
      fs.rmSync(this.file, { force: true });
    } catch {
      // Nothing saved.
    }
  }

  refuseManaged() {
    if (this.managed) throw new Error('AsgardOS set up this connection. Change it in AsgardOS instead.');
  }

  // A new connection: bumps the generation so a read of the old one is dropped.
  reset(config) {
    this.config = config;
    this.caFingerprint = config.ca ? fingerprint(config.ca) : null;
    this.generation += 1;
    this.lastRead = null;
    this.lastError = null;
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.config), { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }
}

// GET a JSON (or raw) answer from AsgardOS. The certificate must chain to the
// Realm's CA. The host name is only checked with checkHost (a saved token going
// to a new address), since nodes are often reached by an address their
// certificate lacks and only this Realm's CA is trusted.
function httpsRequest(url, { token, ca, insecure = false, raw = false, checkHost = false }) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'GET',
      headers: { Accept: raw ? '*/*' : 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      timeout: REQUEST_TIMEOUT_MS,
      ...(insecure ? { rejectUnauthorized: false } : { ca, ...(checkHost ? {} : { checkServerIdentity: () => undefined }) }),
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_RESPONSE) req.destroy(new Error('AsgardOS sent too much data'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode === 401 || res.statusCode === 403) return reject(new Error('AsgardOS refused the API token'));
        if (res.statusCode !== 200) return reject(new Error(`AsgardOS answered ${res.statusCode}`));
        if (raw) return resolve(body);
        try {
          resolve(JSON.parse(body));
        } catch {
          reject(new Error('AsgardOS sent something that is not JSON'));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('AsgardOS did not answer in time')));
    req.on('error', (error) => reject(Object.assign(new Error(error.code === 'ECONNREFUSED' ? 'Cannot reach AsgardOS at that address' : error.message), { code: error.code })));
    req.end();
  });
}

module.exports = { AsgardSource, computeAsgardStats, cleanUrl, fingerprint, volumeKey };
