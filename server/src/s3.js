const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');

// Cliente mínimo de S3 (firma AWS Signature V4) para el Bucket de Railway:
// subir un archivo, listar, borrar y dar un enlace de descarga temporal.
// Es tan poco lo que hace falta que no merece la pena el SDK de AWS entero.

const EMPTY_SHA256 = crypto.createHash('sha256').update('').digest('hex');

// Codificación de S3: como encodeURIComponent, pero también !'()*.
function encode(text) {
  return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeKey(key) {
  return key.split('/').map(encode).join('/');
}

function hmac(key, text) {
  return crypto.createHmac('sha256', key).update(text).digest();
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function amzDate(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function canonicalQuery(query) {
  return Object.keys(query)
    .sort()
    .map((name) => `${encode(name)}=${encode(String(query[name]))}`)
    .join('&');
}

function signingKey(secret, day, region) {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), 's3'), 'aws4_request');
}

// Firma una petición. headers: nombres en minúsculas, ya con host,
// x-amz-date y x-amz-content-sha256. Devuelve la cabecera Authorization.
function authorization({ method, path, query = {}, headers, payloadHash, accessKeyId, secretAccessKey, region }) {
  const names = Object.keys(headers).sort();
  const canonical = [
    method,
    path,
    canonicalQuery(query),
    names.map((name) => `${name}:${String(headers[name]).trim()}\n`).join(''),
    names.join(';'),
    payloadHash,
  ].join('\n');
  const stamp = headers['x-amz-date'];
  const scope = `${stamp.slice(0, 8)}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256Hex(canonical)].join('\n');
  const signature = hmac(signingKey(secretAccessKey, stamp.slice(0, 8), region), toSign).toString('hex');
  return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope},SignedHeaders=${names.join(';')},Signature=${signature}`;
}

// Parámetros de una URL prefirmada (GET sin cabeceras propias).
function presignQuery({ path, host, query = {}, date, expires, accessKeyId, secretAccessKey, region }) {
  const stamp = amzDate(date);
  const scope = `${stamp.slice(0, 8)}/${region}/s3/aws4_request`;
  const params = {
    ...query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKeyId}/${scope}`,
    'X-Amz-Date': stamp,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
  };
  const canonical = ['GET', path, canonicalQuery(params), `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256Hex(canonical)].join('\n');
  params['X-Amz-Signature'] = hmac(signingKey(secretAccessKey, stamp.slice(0, 8), region), toSign).toString('hex');
  return canonicalQuery(params);
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

function xmlValues(xml, tag) {
  return [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g'))].map((m) =>
    m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'"),
  );
}

class S3Error extends Error {}

// Lee la configuración del Bucket de las variables de entorno. Railway da
// BUCKET, ENDPOINT, ACCESS_KEY_ID, SECRET_ACCESS_KEY y REGION; también valen
// los nombres AWS_* habituales. Si falta algo, devuelve null (sin Bucket).
function bucketConfigFromEnv(env) {
  const pick = (...names) => names.map((name) => (env[name] || '').trim()).find(Boolean) || '';
  const config = {
    bucket: pick('BUCKET', 'S3_BUCKET', 'AWS_S3_BUCKET_NAME'),
    endpoint: pick('ENDPOINT', 'S3_ENDPOINT', 'AWS_ENDPOINT_URL_S3', 'AWS_ENDPOINT_URL'),
    accessKeyId: pick('ACCESS_KEY_ID', 'AWS_ACCESS_KEY_ID'),
    secretAccessKey: pick('SECRET_ACCESS_KEY', 'AWS_SECRET_ACCESS_KEY'),
    region: pick('REGION', 'AWS_REGION', 'AWS_DEFAULT_REGION') || 'auto',
    pathStyle: /^(1|true|path)$/i.test(pick('BUCKET_PATH_STYLE', 'S3_FORCE_PATH_STYLE')),
  };
  if (!config.bucket || !config.endpoint || !config.accessKeyId || !config.secretAccessKey) return null;
  return config;
}

