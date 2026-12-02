const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { createS3, bucketConfigFromEnv, authorization, presignQuery } = require('../src/s3');

// Ejemplos oficiales de la documentación de AWS (Signature V4 para S3).
const AWS = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
};

test('la firma coincide con el ejemplo GET de AWS', () => {
  const payloadHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  const header = authorization({
    method: 'GET',
    path: '/test.txt',
    headers: {
      host: 'examplebucket.s3.amazonaws.com',
      range: 'bytes=0-9',
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': '20130524T000000Z',
    },
    payloadHash,
    ...AWS,
  });
  assert.equal(
    header,
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,' +
      'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,' +
      'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
  );
});

test('la URL prefirmada coincide con el ejemplo de AWS', () => {
  const qs = presignQuery({
    path: '/test.txt',
    host: 'examplebucket.s3.amazonaws.com',
    date: new Date('2013-05-24T00:00:00Z'),
    expires: 86400,
    ...AWS,
  });
  assert.match(qs, /[?&]?X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404(&|$)/);
});

test('lee la configuración del Bucket de Railway', () => {
  assert.equal(bucketConfigFromEnv({}), null);
  assert.equal(bucketConfigFromEnv({ BUCKET: 'b', ENDPOINT: 'https://t3.storageapi.dev' }), null);
  const config = bucketConfigFromEnv({
    BUCKET: 'nova-abc',
    ENDPOINT: 'https://t3.storageapi.dev',
    ACCESS_KEY_ID: 'id',
    SECRET_ACCESS_KEY: 'secret',
  });
  assert.deepEqual(config, {
    bucket: 'nova-abc',
    endpoint: 'https://t3.storageapi.dev',
    accessKeyId: 'id',
    secretAccessKey: 'secret',
    region: 'auto',
    pathStyle: false,
  });
  assert.equal(
    bucketConfigFromEnv({ AWS_S3_BUCKET_NAME: 'x', AWS_ENDPOINT_URL: 'http://e', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 's', BUCKET_PATH_STYLE: 'true' }).pathStyle,
    true,
  );
});

// Un S3 falso en local: guarda los objetos en memoria y comprueba la firma.
function fakeS3() {
  const objects = new Map();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const [, bucket, ...rest] = url.pathname.split('/');
      const key = decodeURIComponent(rest.join('/'));
      const headers = {};
      for (const name of ['host', 'x-amz-content-sha256', 'x-amz-date', 'content-type']) {
        if (req.headers[name]) headers[name] = req.headers[name];
      }
      const query = Object.fromEntries(url.searchParams);
      const expected = authorization({
        method: req.method,
        path: url.pathname,
        query,
        headers,
        payloadHash: req.headers['x-amz-content-sha256'],
        accessKeyId: 'id',
        secretAccessKey: 'secret',
        region: 'auto',
      });
      if (bucket !== 'nova' || req.headers.authorization !== expected) {
        res.statusCode = 403;
        return res.end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
      }
      if (req.method === 'PUT') {
        const body = Buffer.concat(chunks);
        if (crypto.createHash('sha256').update(body).digest('hex') !== req.headers['x-amz-content-sha256']) {
          res.statusCode = 400;
          return res.end('<Error><Code>BadDigest</Code></Error>');
        }
        objects.set(key, body);
        return res.end();
      }
      if (req.method === 'GET' && key) {
        if (!objects.has(key)) {
          res.statusCode = 404;
          return res.end('<Error><Code>NoSuchKey</Code></Error>');
        }
        return res.end(objects.get(key));
      }
      if (req.method === 'DELETE') {
        objects.delete(key);
        res.statusCode = 204;
        return res.end();
      }
      const prefix = query.prefix || '';
      const items = [...objects]
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size><LastModified>2026-12-02T03:00:00.000Z</LastModified></Contents>`);
      res.end(`<ListBucketResult><IsTruncated>false</IsTruncated>${items.join('')}</ListBucketResult>`);
    });
  });
  return { server, objects };
}

test('sube, lista y borra contra un S3 en local', async () => {
  const { server, objects } = fakeS3();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-s3-'));
  try {
    const s3 = createS3({
      bucket: 'nova',
      endpoint: `http://127.0.0.1:${server.address().port}`,
      accessKeyId: 'id',
      secretAccessKey: 'secret',
      pathStyle: true,
    });
    const file = path.join(dir, 'a.zip');
    fs.writeFileSync(file, crypto.randomBytes(200 * 1024));
    assert.deepEqual(await s3.putFile('copias/a b.zip', file, 'application/zip'), { key: 'copias/a b.zip', size: 200 * 1024 });
    assert.deepEqual(objects.get('copias/a b.zip'), fs.readFileSync(file));

    const copy = path.join(dir, 'b.zip');
    await s3.download('copias/a b.zip', copy);
    assert.deepEqual(fs.readFileSync(copy), fs.readFileSync(file));
    await assert.rejects(s3.download('copias/no.zip', path.join(dir, 'c.zip')), /404 \(NoSuchKey\)/);
    fs.writeFileSync(file, '{"ok":true}');
    await s3.putFile('copias/d.json', file);
    assert.equal(await s3.getText('copias/d.json'), '{"ok":true}');
    await s3.remove('copias/d.json');

    const list = await s3.list('copias/');
    assert.deepEqual(list, [{ key: 'copias/a b.zip', size: 200 * 1024, lastModified: '2026-12-02T03:00:00.000Z' }]);

    await s3.remove('copias/a b.zip');
    assert.equal(objects.size, 0);

    const bad = createS3({ bucket: 'nova', endpoint: `http://127.0.0.1:${server.address().port}`, accessKeyId: 'id', secretAccessKey: 'mal', pathStyle: true });
    await assert.rejects(bad.list('copias/'), /403 \(SignatureDoesNotMatch\)/);

    const url = new URL(s3.presignGet('copias/x.zip', { expires: 300, filename: 'x.zip' }));
    assert.equal(url.pathname, '/nova/copias/x.zip');
    assert.equal(url.searchParams.get('X-Amz-Expires'), '300');
    assert.equal(url.searchParams.get('response-content-disposition'), 'attachment; filename="x.zip"');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('por defecto usa direcciones con el bucket delante', () => {
  const s3 = createS3({ bucket: 'nova-abc', endpoint: 'https://t3.storageapi.dev', accessKeyId: 'id', secretAccessKey: 's' });
  const url = new URL(s3.presignGet('copias/x.zip'));
  assert.equal(url.host, 'nova-abc.t3.storageapi.dev');
  assert.equal(url.pathname, '/copias/x.zip');
});
