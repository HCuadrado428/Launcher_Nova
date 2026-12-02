const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { createAutoBackup, msUntilHour, keyFor } = require('../src/autobackup');
const { createStore } = require('../src/store');

// Un Bucket falso en memoria con la misma forma que el de src/s3.js.
function memoryBucket() {
  const objects = new Map();
  return {
    objects,
    fail: false,
    async putFile(key, file) {
      if (this.fail) throw new Error('sin conexión');
      const body = fs.readFileSync(file);
      objects.set(key, { body, lastModified: new Date().toISOString() });
      return { key, size: body.length };
    },
    async list(prefix) {
      return [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, v]) => ({ key, size: v.body.length, lastModified: v.lastModified }));
    },
    async remove(key) {
      objects.delete(key);
    },
    presignGet(key, { expires }) {
      return `https://bucket.example/${key}?expires=${expires}`;
    },
  };
}

const quiet = { log() {}, warn() {} };

test('calcula cuánto falta para la hora de la copia', () => {
  const now = new Date('2026-12-02T01:30:00Z');
  assert.equal(msUntilHour(now, 3), 90 * 60 * 1000);
  assert.equal(msUntilHour(new Date('2026-12-02T03:00:00Z'), 3), 24 * 60 * 60 * 1000);
  assert.equal(keyFor(new Date('2026-12-02T03:00:12Z')), 'copias/nova-panel-20261202-0300.zip');
});

test('sube la copia y se queda solo con las últimas', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-auto-'));
  try {
    const store = createStore(dir);
    const bucket = memoryBucket();
    let day = 1;
    const auto = createAutoBackup({
      store,
      s3: bucket,
      keep: 3,
      log: quiet,
      now: () => new Date(`2026-12-${String(day).padStart(2, '0')}T03:00:00Z`),
    });
    for (day = 1; day <= 5; day++) assert.equal(await auto.runNow(), true);
    assert.deepEqual(
      [...bucket.objects.keys()].sort(),
      ['copias/nova-panel-20261203-0300.zip', 'copias/nova-panel-20261204-0300.zip', 'copias/nova-panel-20261205-0300.zip'],
    );
    // Es un .zip de verdad con el db.json dentro.
    const zip = bucket.objects.get('copias/nova-panel-20261205-0300.zip').body;
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    assert.ok(zip.includes(Buffer.from('db.json')));
    assert.equal(auto.status.last.key, 'copias/nova-panel-20261205-0300.zip');
    // No deja archivos temporales.
    assert.deepEqual(fs.readdirSync(store.tmpDir), []);

    bucket.fail = true;
    assert.equal(await auto.runNow(), false);
    assert.equal(auto.status.lastError.message, 'sin conexión');
    assert.equal(auto.status.running, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('el panel ve las copias y pide el enlace de descarga', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-auto-api-'));
  const bucket = memoryBucket();
  const app = createApp({
    dataDir: dir,
    jwtSecret: 'x'.repeat(48),
    ownerEmail: 'noovaasmp@gmail.com',
    googleClientId: 'test-client',
    rateLimitMax: 1000,
    verifyGoogleCredential: async () => ({ email: 'noovaasmp@gmail.com' }),
    fetchMinecraftProfile: async () => null,
    lookupMojangProfile: async () => null,
    bucket,
    autoBackup: { keep: 5, hourUtc: 4, log: quiet },
  });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, { method = 'GET', body, token } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };
  try {
    assert.equal((await call('/api/panel/autobackup')).status, 401);
    const { token } = (await call('/api/panel/login', { method: 'POST', body: { credential: 'x' } })).data;

    let state = (await call('/api/panel/autobackup', { token })).data;
    assert.equal(state.enabled, true);
    assert.equal(state.hourUtc, 4);
    assert.equal(state.keep, 5);
    assert.deepEqual(state.copies, []);

    state = (await call('/api/panel/autobackup/run', { method: 'POST', token })).data;
    assert.equal(state.running, true);
    for (let i = 0; i < 50 && app.autoBackup.status.running; i++) await new Promise((r) => setTimeout(r, 20));
    state = (await call('/api/panel/autobackup', { token })).data;
    assert.equal(state.running, false);
    assert.equal(state.copies.length, 1);

    const link = await call('/api/panel/autobackup/link', { method: 'POST', token, body: { key: state.copies[0].key } });
    assert.equal(link.status, 200);
    assert.match(link.data.url, /^https:\/\/bucket\.example\/copias\/nova-panel-\d{8}-\d{4}\.zip\?expires=300$/);
    // Solo se firman nombres de copias, nada de rutas inventadas.
    const bad = await call('/api/panel/autobackup/link', { method: 'POST', token, body: { key: '../db.json' } });
    assert.equal(bad.status, 400);
  } finally {
    server.close();
    app.flushData();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sin Bucket las copias automáticas salen desactivadas', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-auto-off-'));
  const app = createApp({
    dataDir: dir,
    jwtSecret: 'x'.repeat(48),
    ownerEmail: 'noovaasmp@gmail.com',
    googleClientId: 'test-client',
    rateLimitMax: 1000,
    verifyGoogleCredential: async () => ({ email: 'noovaasmp@gmail.com' }),
    fetchMinecraftProfile: async () => null,
    lookupMojangProfile: async () => null,
  });
  assert.equal(app.autoBackup, null);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const login = await fetch(`${base}/api/panel/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'x' }),
    });
    const { token } = await login.json();
    const res = await fetch(`${base}/api/panel/autobackup`, { headers: { Authorization: `Bearer ${token}` } });
    assert.deepEqual(await res.json(), { enabled: false });
    const run = await fetch(`${base}/api/panel/autobackup/run`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(run.status, 400);
  } finally {
    server.close();
    app.flushData();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
