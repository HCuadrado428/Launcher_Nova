const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readModInfo, readModId } = require('../main/jarinfo');
const { makeZip, forgeJar, fabricJar } = require('../../server/testlib/zip');

test('el jarinfo del launcher y el del servidor son el mismo archivo', () => {
  const launcher = fs.readFileSync(path.join(__dirname, '..', 'main', 'jarinfo.js'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, '..', '..', 'server', 'src', 'jarinfo.js'), 'utf8');
  assert.equal(launcher, server, 'copia server/src/jarinfo.js en launcher/main/jarinfo.js');
});

test('reconoce mods de Forge, NeoForge, Fabric y Quilt', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-jarinfo-'));
  const write = (name, buffer) => {
    const file = path.join(tmp, name);
    fs.writeFileSync(file, buffer);
    return file;
  };
  try {
    assert.deepEqual(await readModInfo(write('forge.jar', forgeJar('Create'))), { modId: 'create', loaders: ['forge'] });
    assert.deepEqual(await readModInfo(write('fabric.jar', fabricJar('sodium'))), { modId: 'sodium', loaders: ['fabric'] });
    const neo = makeZip({ 'META-INF/neoforge.mods.toml': '[[mods]]\nmodId="jei"\n' });
    assert.deepEqual(await readModInfo(write('neo.jar', neo)), { modId: 'jei', loaders: ['neoforge'] });
    const quilt = makeZip({ 'quilt.mod.json': JSON.stringify({ quilt_loader: { id: 'qsl' } }) });
    assert.deepEqual(await readModInfo(write('quilt.jar', quilt)), { modId: 'qsl', loaders: ['quilt'] });
    assert.equal(await readModId(write('roto.jar', Buffer.from('no es un zip'))), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
