const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeBackup } = require('./backup');

// Copia de seguridad automática: una vez al día genera la misma copia .zip
// que «Descargar copia» del panel, la sube al Bucket y se queda con las
// últimas "keep". Railway no borra objetos solo (no tiene reglas de caducidad),
// así que las antiguas se borran aquí.

const PREFIX = 'copias/';
const KEY_RE = /^copias\/nova-panel-\d{8}-\d{4}\.zip$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function keyFor(date) {
  const stamp = date.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  return `${PREFIX}nova-panel-${stamp}.zip`;
}

// Milisegundos hasta la próxima vez que el reloj marque "hourUtc":00 (UTC).
function msUntilHour(now, hourUtc) {
  const next = new Date(now);
  next.setUTCHours(hourUtc, 0, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next - now;
}

function createAutoBackup({ store, s3, hourUtc = 3, keep = 14, withHistory = true, log = console, now = () => new Date() }) {
  const status = { running: false, last: null, lastError: null };
  let timer = null;

  async function copies() {
    const items = (await s3.list(PREFIX)).filter((item) => KEY_RE.test(item.key));
    // El nombre lleva la fecha: ordenar por nombre es ordenar por fecha.
    return items.sort((a, b) => (a.key < b.key ? 1 : -1));
  }

  async function prune() {
    const old = (await copies()).slice(keep);
    for (const item of old) await s3.remove(item.key);
    return old.length;
  }

  async function runNow() {
    if (status.running) return false;
    status.running = true;
    const tmp = path.join(store.tmpDir, `autobackup-${crypto.randomUUID()}.zip`);
    const started = now();
    try {
      await writeBackup(store, fs.createWriteStream(tmp), { withHistory });
      const key = keyFor(started);
      const { size } = await s3.putFile(key, tmp, 'application/zip');
      const removed = await prune();
      status.last = { key, size, at: started.toISOString() };
      status.lastError = null;
      log.log(`Copia automática subida al Bucket: ${key} (${Math.round(size / 1024 / 1024)} MB, ${removed} antiguas borradas).`);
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
    isValidKey: (key) => KEY_RE.test(String(key || '')),

    // Programa la copia diaria. Si la última del Bucket tiene más de un día
    // (o no hay ninguna), hace una a los pocos minutos de arrancar: así un
    // despliegue justo a la hora de la copia no hace que se salte un día.
    async start({ catchUpDelayMs = 2 * 60 * 1000 } = {}) {
      schedule();
      try {
        const [latest] = await copies();
        if (latest) status.last = { key: latest.key, size: latest.size, at: latest.lastModified };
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

module.exports = { createAutoBackup, msUntilHour, keyFor };
