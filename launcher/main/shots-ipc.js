const fs = require('node:fs');
const { ipcMain, protocol, nativeImage, clipboard, shell } = require('electron');
const { instanceDir } = require('./paths');
const { listScreenshots, shotPath, screenshotsDir } = require('./screenshots');
const { t } = require('../i18n');

// Sección Capturas del launcher (proceso principal): miniaturas y botones.
// La lógica que no depende de Electron está en main/screenshots.js.

// Las miniaturas se sirven a la ventana por un protocolo propio
// (nova-shot://thumb/<modpack>/<archivo>): la ventana no puede leer el disco,
// y así tampoco puede pedir nada que no sea una captura.
protocol.registerSchemesAsPrivileged([{ scheme: 'nova-shot', privileges: { standard: true, secure: true } }]);

const THUMB_WIDTH = 480;
const thumbCache = new Map();

function thumbnail(file) {
  const key = `${file}:${fs.statSync(file).mtimeMs}`;
  if (!thumbCache.has(key)) {
    const image = nativeImage.createFromPath(file);
    if (image.isEmpty()) return null;
    const { width } = image.getSize();
    const small = width > THUMB_WIDTH ? image.resize({ width: THUMB_WIDTH, quality: 'good' }) : image;
    if (thumbCache.size > 300) thumbCache.clear();
    thumbCache.set(key, small.toJPEG(82));
  }
  return thumbCache.get(key);
}

function registerShotProtocol() {
  protocol.handle('nova-shot', (request) => {
    try {
      const url = new URL(request.url);
      const [modpackId, name] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      const file = url.hostname === 'thumb' ? shotPath(instanceDir(modpackId), name) : null;
      const jpeg = file ? thumbnail(file) : null;
      if (!jpeg) return new Response(null, { status: 404 });
      return new Response(jpeg, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' } });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
}

function shotOrThrow(modpackId, name) {
  const file = shotPath(instanceDir(String(modpackId)), name);
  if (!file) throw new Error(t('err.shotGone'));
  return file;
}

ipcMain.handle('list-screenshots', (event, modpackId) => listScreenshots(instanceDir(String(modpackId))));
ipcMain.handle('open-screenshot', (event, { modpackId, name }) => shell.openPath(shotOrThrow(modpackId, name)));
ipcMain.handle('copy-screenshot', (event, { modpackId, name }) => {
  clipboard.writeImage(nativeImage.createFromPath(shotOrThrow(modpackId, name)));
  return true;
});
// Borrar manda la captura a la papelera: se puede recuperar.
ipcMain.handle('delete-screenshot', async (event, { modpackId, name }) => {
  await shell.trashItem(shotOrThrow(modpackId, name));
  return true;
});
ipcMain.handle('open-screenshots-folder', (event, modpackId) => {
  const dir = screenshotsDir(instanceDir(String(modpackId)));
  fs.mkdirSync(dir, { recursive: true });
  return shell.openPath(dir);
});

module.exports = { registerShotProtocol };
