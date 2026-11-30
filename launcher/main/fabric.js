const fs = require('node:fs');
const path = require('node:path');
const { t } = require('../i18n');

// Instalación de Minecraft + Fabric en la carpeta compartida game/, igual que
// Forge (main/forge.js). Fabric es más sencillo: no hay que ejecutar ningún
// instalador. Su servidor de metadatos da el perfil de la versión (qué
// librerías usa y cómo arranca) y con eso se descarga lo demás.

const FABRIC_META = 'https://meta.fabricmc.net';
const MARKER_FILE = '.nova-fabric.json';
const VERSION_RE = /^[\w.+-]{1,64}$/;

function readMarker(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, MARKER_FILE), 'utf8'));
  } catch {
    return {};
  }
}

async function getJson(url) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    throw new Error(t('err.fabricMeta', { detail: err.message || err }), { cause: err });
  }
  if (!res.ok) throw new Error(t('err.fabricMeta', { detail: `HTTP ${res.status}` }));
  return res.json();
}

// Última versión estable del loader para esa versión de Minecraft (se usa
// cuando en el panel se deja vacía). La lista viene de la más nueva a la más vieja.
async function latestLoader(mcVersion, metaUrl = FABRIC_META) {
  const list = await getJson(`${metaUrl}/v2/versions/loader/${encodeURIComponent(mcVersion)}`);
  const pick = (Array.isArray(list) ? list : []).find((entry) => entry && entry.loader && entry.loader.stable);
  const version = pick && pick.loader.version;
  if (!version || !VERSION_RE.test(version)) throw new Error(t('err.noFabric', { mc: mcVersion }));
  return version;
}

// Guarda el perfil de Fabric como una versión más de la carpeta game/
// (versions/<id>/<id>.json), que hereda de la de Minecraft. Devuelve el id.
async function writeProfile({ root, mcVersion, loaderVersion, metaUrl = FABRIC_META }) {
  const url = `${metaUrl}/v2/versions/loader/${encodeURIComponent(mcVersion)}/${encodeURIComponent(loaderVersion)}/profile/json`;
  const profile = await getJson(url);
  // Que sea de verdad un perfil para esta versión antes de guardarlo.
  if (
    !profile ||
    profile.inheritsFrom !== mcVersion ||
    typeof profile.mainClass !== 'string' ||
    !Array.isArray(profile.libraries)
  ) {
    throw new Error('el perfil de Fabric no es válido');
  }
  const id = `${mcVersion}-fabric-${loaderVersion}`;
  const file = path.join(root, 'versions', id, `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...profile, id }, null, 2));
  return id;
}

// Devuelve el id de versión instalado (p.ej. "1.20.1-fabric-0.19.5"), que es
// lo que se le pasa a @xmcl/core para lanzar el juego. installVanilla e
// installLibraries son los de main/forge.js (se pueden cambiar en los tests).
async function ensureFabric({ root, mcVersion, loaderVersion, onProgress, metaUrl, installVanilla, installLibraries }) {
  const marker = readMarker(root);
  let wanted = loaderVersion;
  if (!wanted) {
    try {
      wanted = await latestLoader(mcVersion, metaUrl);
    } catch (err) {
      // Sin conexión con Fabric: se sigue con la última que ya se instaló.
      const known = marker[`latest:${mcVersion}`];
      if (!known) throw err;
      wanted = known;
    }
  }
  if (!VERSION_RE.test(wanted)) throw new Error(t('err.noFabric', { mc: mcVersion }));

  const key = `${mcVersion}-fabric-${wanted}`;
  const cached = marker[key];
  if (cached && fs.existsSync(path.join(root, 'versions', cached, `${cached}.json`))) {
    if (!loaderVersion) saveMarker(root, { ...marker, [`latest:${mcVersion}`]: wanted });
    return cached;
  }

  fs.mkdirSync(root, { recursive: true });
  await installVanilla(root, mcVersion, onProgress);
  onProgress({ label: t('prog.fabric'), percent: null });
  let versionId;
  try {
    versionId = await writeProfile({ root, mcVersion, loaderVersion: wanted, metaUrl });
  } catch (err) {
    throw new Error(t('err.fabricInstall', { fabric: wanted, mc: mcVersion, detail: err.message || err }), { cause: err });
  }
  await installLibraries(root, versionId, onProgress);
  saveMarker(root, { ...readMarker(root), [key]: versionId, ...(loaderVersion ? {} : { [`latest:${mcVersion}`]: wanted }) });
  return versionId;
}

function saveMarker(root, marker) {
  fs.writeFileSync(path.join(root, MARKER_FILE), JSON.stringify(marker, null, 2));
}

module.exports = { ensureFabric, latestLoader, writeProfile, FABRIC_META };