function createS3({ bucket, endpoint, accessKeyId, secretAccessKey, region = 'auto', pathStyle = false }) {
  const base = new URL(endpoint);
  // Railway usa direcciones con el bucket delante (bucket.t3.storageapi.dev);
  // los buckets antiguos pueden necesitar el bucket en la ruta.
  const host = pathStyle ? base.host : `${bucket}.${base.host}`;
  const prefix = pathStyle ? `/${encode(bucket)}` : '';
  const agent = base.protocol === 'http:' ? http : https;
  const auth = { accessKeyId, secretAccessKey, region };

  // sink: si se da, la respuesta (cuando va bien) se escribe ahí en vez de leerse como texto.
  function request(method, key, { query = {}, body = null, size = 0, payloadHash = EMPTY_SHA256, contentType, sink } = {}) {
    const path = `${prefix}/${key ? encodeKey(key) : ''}`;
    const headers = {
      host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate(new Date()),
    };
    if (contentType) headers['content-type'] = contentType;
    headers.authorization = authorization({ method, path, query, headers, payloadHash, ...auth });
    if (body) headers['content-length'] = String(size);
    const qs = canonicalQuery(query);
    return new Promise((resolve, reject) => {
      const req = agent.request(
        { protocol: base.protocol, hostname: pathStyle ? base.hostname : `${bucket}.${base.hostname}`, port: base.port || undefined, method, path: qs ? `${path}?${qs}` : path, headers },
        (res) => {
          if (sink && res.statusCode < 300) {
            pipeline(res, sink).then(() => resolve(''), reject);
            return;
          }
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (res.statusCode >= 300) {
              const code = xmlValues(text, 'Code')[0] || `HTTP ${res.statusCode}`;
              reject(new S3Error(`El Bucket respondió ${res.statusCode} (${code}).`));
            } else resolve(text);
          });
          res.on('error', reject);
        },
      );
      req.setTimeout(10 * 60 * 1000, () => req.destroy(new S3Error('El Bucket no responde.')));
      req.on('error', reject);
      if (body) pipeline(body, req).catch(reject);
      else req.end();
    });
  }

  return {
    async putFile(key, file, contentType = 'application/octet-stream') {
      const size = fs.statSync(file).size;
      const payloadHash = await sha256File(file);
      await request('PUT', key, { body: fs.createReadStream(file), size, payloadHash, contentType });
      return { key, size };
    },

    // Lista los objetos que empiezan por "keyPrefix" (todas las páginas).
    async list(keyPrefix) {
      const items = [];
      let token = null;
      do {
        const query = { 'list-type': '2', prefix: keyPrefix };
        if (token) query['continuation-token'] = token;
        const xml = await request('GET', '', { query });
        for (const block of xml.match(/<Contents>[\s\S]*?<\/Contents>/g) || []) {
          items.push({
            key: xmlValues(block, 'Key')[0],
            size: Number(xmlValues(block, 'Size')[0]) || 0,
            lastModified: xmlValues(block, 'LastModified')[0] || null,
          });
        }
        token = xmlValues(xml, 'IsTruncated')[0] === 'true' ? xmlValues(xml, 'NextContinuationToken')[0] : null;
      } while (token);
      return items;
    },

    async getText(key) {
      return request('GET', key);
    },

    // Descarga un objeto a un archivo local.
    async download(key, file) {
      await request('GET', key, { sink: fs.createWriteStream(file) });
    },

    async remove(key) {
      await request('DELETE', key);
    },

    // Enlace de descarga que caduca a los "expires" segundos.
    presignGet(key, { expires = 300, filename } = {}) {
      const path = `${prefix}/${encodeKey(key)}`;
      const query = filename ? { 'response-content-disposition': `attachment; filename="${filename}"` } : {};
      const qs = presignQuery({ path, host, query, date: new Date(), expires, ...auth });
      return `${base.protocol}//${host}${path}?${qs}`;
    },
  };
}

module.exports = { createS3, bucketConfigFromEnv, authorization, presignQuery, S3Error };
