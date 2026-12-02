const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const { createAutoBackup, msUntilHour, keyFor } = require('../src/autobackup');
const { restoreBackup } = require('../src/backup');
const { createStore } = require('../src/store');

// Un Bucket falso en memoria con la misma forma que el de src/s3.js.
function memoryBucket() {
  const objects = new Map();
  return {
    objects,
    fail: false,
    puts: [],
    async putFile(key, file) {
      if (this.fail) throw new Error('sin conexión');
      const body = fs.readFileSync(file);
      objects.set(key, { body, lastModified: new Date().toISOString() });
      this.puts.push(key);
      return { key, size: body.length };
    },
    async list(prefix) {
      return [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, v]) => ({ key, size: v.body.length, lastModified: v.lastModified }));
    },
    async getText(key) {
      if (!objects.has(key)) throw new Error('404');
      return objects.get(key).body.toString('utf8');
    },
    async download(key, file) {
      if (!objects.has(key)) throw new Error('404');
      fs.writeFileSync(file, objects.get(key).body);
    },
    async remove(key) {
      objects.delete(key);
    },
    presignGet(key, { expires }) {
      return `https://bucket.example/${key}?expires=${expires}`;
    },
  };
}

// Añade al modpack normal un .jar con el contenido dado.
function addJar(store, name, content) {
  const body = Buffer.from(content);
  const sha1 = crypto.createHash('sha1').update(body).digest('hex');
  const tmpPath = path.join(store.tmpDir, `${name}.tmp`);
  fs.writeFileSync(tmpPath, body);
  store.addMod('normal', { tmpPath, filename: `${name}.jar`, sha1, size: body.length });
  return sha1;
}

const quiet = { log() {}, warn() {} };

test('calcula cuánto falta para la hora de la copia', () => {
  const now = new Date('2026-12-02T01:30:00Z');
  assert.equal(msUntilHour(now, 3), 90 * 60 * 1000);
  assert.equal(msUntilHour(new Date('2026-12-02T03:00:00Z'), 3), 24 * 60 * 60 * 1000);
  assert.equal(keyFor(new Date('2026-12-02T03:00:12Z')), 'copias/nova-panel-20261202-0300.json');
});

