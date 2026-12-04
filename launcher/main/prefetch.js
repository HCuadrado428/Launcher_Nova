const fs = require('node:fs');
const path = require('node:path');
const { planSync, planFiles, loadMeta, safeModFilename, safeExtraPath, wantedMods, sha1File } = require('./sync');

// Descarga previa de una actualización del modpack.
//
// Con el launcher abierto se mira de vez en cuando si el modpack ha cambiado
// y lo que haga falta se baja a una caché aparte (un archivo por sha1). La
// carpeta del juego no se toca: así da igual que el juego esté abierto o que
// el jugador no llegue a pulsar Jugar. Al pulsar Jugar, la sincronización de
// siempre coge los archivos de la caché en vez de bajarlos (y los comprueba
// igual que si vinieran del servidor).
//
// No depende de Electron, como sync.js, para poder probarlo con node --test.

const SHA1_RE = /^[a-f0-9]{40}$/;
const TMP_SUFFIX = '.descargando';

const cachePath = (cacheDir, sha1) => path.join(cacheDir, sha1);

// ¿Está ya en la caché y entero? Se mira el tamaño (rápido); el sha1 lo
// vuelve a comprobar la sincronización al usarlo.
function cached(cacheDir, item) {
  try {
    const stat = fs.statSync(cachePath(cacheDir, item.sha1));
    return stat.isFile() && (!(item.size > 0) || stat.size === item.size);
  } catch {
    return false;
  }
}

// Lo que tendría que bajar la próxima sincronización: los mods y archivos
// sueltos que faltan o han cambiado (con la misma lógica que sync.js).
async function pendingDownloads({ instanceDir, manifest, disabled = [] }) {
  const mods = (manifest.mods || []).filter((mod) => safeModFilename(mod.filename) && SHA1_RE.test(mod.sha1));
  const files = (Array.isArray(manifest.files) ? manifest.files : []).filter(
    (file) => safeExtraPath(file.path) && SHA1_RE.test(file.sha1),
  );
  const meta = loadMeta(instanceDir);
  const modsDir = path.join(instanceDir, 'mods');
  let existing = [];
  try {
    existing = fs.readdirSync(modsDir);
  } catch {
    // Sin carpeta de mods todavía: falta todo.
  }
  const sizeOf = (filename) => {
    try {
      return fs.statSync(path.join(modsDir, filename)).size;
    } catch {
      return null;
    }
  };
  const { toDownload } = planSync(meta.mods, wantedMods(mods, disabled), existing, sizeOf);
  const currentSha1 = async (filePath) => {
    const full = path.join(instanceDir, ...filePath.split('/'));
    try {
      return fs.statSync(full).isFile() ? await sha1File(full) : null;
    } catch {
      return null;
    }
  };
  const filePlan = await planFiles(
    meta.files.filter((f) => safeExtraPath(f.path)),
    files,
    currentSha1,
  );
  // Un mismo contenido puede salir dos veces (mismo archivo en dos sitios).
  const bySha1 = new Map();
  for (const item of [...toDownload, ...filePlan.toDownload]) bySha1.set(item.sha1, item);
  return [...bySha1.values()];
}

// Baja a la caché lo que haga falta, de uno en uno para no comerse la
// conexión del jugador. Borra de la caché lo que ya no sirve (de una
// actualización anterior que no se llegó a usar).
// download(item, destPath) deja el archivo en destPath.
// shouldStop(): si devuelve true se deja a medias (p. ej. el jugador ha
// pulsado Jugar); lo bajado hasta ahí sigue valiendo.
// Devuelve { complete, downloaded, bytes, pending }.
async function prefetchUpdate({ instanceDir, cacheDir, manifest, disabled = [], download, shouldStop = () => false }) {
  const pending = await pendingDownloads({ instanceDir, manifest, disabled });
  fs.mkdirSync(cacheDir, { recursive: true });
  const wanted = new Set(pending.map((item) => item.sha1));
  for (const name of fs.readdirSync(cacheDir)) {
    if (!wanted.has(name)) fs.rmSync(path.join(cacheDir, name), { force: true, recursive: true });
  }
  let downloaded = 0;
  let bytes = 0;
  for (const item of pending) {
    if (cached(cacheDir, item)) continue;
    if (shouldStop()) return { complete: false, downloaded, bytes, pending: pending.length };
    const dest = cachePath(cacheDir, item.sha1);
    const tmp = `${dest}${TMP_SUFFIX}`;
    try {
      await download(item, tmp);
      if ((await sha1File(tmp)) !== item.sha1) throw new Error(`Descarga dañada: ${item.sha1}`);
      fs.renameSync(tmp, dest);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    downloaded++;
    bytes += item.size || 0;
  }
  return { complete: true, downloaded, bytes, pending: pending.length };
}

// Si la caché tiene ese archivo, lo copia a destPath y devuelve true.
function takeFromCache(cacheDir, sha1, destPath) {
  if (!SHA1_RE.test(String(sha1))) return false;
  try {
    fs.copyFileSync(cachePath(cacheDir, sha1), destPath);
    return true;
  } catch {
    return false;
  }
}

function clearCache(cacheDir) {
  fs.rmSync(cacheDir, { recursive: true, force: true });
}

module.exports = { prefetchUpdate, pendingDownloads, takeFromCache, clearCache };
