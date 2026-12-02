const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const yazl = require('yazl');
const { pipeline } = require('node:stream/promises');

// Copia de seguridad automática en el Bucket, sin volver a subir lo que ya está:
//   archivos/<sha1>       cada mod o archivo del modpack, subido una sola vez
//                         (el nombre es su SHA-1, así que nunca cambia);
//   copias/nova-panel-AAAAMMDD-HHMM.json
//                         una por día: el db.json del panel (modpacks, admins,
//                         jugadores, historial...). Pesa poco.
// Con una copia y los archivos que nombra se rehace el mismo .zip que
// «Descargar copia», que es lo que se descarga o se restaura desde el panel.
// Railway no borra objetos solo: aquí se quitan las copias de más y los
// archivos que ya no nombra ninguna copia.
//
// Las copias .zip completas de la primera versión siguen valiendo hasta que
// las desplacen las nuevas.

const COPIES = 'copias/';
const FILES = 'archivos/';
const KEY_RE = /^copias\/nova-panel-\d{8}-\d{4}\.(json|zip)$/;
const FILE_KEY_RE = /^archivos\/([a-f0-9]{40})$/;
const SHA1_RE = /^[a-f0-9]{40}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function keyFor(date) {
  const stamp = date.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  return `${COPIES}nova-panel-${stamp}.json`;
}

