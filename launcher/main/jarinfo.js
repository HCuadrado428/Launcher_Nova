const yauzl = require('yauzl');

// Este archivo está repetido tal cual en server/src/jarinfo.js y en
// launcher/main/jarinfo.js (son dos paquetes distintos); un test comprueba
// que no se separen. Si lo cambias, cópialo al otro sitio.
//
// Lee el identificador del mod (modId) de un .jar y para qué loaders es.
// Sirve para reconocer que dos archivos con nombres distintos (p.ej. dos
// versiones) son el mismo mod, y para avisar de un mod del loader que no es.
// Nunca lanza: un .jar ilegible da { modId: null, loaders: [] }.

const MAX_META_BYTES = 256 * 1024;

// Archivo de metadatos que lleva cada loader dentro del .jar.
const META_FILES = {
  'META-INF/mods.toml': 'forge',
  'META-INF/neoforge.mods.toml': 'neoforge',
  'fabric.mod.json': 'fabric',
  'quilt.mod.json': 'quilt',
};

const validId = (id) => (typeof id === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(id) ? id.toLowerCase() : null);

function parseJson(text) {
  try {
    return JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    return null;
  }
}

// fabric.mod.json lleva el identificador en «id».
function parseFabricId(text) {
  const data = parseJson(text);
  return data ? validId(data.id) : null;
}

// quilt.mod.json lo lleva en «quilt_loader.id».
function parseQuiltId(text) {
  const data = parseJson(text);
  return data && data.quilt_loader ? validId(data.quilt_loader.id) : null;
}

// mods.toml (Forge) y neoforge.mods.toml: el primer modId de [[mods]].
function parseModId(toml) {
  const section = toml.indexOf('[[mods]]');
  if (section === -1) return null;
  const match = /^\s*modId\s*=\s*["']([^"'\r\n]{1,64})["']/m.exec(toml.slice(section));
  return match ? match[1].toLowerCase() : null;
}

const PARSERS = { forge: parseModId, neoforge: parseModId, fabric: parseFabricId, quilt: parseQuiltId };

// Recorre el .jar (solo los nombres, y el contenido de esos archivos) y
// devuelve { modId, loaders }: loaders dice para qué loaders es el mod
// ('forge', 'neoforge', 'fabric', 'quilt', varios o ninguno si es una
// librería suelta).
function readModInfo(jarPath) {
  return new Promise((resolve) => {
    const info = { modId: null, loaders: [] };
    yauzl.open(jarPath, { lazyEntries: true, autoClose: true }, (openErr, zip) => {
      if (openErr) return resolve(info);
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        zip.close();
        resolve(info);
      };
      zip.on('error', finish);
      zip.on('end', finish);
      zip.on('entry', (entry) => {
        const kind = META_FILES[entry.fileName];
        if (!kind) return zip.readEntry();
        info.loaders.push(kind);
        if (entry.uncompressedSize > MAX_META_BYTES) return zip.readEntry();
        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr) return finish();
          const chunks = [];
          stream.on('data', (chunk) => chunks.push(chunk));
          stream.on('error', finish);
          stream.on('end', () => {
            info.modId = info.modId || PARSERS[kind](Buffer.concat(chunks).toString('utf8'));
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

const readModId = async (jarPath) => (await readModInfo(jarPath)).modId;

module.exports = { readModId, readModInfo, parseModId, parseFabricId, parseQuiltId, META_FILES };
