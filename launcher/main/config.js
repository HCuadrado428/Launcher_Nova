const { app, safeStorage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');

// config.json guarda la sesión con el backend y los tokens de Microsoft de la
// cuenta, así que se cifra con el almacén de credenciales del sistema (DPAPI
// en Windows). Si no está disponible se guarda en texto plano en vez de
// romper la app. Se mantiene en memoria y solo se toca el disco al guardar.
let cache = null;

function readFile() {
  const raw = fs.readFileSync(CONFIG_PATH);
  if (safeStorage.isEncryptionAvailable()) {
    try {
      return JSON.parse(safeStorage.decryptString(raw));
    } catch {
      // Sin cifrar (o corrupto): probamos como texto plano.
    }
  }
  return JSON.parse(raw.toString('utf8'));
}

function loadConfig() {
  if (cache === null) {
    try {
      cache = readFile();
    } catch (err) {
      cache = {};
      // Si existe pero no se puede leer, se aparta en vez de pisarlo al
      // guardar: así se puede recuperar a mano (sesión, tiempo jugado...).
      if (err.code !== 'ENOENT') {
        try {
          fs.renameSync(CONFIG_PATH, `${CONFIG_PATH}.danado-${Date.now()}`);
        } catch {
          // No se pudo apartar: se sigue con la configuración vacía.
        }
        console.error('[ERROR] config.json no se pudo leer; se ha guardado aparte:', err);
      }
    }
  }
  return { ...cache };
}

function saveConfig(partial) {
  const merged = { ...loadConfig(), ...partial };
  cache = merged;
  try {
    const json = JSON.stringify(merged, null, 2);
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    // Primero a un temporal y luego se renombra: si el equipo se apaga a
    // mitad, queda el archivo anterior entero en vez de uno roto.
    const tmp = `${CONFIG_PATH}.tmp`;
    fs.writeFileSync(tmp, safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(json) : json);
    fs.renameSync(tmp, CONFIG_PATH);
  } catch (err) {
    console.error('[ERROR] No se pudo guardar la configuración:', err);
  }
  return { ...merged };
}

module.exports = { loadConfig, saveConfig };
