const yauzl = require('yauzl');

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

// Lee el .jar entero (solo los nombres, y el contenido de esos dos archivos)
// y devuelve { modId, loaders }: loaders dice para qué loaders es el mod
// ('forge', 'fabric', ambos o ninguno si es una librería suelta).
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
        // Forge (META-INF/mods.toml) o Fabric (fabric.mod.json).
        const kind = { 'META-INF/mods.toml': 'forge', 'fabric.mod.json': 'fabric' }[entry.fileName];
        if (!kind) return zip.readEntry();
        info.loaders.push(kind);
        if (entry.uncompressedSize > MAX_TOML_BYTES) return zip.readEntry();
        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr) return finish();
          const chunks = [];
          stream.on('data', (chunk) => chunks.push(chunk));
          stream.on('error', finish);
          stream.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            info.modId = info.modId || (kind === 'forge' ? parseModId(text) : parseFabricId(text));
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

const readModId = async (jarPath) => (await readModInfo(jarPath)).modId;

module.exports = { readModId, readModInfo, parseModId, parseFabricId };
