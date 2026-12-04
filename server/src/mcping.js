const net = require('node:net');

// Pregunta a un servidor de Minecraft cuánta gente hay conectada, con el
// mismo «Server List Ping» que usa el juego para la lista de servidores.
// Devuelve { online, max }. Falla si el servidor no responde a tiempo.

const TIMEOUT_MS = 8000;
const MAX_RESPONSE = 256 * 1024;
const PROTOCOL = 763; // 1.20.1; para preguntar el estado da igual cuál.

function varInt(value) {
  const bytes = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (v !== 0);
  return Buffer.from(bytes);
}

// Lee un VarInt de buf desde offset. Devuelve [valor, bytes leídos] o null si
// todavía no ha llegado entero.
function readVarInt(buf, offset = 0) {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    if (offset + i >= buf.length) return null;
    const byte = buf[offset + i];
    value |= (byte & 0x7f) << (7 * i);
    if ((byte & 0x80) === 0) return [value >>> 0, i + 1];
  }
  throw new Error('VarInt demasiado largo');
}

const packet = (...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([varInt(body.length), body]);
};

// «host:puerto» (el puerto por defecto es 25565).
function parseAddress(address) {
  const match = /^([^:\s]+)(?::(\d{1,5}))?$/.exec(String(address || '').trim());
  if (!match) throw new Error('Dirección del servidor no válida');
  return { host: match[1], port: match[2] ? Number(match[2]) : 25565 };
}

function pingMinecraft(address, { timeoutMs = TIMEOUT_MS } = {}) {
  const { host, port } = parseAddress(address);
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let data = Buffer.alloc(0);
    const finish = (err, result) => {
      socket.destroy();
      if (err) reject(err);
      else resolve(result);
    };
    socket.setTimeout(timeoutMs, () => finish(new Error('El servidor no responde')));
    socket.on('error', (err) => finish(err));
    socket.on('connect', () => {
      const hostBuf = Buffer.from(host, 'utf8');
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port);
      // Handshake (estado siguiente: 1 = estado) y petición de estado.
      socket.write(packet(varInt(0x00), varInt(PROTOCOL), varInt(hostBuf.length), hostBuf, portBuf, varInt(1)));
      socket.write(packet(varInt(0x00)));
    });
    socket.on('data', (chunk) => {
      data = Buffer.concat([data, chunk]);
      if (data.length > MAX_RESPONSE) return finish(new Error('Respuesta demasiado grande'));
      try {
        const length = readVarInt(data);
        if (!length || data.length < length[1] + length[0]) return;
        let offset = length[1];
        const id = readVarInt(data, offset);
        offset += id[1];
        if (id[0] !== 0x00) return finish(new Error('Respuesta inesperada'));
        const strLen = readVarInt(data, offset);
        offset += strLen[1];
        const status = JSON.parse(data.subarray(offset, offset + strLen[0]).toString('utf8'));
        const players = status && status.players;
        if (!players || !Number.isFinite(players.online)) return finish(new Error('Respuesta sin jugadores'));
        finish(null, { online: Math.max(0, Math.floor(players.online)), max: Number.isFinite(players.max) ? players.max : null });
      } catch (err) {
        finish(err);
      }
    });
    socket.on('close', () => finish(new Error('El servidor ha cerrado la conexión')));
  });
}

module.exports = { pingMinecraft, parseAddress, varInt, readVarInt };
