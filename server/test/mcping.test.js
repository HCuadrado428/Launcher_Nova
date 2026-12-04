const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { pingMinecraft, parseAddress, varInt, readVarInt } = require('../src/mcping');

// Un servidor de Minecraft de mentira que contesta al «Server List Ping».
function fakeServer(status, { split = false } = {}) {
  const server = net.createServer((socket) => {
    let got = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      got = Buffer.concat([got, chunk]);
      // Handshake + petición de estado: dos paquetes; basta con que lleguen.
      const first = readVarInt(got);
      if (!first || got.length < first[0] + first[1] + 2) return;
      const json = Buffer.from(JSON.stringify(status));
      const body = Buffer.concat([varInt(0), varInt(json.length), json]);
      const out = Buffer.concat([varInt(body.length), body]);
      if (split) {
        socket.write(out.subarray(0, 3));
        setTimeout(() => socket.end(out.subarray(3)), 20);
      } else socket.end(out);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('lee cuánta gente hay conectada', async () => {
  const server = await fakeServer({ version: { name: '1.20.1' }, players: { online: 12, max: 50, sample: [] } }, { split: true });
  try {
    assert.deepEqual(await pingMinecraft(`127.0.0.1:${server.address().port}`), { online: 12, max: 50 });
  } finally {
    server.close();
  }
});

test('falla si el servidor no contesta bien o no está', async () => {
  const server = await fakeServer({ description: 'sin jugadores' });
  try {
    await assert.rejects(pingMinecraft(`127.0.0.1:${server.address().port}`));
  } finally {
    server.close();
  }
  const closed = await fakeServer({});
  const port = closed.address().port;
  closed.close();
  await assert.rejects(pingMinecraft(`127.0.0.1:${port}`, { timeoutMs: 1000 }));
});

test('direcciones y VarInt', () => {
  assert.deepEqual(parseAddress('xray.dathost.net:17487'), { host: 'xray.dathost.net', port: 17487 });
  assert.deepEqual(parseAddress('mc.ejemplo.com'), { host: 'mc.ejemplo.com', port: 25565 });
  assert.throws(() => parseAddress('mal servidor'));
  for (const n of [0, 1, 127, 128, 255, 25565, 2097151]) assert.deepEqual(readVarInt(varInt(n)), [n, varInt(n).length]);
  assert.equal(readVarInt(Buffer.from([0x80])), null);
});
