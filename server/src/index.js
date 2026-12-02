const path = require('node:path');
const { createApp } = require('./app');
const {
  createGoogleVerifier,
  createCurseforgeClient,
  fetchMinecraftProfile,
  lookupMojangProfile,
} = require('./external');
const { createS3, bucketConfigFromEnv } = require('./s3');

// Arranque del backend. Toda la configuración viene de variables de entorno
// (ver README.md): en Railway se ponen en la pestaña "Variables".

const port = Number(process.env.PORT) || 3000;
const dataDir = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, '..', 'data');
const googleClientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
const ownerEmail = process.env.OWNER_EMAIL || 'noovaasmp@gmail.com';
const jwtSecret = process.env.JWT_SECRET || '';
// Opcional: clave de la API de CurseForge, para que el launcher pueda buscar mods allí.
const curseforgeKey = (process.env.CURSEFORGE_API_KEY || '').trim();
// Opcional: Bucket de Railway para la copia automática diaria (ver README).
const bucketConfig = bucketConfigFromEnv(process.env);
const backupHour = Number.parseInt(process.env.BACKUP_HOUR_UTC || '3', 10);
const backupKeep = Number.parseInt(process.env.BACKUP_KEEP || '14', 10);

if (jwtSecret.length < 32) {
  console.error('Falta JWT_SECRET (mínimo 32 caracteres). Genera uno con: openssl rand -hex 32');
  process.exit(1);
}
if (!googleClientId) {
  console.warn('[AVISO] Falta GOOGLE_CLIENT_ID: nadie podrá entrar al panel hasta que la configures.');
}
if (process.env.RAILWAY_ENVIRONMENT && !process.env.DATA_DIR && !process.env.RAILWAY_VOLUME_MOUNT_PATH) {
  console.warn('[AVISO] No hay volumen montado: los mods subidos se perderán en cada despliegue.');
}

const app = createApp({
  dataDir,
  jwtSecret,
  ownerEmail,
  googleClientId,
  verifyGoogleCredential: googleClientId
    ? createGoogleVerifier(googleClientId)
    : async () => {
        throw new Error('GOOGLE_CLIENT_ID sin configurar');
      },
  fetchMinecraftProfile,
  lookupMojangProfile,
  curseforge: curseforgeKey ? createCurseforgeClient(curseforgeKey) : null,
  bucket: bucketConfig ? createS3(bucketConfig) : null,
  autoBackup: {
    hourUtc: backupHour >= 0 && backupHour <= 23 ? backupHour : 3,
    keep: backupKeep >= 1 && backupKeep <= 365 ? backupKeep : 14,
  },
});

if (app.autoBackup) {
  app.autoBackup.start();
  console.log(`Copia automática diaria al Bucket a las ${app.autoBackup.hourUtc}:00 UTC (se guardan ${app.autoBackup.keep}).`);
} else {
  console.log('Sin Bucket conectado: no hay copia automática (ver README).');
}

const server = app.listen(port, () => {
  console.log(`Nova Launcher backend en el puerto ${port} · datos en ${dataDir} · dueño: ${ownerEmail}`);
});

// Railway avisa con SIGTERM antes de parar el servidor (al desplegar): se
// escribe lo que quedara pendiente y se cierra sin cortar a nadie a medias.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    app.flushData();
    if (app.autoBackup) app.autoBackup.stop();
    server.close(() => process.exit(0));
    // Las conexiones en directo del panel no se cierran solas.
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