test('sube cada archivo una sola vez y cada día solo la copia de datos', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-auto-'));
  try {
    const store = createStore(dir, { historyGroupMs: 0 });
    const bucket = memoryBucket();
    let day = 1;
    const auto = createAutoBackup({
      store,
      s3: bucket,
      keep: 3,
      withHistory: false,
      log: quiet,
      now: () => new Date(`2026-12-${String(day).padStart(2, '0')}T03:00:00Z`),
    });
    const a = addJar(store, 'a', 'mod a');
    const b = addJar(store, 'b', 'mod b');
    assert.equal(await auto.runNow(), true);
    assert.deepEqual(bucket.puts.sort(), [`archivos/${a}`, `archivos/${b}`, 'copias/nova-panel-20261201-0300.json'].sort());
    assert.deepEqual(auto.status.last.uploaded, 2);

    // Al día siguiente no ha cambiado ningún mod: solo se sube la copia de datos.
    day = 2;
    bucket.puts = [];
    assert.equal(await auto.runNow(), true);
    assert.deepEqual(bucket.puts, ['copias/nova-panel-20261202-0300.json']);
    assert.equal(auto.status.last.uploaded, 0);

    // Se quita "a" y se añade "c": solo sube "c".
    const modA = JSON.parse(store.exportData()).modpacks.normal.mods.find((m) => m.sha1 === a);
    assert.equal(store.removeMods('normal', [modA.id]), 1);
    day = 3;
    bucket.puts = [];
    const c = addJar(store, 'c', 'mod c');
    assert.equal(await auto.runNow(), true);
    assert.deepEqual(bucket.puts, [`archivos/${c}`, 'copias/nova-panel-20261203-0300.json']);

    // Pasan los días: se quedan 3 copias y ningún archivo que necesiten se borra.
    for (day = 4; day <= 6; day++) assert.equal(await auto.runNow(), true);
    const keys = [...bucket.objects.keys()].sort();
    assert.deepEqual(keys.filter((k) => k.startsWith('copias/')), [
      'copias/nova-panel-20261204-0300.json',
      'copias/nova-panel-20261205-0300.json',
      'copias/nova-panel-20261206-0300.json',
    ]);
    for (const sha1 of [b, c]) assert.ok(keys.includes(`archivos/${sha1}`));
    // "a" ya no está en ninguna de las 3 copias que quedan.
    assert.equal(keys.includes(`archivos/${a}`), false);
    assert.deepEqual(fs.readdirSync(store.tmpDir), []);

    bucket.fail = true;
    assert.equal(await auto.runNow(), false);
    assert.equal(auto.status.lastError.message, 'sin conexión');
    assert.equal(auto.status.running, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('borra del Bucket los archivos que ya no nombra ninguna copia', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-auto-prune-'));
  try {
    const store = createStore(dir, { historyGroupMs: 0 });
    const bucket = memoryBucket();
    let day = 1;
    const auto = createAutoBackup({
      store,
      s3: bucket,
      keep: 2,
      withHistory: false,
      log: quiet,
      now: () => new Date(`2026-12-${String(day).padStart(2, '0')}T03:00:00Z`),
    });
    const old = addJar(store, 'viejo', 'version 1');
    assert.equal(await auto.runNow(), true);
    // Otra versión del mismo archivo sustituye a la anterior.
    day = 2;
    const nuevo = addJar(store, 'viejo', 'version 2');
    assert.equal(await auto.runNow(), true);
    assert.ok(bucket.objects.has(`archivos/${old}`), 'la copia del día 1 aún lo necesita');
    day = 3;
    assert.equal(await auto.runNow(), true);
    assert.equal(bucket.objects.has(`archivos/${old}`), false);
    assert.ok(bucket.objects.has(`archivos/${nuevo}`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rehace el .zip de una copia aunque el servidor haya perdido los mods', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-auto-zip-'));
  try {
    const store = createStore(dir, { historyGroupMs: 0 });
    const bucket = memoryBucket();
    const auto = createAutoBackup({ store, s3: bucket, log: quiet });
    const a = addJar(store, 'a', 'mod a');
    assert.equal(await auto.runNow(), true);
    const key = auto.status.last.key;

    // Se pierde el volumen: ni datos ni mods.
    fs.rmSync(store.filePath(a));
    const zipPath = path.join(dir, 'copia.zip');
    await auto.buildZip(key, zipPath);
    const fresh = createStore(fs.mkdtempSync(path.join(os.tmpdir(), 'nova-auto-fresh-')));
    const result = await restoreBackup(fresh, zipPath);
    assert.equal(result.mods, 1);
    assert.equal(fs.readFileSync(fresh.filePath(a), 'utf8'), 'mod a');
    await assert.rejects(auto.buildZip('copias/otra.json', zipPath), /no existe/);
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
    assert.match(link.data.url, /^\/api\/panel\/autobackup\/download\?t=/);
    const zip = await fetch(base + link.data.url);
    assert.equal(zip.status, 200);
    assert.match(zip.headers.get('content-disposition'), /nova-panel-\d{8}-\d{4}\.zip/);
    assert.equal(Buffer.from(await zip.arrayBuffer()).readUInt32LE(0), 0x04034b50);

    // Restaurar desde el Bucket deja el panel como estaba.
    const restored = await call('/api/panel/autobackup/restore', { method: 'POST', token, body: { key: state.copies[0].key } });
    assert.equal(restored.status, 200);
    assert.ok(restored.data.modpacks);

    // Las .zip completas de antes salen directamente del Bucket.
    bucket.objects.set('copias/nova-panel-20261201-0300.zip', { body: Buffer.from('zip'), lastModified: '2026-12-01T03:00:00Z' });
    const old = await call('/api/panel/autobackup/link', { method: 'POST', token, body: { key: 'copias/nova-panel-20261201-0300.zip' } });
    assert.equal(old.data.url, 'https://bucket.example/copias/nova-panel-20261201-0300.zip?expires=300');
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
