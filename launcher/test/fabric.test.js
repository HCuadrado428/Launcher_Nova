const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { ensureFabric, latestLoader } = require('../main/fabric');

// Servidor de metadatos de Fabric de mentira.
let server;
let metaUrl;
let online = true;
const asked = [];

const profile = (loader) => ({
  id: `fabric-loader-${loader}-1.20.1`,
  inheritsFrom: '1.20.1',
  type: 'release',
  mainClass: 'net.fabricmc.loader.impl.launch.knot.KnotClient',
  arguments: { game: [], jvm: ['-DFabricMcEmu= net.minecraft.client.main.Main '] },
  libraries: [{ name: `net.fabricmc:fabric-loader:${loader}`, url: 'https://maven.fabricmc.net/' }],
});

before(async () => {
  server = http.createServer((req, res) => {
    asked.push(req.url);
    if (!online) return res.writeHead(503).end();
    if (req.url === '/v2/versions/loader/1.20.1') {
      return res.end(
        JSON.stringify([
          { loader: { version: '0.20.0-beta.1', stable: false } },
          { loader: { version: '0.19.5', stable: true } },
          { loader: { version: '0.19.4', stable: true } },
        ]),
      );
    }
    if (req.url === '/v2/versions/loader/1.12.2') return res.end('[]');
    const match = /^\/v2\/versions\/loader\/1\.20\.1\/([\w.+-]+)\/profile\/json$/.exec(req.url);
    if (match) return res.end(JSON.stringify(profile(match[1])));
    if (req.url.includes('/mal/')) return res.end(JSON.stringify({ hola: 'no es un perfil' }));
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  metaUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-fabric-'));
  const calls = { vanilla: 0, libraries: [] };
  return {
    root,
    calls,
    options: (extra = {}) => ({
      root,
      mcVersion: '1.20.1',
      loaderVersion: '',
      onProgress: () => {},
      metaUrl,
      installVanilla: async () => {
        calls.vanilla += 1;
      },
      installLibraries: async (dir, versionId) => {
        calls.libraries.push(versionId);
      },
      ...extra,
    }),
  };
}

test('sin versión fijada se usa la última estable (no las beta)', async () => {
  assert.equal(await latestLoader('1.20.1', metaUrl), '0.19.5');
  await assert.rejects(latestLoader('1.12.2', metaUrl), /no tiene una versión estable/);
});

test('instala el perfil de Fabric como versión que hereda de Minecraft', async () => {
  const { root, calls, options } = setup();
  const id = await ensureFabric(options());
  assert.equal(id, '1.20.1-fabric-0.19.5');
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'versions', id, `${id}.json`), 'utf8'));
  assert.equal(saved.id, id);
  assert.equal(saved.inheritsFrom, '1.20.1');
  assert.equal(saved.mainClass, 'net.fabricmc.loader.impl.launch.knot.KnotClient');
  assert.deepEqual(calls, { vanilla: 1, libraries: [id] });

  // La segunda vez ya está: no se descarga nada.
  assert.equal(await ensureFabric(options()), id);
  assert.equal(calls.vanilla, 1);

  // Una versión fijada en el panel se instala aparte.
  assert.equal(await ensureFabric(options({ loaderVersion: '0.19.4' })), '1.20.1-fabric-0.19.4');
  assert.equal(calls.vanilla, 2);
});

test('sin conexión con Fabric se sigue con la última que ya estaba instalada', async () => {
  const { options, calls } = setup();
  await ensureFabric(options());
  online = false;
  try {
    assert.equal(await ensureFabric(options()), '1.20.1-fabric-0.19.5');
    assert.equal(calls.vanilla, 1);
    // Si nunca se había instalado, se explica el problema.
    const fresh = setup();
    await assert.rejects(ensureFabric(fresh.options()), /No se pudo hablar con Fabric/);
  } finally {
    online = true;
  }
});

test('un perfil que no es de Fabric o una versión rara no se guardan', async () => {
  const { root, options } = setup();
  await assert.rejects(ensureFabric(options({ metaUrl: `${metaUrl}/mal`, loaderVersion: '0.19.5' })), /No se pudo instalar Fabric 0\.19\.5.*no es válido/);
  await assert.rejects(ensureFabric(options({ loaderVersion: '../../x' })), /no tiene una versión estable/);
  assert.ok(!fs.existsSync(path.join(root, 'versions')) || fs.readdirSync(path.join(root, 'versions')).length === 0);
});
