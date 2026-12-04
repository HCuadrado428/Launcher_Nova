const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { syncMods } = require('../main/sync');
const { prefetchUpdate, pendingDownloads, takeFromCache, clearCache } = require('../main/prefetch');

// Descarga previa: baja a la caché lo que cambiaría al pulsar Jugar, sin
// tocar la carpeta del juego, y la sincronización luego lo coge de ahí.

const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');

// Un «servidor» de mentira: contenido por sha1 y cuántas veces se ha pedido.
function fakeServer(contents) {
  const bySha1 = new Map(contents.map((c) => [sha1(Buffer.from(c)), Buffer.from(c)]));
  const calls = [];
  return {
    calls,
    download: async (item, dest) => {
      calls.push(item.sha1);
      fs.writeFileSync(dest, bySha1.get(item.sha1));
    },
  };
}

const mod = (filename, content, extra = {}) => ({
  filename,
  sha1: sha1(Buffer.from(content)),
  size: Buffer.byteLength(content),
  ...extra,
});

function dirs() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-prefetch-'));
  return { instanceDir: path.join(tmp, 'instance'), cacheDir: path.join(tmp, 'cache') };
}

test('baja a la caché solo lo que ha cambiado y la sincronización lo usa sin volver a bajarlo', async () => {
  const { instanceDir, cacheDir } = dirs();
  const v1 = { versionHash: 'v1', mods: [mod('a.jar', 'A1'), mod('b.jar', 'B1')], files: [] };
  const server = fakeServer(['A1', 'B1', 'A2', 'C1', 'cfg']);
  await syncMods({ instanceDir, manifest: v1, download: server.download });
  server.calls.length = 0;

  const cfg = { path: 'config/x.toml', sha1: sha1(Buffer.from('cfg')), size: 3 };
  const v2 = { versionHash: 'v2', mods: [mod('a.jar', 'A2'), mod('b.jar', 'B1'), mod('c.jar', 'C1')], files: [cfg] };
  const result = await prefetchUpdate({ instanceDir, cacheDir, manifest: v2, download: server.download });
  assert.equal(result.complete, true);
  assert.equal(result.downloaded, 3);
  assert.deepEqual(server.calls.sort(), [v2.mods[0].sha1, v2.mods[2].sha1, cfg.sha1].sort());
  // La carpeta del juego sigue como estaba.
  assert.deepEqual(fs.readdirSync(path.join(instanceDir, 'mods')).sort(), ['a.jar', 'b.jar']);
  assert.equal(fs.existsSync(path.join(instanceDir, 'config')), false);
  assert.equal(fs.readFileSync(path.join(instanceDir, 'mods', 'a.jar'), 'utf8'), 'A1');

  // Otra vuelta no baja nada.
  server.calls.length = 0;
  const again = await prefetchUpdate({ instanceDir, cacheDir, manifest: v2, download: server.download });
  assert.equal(again.downloaded, 0);
  assert.equal(server.calls.length, 0);

  // Al pulsar Jugar: todo sale de la caché.
  await syncMods({
    instanceDir,
    manifest: v2,
    download: async (item, dest) => {
      if (!takeFromCache(cacheDir, item.sha1, dest)) await server.download(item, dest);
    },
  });
  assert.equal(server.calls.length, 0);
  assert.equal(fs.readFileSync(path.join(instanceDir, 'mods', 'a.jar'), 'utf8'), 'A2');
  assert.equal(fs.readFileSync(path.join(instanceDir, 'config', 'x.toml'), 'utf8'), 'cfg');
  assert.deepEqual(await pendingDownloads({ instanceDir, manifest: v2 }), []);
  clearCache(cacheDir);
  assert.equal(fs.existsSync(cacheDir), false);
});

test('borra de la caché lo de una actualización anterior que ya no hace falta', async () => {
  const { instanceDir, cacheDir } = dirs();
  const server = fakeServer(['A1', 'A2', 'A3']);
  await syncMods({ instanceDir, manifest: { versionHash: 'v1', mods: [mod('a.jar', 'A1')] }, download: server.download });
  const v2 = { versionHash: 'v2', mods: [mod('a.jar', 'A2')] };
  await prefetchUpdate({ instanceDir, cacheDir, manifest: v2, download: server.download });
  assert.deepEqual(fs.readdirSync(cacheDir), [v2.mods[0].sha1]);
  const v3 = { versionHash: 'v3', mods: [mod('a.jar', 'A3')] };
  await prefetchUpdate({ instanceDir, cacheDir, manifest: v3, download: server.download });
  assert.deepEqual(fs.readdirSync(cacheDir), [v3.mods[0].sha1]);
});

test('no baja opcionales desactivados y para si se lo piden', async () => {
  const { instanceDir, cacheDir } = dirs();
  const server = fakeServer(['A1', 'O1', 'B1']);
  await syncMods({ instanceDir, manifest: { versionHash: 'v1', mods: [mod('a.jar', 'A1')] }, download: server.download });
  const v2 = {
    versionHash: 'v2',
    mods: [mod('a.jar', 'A1'), mod('opt.jar', 'O1', { optional: true, modId: 'opt' }), mod('b.jar', 'B1')],
  };
  const pending = await pendingDownloads({ instanceDir, manifest: v2, disabled: ['opt'] });
  assert.deepEqual(pending.map((m) => m.filename), ['b.jar']);

  const stopped = await prefetchUpdate({ instanceDir, cacheDir, manifest: v2, download: server.download, shouldStop: () => true });
  assert.equal(stopped.complete, false);
  assert.equal(stopped.downloaded, 0);
});

test('una descarga dañada no se queda en la caché', async () => {
  const { instanceDir, cacheDir } = dirs();
  const manifest = { versionHash: 'v1', mods: [mod('a.jar', 'A1')] };
  fs.mkdirSync(path.join(instanceDir, 'mods'), { recursive: true });
  await assert.rejects(
    prefetchUpdate({ instanceDir, cacheDir, manifest, download: async (item, dest) => fs.writeFileSync(dest, 'otra cosa') }),
  );
  assert.deepEqual(fs.readdirSync(cacheDir), []);
  assert.equal(takeFromCache(cacheDir, manifest.mods[0].sha1, path.join(cacheDir, 'x')), false);
});
