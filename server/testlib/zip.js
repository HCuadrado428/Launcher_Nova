const zlib = require('node:zlib');

// Crea un .zip mínimo (sin comprimir) en memoria, para fabricar .jar de
// prueba con su META-INF/mods.toml.
function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name);
    const data = Buffer.from(content);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

// Un .jar de mod de Forge con ese modId. "extra" cambia el contenido (y el SHA-1).
function forgeJar(modId, extra = '') {
  return makeZip({
    'META-INF/mods.toml': `modLoader="javafml"\nloaderVersion="[47,)"\n\n[[mods]]\nmodId="${modId}"\nversion="1"\n`,
    'contenido.txt': `${modId} ${extra}`,
  });
}

// Un .jar mínimo de Fabric con su id en fabric.mod.json.
function fabricJar(modId, extra = '') {
  return makeZip({
    'fabric.mod.json': JSON.stringify({ schemaVersion: 1, id: modId, version: '1.0.0' }),
    'mod.txt': `contenido ${modId} ${extra}`,
  });
}

module.exports = { makeZip, forgeJar, fabricJar };
