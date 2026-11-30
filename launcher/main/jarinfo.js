const yauzl = require('yauzl');

// (Misma lógica que server/src/jarinfo.js.)
// Lee el identificador del mod (modId) de un .jar: de Forge (en
// META-INF/mods.toml) o de Fabric (en fabric.mod.json). Sirve para reconocer
// que dos archivos con nombres distintos (p.ej. dos versiones) son el mismo
// mod. Devuelve null si el .jar no es un mod o no se puede leer: nunca lanza.

const MAX_TOML_BYTES = 256 * 1024;

// fabric.mod.json lleva el identificador en «id».
function parseFabricId(text) {
  try {
    const id = JSON.parse(text.replace(/^\uFEFF/, '')).id;
    return typeof id === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(id) ? id.toLowerCase() : null;
  } catch {
    return null;
  }
}

function parseModId(toml) {
  const section = toml.indexOf('[[mods]]');
  if (section === -1) return null;
  const match = /^\s*modId\s*=\s*["']([^"'\r\n]{1,64})["']/m.exec(toml.slice(section));
  return match ? match[1].toLowerCase() : null;
}

function readModId(jarPath) {
  return new Promise((resolve) => {
    yauzl.open(jarPath, { lazyEntries: true, autoClose: true }, (openErr, zip) => {
      if (openErr) return resolve(null);
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        zip.close();
        resolve(value);
      };
      zip.on('error', () => finish(null));
      zip.on('end', () => finish(null));
      zip.on('entry', (entry) => {
        // Forge (META-INF/mods.toml) o Fabric (fabric.mod.json).
        const parse = { 'META-INF/mods.toml': parseModId, 'fabric.mod.json': parseFabricId }[entry.fileName];
        if (!parse) return zip.readEntry();
        if (entry.uncompressedSize > MAX_TOML_BYTES) return finish(null);
        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr) return finish(null);
          const chunks = [];
          stream.on('data', (chunk) => chunks.push(chunk));
          stream.on('error', () => finish(null));
          stream.on('end', () => finish(parse(Buffer.concat(chunks).toString('utf8'))));
        });
      });
      zip.readEntry();
    });
  });
}

module.exports = { readModId, parseModId, parseFabricId };