// Milisegundos hasta la próxima vez que el reloj marque "hourUtc":00 (UTC).
function msUntilHour(now, hourUtc) {
  const next = new Date(now);
  next.setUTCHours(hourUtc, 0, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next - now;
}

// SHA-1 de todos los archivos que nombra un db.json (modpacks e historial).
function referencedFiles(raw) {
  const used = new Set();
  const add = (state) => {
    for (const item of [...((state && state.mods) || []), ...((state && state.files) || [])]) {
      if (item && SHA1_RE.test(item.sha1)) used.add(item.sha1);
    }
  };
  for (const modpack of Object.values((raw && raw.modpacks) || {})) add(modpack);
  for (const list of Object.values((raw && raw.history) || {})) {
    for (const state of Array.isArray(list) ? list : []) add(state);
  }
  return used;
}

function createAutoBackup({ store, s3, hourUtc = 3, keep = 7, withHistory = true, log = console, now = () => new Date() }) {
  const status = { running: false, last: null, lastError: null };
  let timer = null;

  async function copies() {
    const items = (await s3.list(COPIES)).filter((item) => KEY_RE.test(item.key));
    // El nombre lleva la fecha: ordenar por nombre es ordenar por fecha.
    return items.sort((a, b) => (a.key < b.key ? 1 : -1));
  }

  async function storedFiles() {
    const stored = new Set();
    for (const item of await s3.list(FILES)) {
      const match = FILE_KEY_RE.exec(item.key);
      if (match) stored.add(match[1]);
    }
    return stored;
  }

  async function readCopy(key) {
    try {
      return JSON.parse(await s3.getText(key));
    } catch (err) {
      throw new Error(`No se pudo leer la copia ${key.slice(COPIES.length)}: ${err.message}`);
    }
  }

  // Quita las copias de más y luego los archivos que no nombra ninguna de las
  // que quedan. Si una copia no se puede leer, no se borra ningún archivo.
  async function prune() {
    const all = await copies();
    for (const item of all.slice(keep)) await s3.remove(item.key);
    const used = new Set();
    for (const item of all.slice(0, keep)) {
      if (!item.key.endsWith('.json')) continue;
      for (const sha1 of referencedFiles(await readCopy(item.key))) used.add(sha1);
    }
    let removedFiles = 0;
    for (const sha1 of await storedFiles()) {
      if (!used.has(sha1)) {
        await s3.remove(`${FILES}${sha1}`);
        removedFiles++;
      }
    }
    return { copies: Math.max(0, all.length - keep), files: removedFiles };
  }

  async function runNow() {
    if (status.running) return false;
    status.running = true;
    const started = now();
    const tmp = path.join(store.tmpDir, `autobackup-${crypto.randomUUID()}.json`);
    try {
      const raw = store.exportData({ withHistory });
      const stored = await storedFiles();
      let uploaded = 0;
      let uploadedBytes = 0;
      for (const sha1 of referencedFiles(JSON.parse(raw))) {
        if (stored.has(sha1)) continue;
        const file = store.filePath(sha1);
        if (!fs.existsSync(file)) throw new Error(`Falta en el servidor el archivo ${sha1.slice(0, 8)}...`);
        const { size } = await s3.putFile(`${FILES}${sha1}`, file);
        uploaded++;
        uploadedBytes += size;
      }
      // La copia se sube la última: solo existe si ya están todos sus archivos.
      fs.writeFileSync(tmp, raw);
      const key = keyFor(started);
      await s3.putFile(key, tmp, 'application/json');
      const removed = await prune();
      status.last = { key, at: started.toISOString(), uploaded, uploadedBytes };
      status.lastError = null;
      log.log(
        `Copia automática ${key}: ${uploaded} archivos nuevos (${Math.round(uploadedBytes / 1024 / 1024)} MB), ` +
          `${removed.copies} copias y ${removed.files} archivos antiguos borrados.`,
      );
      return true;
    } catch (err) {
      status.lastError = { at: started.toISOString(), message: err.message };
      log.warn('[AVISO] La copia automática ha fallado:', err.message);
      return false;
    } finally {
      fs.rmSync(tmp, { force: true });
      status.running = false;
    }
  }

  // Rehace en "zipPath" el .zip de la copia "key", igual que el de «Descargar
  // copia». Los archivos se toman del servidor si siguen ahí y, si no, del Bucket.
  async function buildZip(key, zipPath) {
    if (!KEY_RE.test(key)) throw new Error('Esa copia no existe.');
    if (key.endsWith('.zip')) return s3.download(key, zipPath);
    const raw = await readCopy(key);
    const workDir = `${zipPath}.archivos`;
    fs.mkdirSync(workDir, { recursive: true });
    try {
      const zip = new yazl.ZipFile();
      zip.addBuffer(Buffer.from(JSON.stringify(raw)), 'db.json');
      for (const sha1 of referencedFiles(raw)) {
        let file = store.filePath(sha1);
        if (!fs.existsSync(file)) {
          file = path.join(workDir, sha1);
          await s3.download(`${FILES}${sha1}`, file);
        }
        zip.addFile(file, `files/${sha1}.jar`, { compress: false });
      }
      zip.end();
      await pipeline(zip.outputStream, fs.createWriteStream(zipPath));
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  function schedule() {
    timer = setTimeout(async () => {
      await runNow();
      schedule();
    }, msUntilHour(now(), hourUtc));
    timer.unref();
  }

  return {
    hourUtc,
    keep,
    status,
    copies,
    runNow,
    buildZip,
    isValidKey: (key) => KEY_RE.test(String(key || '')),

    // Programa la copia diaria. Si la última del Bucket tiene más de un día
    // (o no hay ninguna), hace una a los pocos minutos de arrancar: así un
    // despliegue justo a la hora de la copia no hace que se salte un día.
    async start({ catchUpDelayMs = 2 * 60 * 1000 } = {}) {
      schedule();
      try {
        const [latest] = await copies();
        if (latest) status.last = { key: latest.key, at: latest.lastModified };
        const age = latest && latest.lastModified ? now() - new Date(latest.lastModified) : Number.POSITIVE_INFINITY;
        if (age > DAY_MS) setTimeout(runNow, catchUpDelayMs).unref();
      } catch (err) {
        status.lastError = { at: now().toISOString(), message: err.message };
        log.warn('[AVISO] No se pudo leer el Bucket de las copias:', err.message);
      }
    },

    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

module.exports = { createAutoBackup, msUntilHour, keyFor, referencedFiles };
