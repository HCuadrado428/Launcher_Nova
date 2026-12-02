const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { installJavaRuntimeTask } = require('@xmcl/installer');
const { t } = require('../i18n');

// Java para el juego. Si el jugador no ha elegido uno en Ajustes, el launcher
// usa su propia copia del Java oficial de Mojang (la misma que baja el
// launcher de Minecraft) y la descarga la primera vez: así nadie tiene que
// instalar Java a mano ni acertar con la versión.

// Qué runtime de Mojang corresponde a cada versión de Minecraft, a ojo por
// el número. Solo se usa si no se puede leer lo que pide la propia versión
// (requiredRuntime, más abajo). Desde 2026 Mojang numera por año («26.1»).
function runtimeFor(mcVersion) {
  const [first = 1, minor = 0, patch = 0] = String(mcVersion).split('.').map((n) => Number.parseInt(n, 10) || 0);
  if (first >= 26) return { target: 'java-runtime-epsilon', major: 25 };
  if (minor <= 16) return { target: 'jre-legacy', major: 8 };
  if (minor === 17) return { target: 'java-runtime-alpha', major: 16 };
  if (minor < 20 || (minor === 20 && patch <= 4)) return { target: 'java-runtime-gamma', major: 17 };
  return { target: 'java-runtime-delta', major: 21 };
}

const VERSION_MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const MC_VERSION_RE = /^[\w.+-]{1,64}$/;

// { target, major } a partir del apartado «javaVersion» del JSON de una versión.
function runtimeFromVersionJson(json) {
  const java = json && json.javaVersion;
  if (!java || typeof java.component !== 'string' || !/^[\w-]{1,40}$/.test(java.component)) return null;
  if (!Number.isInteger(java.majorVersion) || java.majorVersion < 8) return null;
  return { target: java.component, major: java.majorVersion };
}

// El Java que pide la versión de Minecraft: de su JSON ya descargado en
// gameRoot, o del de Mojang. Si no hay manera (sin conexión), a ojo.
async function requiredRuntime({ mcVersion, gameRoot, manifestUrl = VERSION_MANIFEST_URL }) {
  if (!MC_VERSION_RE.test(String(mcVersion))) return runtimeFor(mcVersion);
  try {
    const local = JSON.parse(fs.readFileSync(path.join(gameRoot, 'versions', mcVersion, `${mcVersion}.json`), 'utf8'));
    const found = runtimeFromVersionJson(local);
    if (found) return found;
  } catch {
    // Aún no está instalada: se pregunta a Mojang.
  }
  try {
    const list = await fetchJson(manifestUrl);
    const entry = (list.versions || []).find((v) => v.id === mcVersion);
    const found = entry && runtimeFromVersionJson(await fetchJson(entry.url));
    if (found) return found;
  } catch {
    // Sin conexión con Mojang: se sigue con la estimación.
  }
  return runtimeFor(mcVersion);
}

const RUNTIME_INDEX_URL =
  'https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json';

function runtimePlatform() {
  const { platform, arch } = process;
  if (platform === 'win32') return arch === 'arm64' ? 'windows-arm64' : arch === 'ia32' ? 'windows-x86' : 'windows-x64';
  if (platform === 'darwin') return arch === 'arm64' ? 'mac-os-arm64' : 'mac-os';
  return arch === 'ia32' ? 'linux-i386' : 'linux';
}

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`estado ${res.status}`);
  return res.json();
}

// Lista de archivos del Java de Mojang para este sistema. Se pide a mano en
// vez de con fetchJavaRuntimeManifest() de @xmcl/installer, que en la versión
// que usamos falla siempre ("invalid throwOnError") por un cambio de undici.
async function fetchRuntimeManifest(target, indexUrl) {
  const index = await fetchJson(indexUrl);
  const entries = (index[runtimePlatform()] || {})[target];
  if (!entries || entries.length === 0) throw new Error(t('err.javaUnavailable'));
  const manifest = await fetchJson(entries[0].manifest.url);
  return { files: manifest.files, target, version: entries[0].version };
}

function javaExecutable(dir) {
  if (process.platform === 'win32') return path.join(dir, 'bin', 'javaw.exe');
  if (process.platform === 'darwin') return path.join(dir, 'jre.bundle', 'Contents', 'Home', 'bin', 'java');
  return path.join(dir, 'bin', 'java');
}

// "Major" del Java de una ruta (8, 17, 21...) o null si no responde.
function javaMajor(javaPath) {
  // javaw.exe no escribe en consola; para preguntar la versión se usa java.exe.
  const exe = javaPath.replace(/javaw\.exe$/i, 'java.exe');
  return new Promise((resolve) => {
    execFile(exe, ['-version'], { timeout: 15_000 }, (err, stdout, stderr) => {
      const match = `${stdout || ''}${stderr || ''}`.match(/version "(\d+)(?:\.(\d+))?/);
      if (!match) return resolve(null);
      const first = Number(match[1]);
      resolve(first === 1 && match[2] ? Number(match[2]) : first);
    });
  });
}

// gameRoot: carpeta game/ del launcher. Si se da, se mira qué Java pide de
// verdad la versión (versionManifestUrl); si no, se estima por el número.
async function ensureJava({
  runtimeDir,
  mcVersion,
  customPath,
  gameRoot = null,
  onProgress = () => {},
  runtimeIndexUrl = RUNTIME_INDEX_URL,
  versionManifestUrl = VERSION_MANIFEST_URL,
}) {
  const wanted = gameRoot ? await requiredRuntime({ mcVersion, gameRoot, manifestUrl: versionManifestUrl }) : runtimeFor(mcVersion);

  if (customPath) {
    if (!fs.existsSync(customPath)) throw new Error(t('err.javaPathGone'));
    const major = await javaMajor(customPath);
    return { javaPath: customPath, warning: major && major !== wanted.major ? { found: major, wanted: wanted.major } : null };
  }

  const dir = path.join(runtimeDir, wanted.target);
  const exe = javaExecutable(dir);
  const marker = path.join(dir, '.nova-ok');
  if (fs.existsSync(marker) && fs.existsSync(exe)) return { javaPath: exe, warning: null };

  onProgress({ label: t('prog.java', { major: wanted.major }), percent: 0 });
  let manifest;
  try {
    manifest = await fetchRuntimeManifest(wanted.target, runtimeIndexUrl);
  } catch (err) {
    throw new Error(t('err.javaDownload', { major: wanted.major }), {
      cause: err,
    });
  }
  const task = installJavaRuntimeTask({ destination: dir, manifest });
  try {
    await task.startAndWait({
      onUpdate: () => {
        if (task.total) {
          onProgress({
            label: t('prog.java', { major: wanted.major }),
            percent: Math.min(100, Math.round((task.progress / task.total) * 100)),
          });
        }
      },
    });
  } catch (err) {
    throw new Error(t('err.javaCut', { major: wanted.major }), { cause: err });
  }
  // El instalador no marca los ejecutables (en Windows no hace falta).
  if (process.platform !== 'win32') {
    for (const [file, entry] of Object.entries(manifest.files)) {
      if (entry.type === 'file' && entry.executable) fs.chmodSync(path.join(dir, file), 0o755);
    }
  }
  if (!fs.existsSync(exe)) throw new Error(t('err.javaNoExe'));
  fs.writeFileSync(marker, manifest.version.name);
  return { javaPath: exe, warning: null };
}

module.exports = { ensureJava, runtimeFor, requiredRuntime, runtimeFromVersionJson, javaMajor };
