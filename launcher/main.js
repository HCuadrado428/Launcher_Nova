const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  Menu,
  screen,
  protocol,
  nativeImage,
  clipboard,
  Notification,
  Tray,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { autoUpdater } = require('electron-updater');
const { Auth } = require('msmc');

const { loadConfig, saveConfig } = require('./main/config');
const { GAME_ROOT, RUNTIME_DIR, instanceDir } = require('./main/paths');
const { DEFAULT_BACKEND_URL, SERVER_ADDRESS, WEB_URL } = require('./main/constants');
const api = require('./main/api');
const { syncMods, loadMeta, saveMeta, safeModFilename, modKey, META_FILE } = require('./main/sync');
const { ensureForge, installVanilla, installLibraries } = require('./main/forge');
const { ensureFabric } = require('./main/fabric');
const { ensureJava } = require('./main/java');
const { launchGame } = require('./main/launch');
const { analyzeCrash } = require('./main/crash');
const { memoryPlan, memoryForExtraGame } = require('./main/memory');
const {
  MAX_CHARACTERS,
  describeModels,
  selectModel,
  normalizeCharacters,
  findCharacter,
} = require('./main/characters');
const { prepareSeat } = require('./main/seat');
const { dueAlert } = require('./main/events');
const curseforge = require('./main/curseforge');
const { listScreenshots, shotPath, screenshotsDir, addPlaytime } = require('./main/screenshots');
const modrinth = require('./main/modrinth');
const importer = require('./main/importer');
const { writeLogsZip, collectLogFiles } = require('./main/logs');
const i18n = require('./i18n');

const { t } = i18n;

const ICON_PATH = path.join(__dirname, 'build', 'icon.png');
// El token de Minecraft dura 24 h; pasado este tiempo se renueva antes de jugar.
const MS_TOKEN_MAX_AGE_MS = 12 * 60 * 60 * 1000;

let mainWindow = null;
// Juegos abiertos, por modpack: { child, startedAt, log, memoryGb, stoppedByUser,
// nick, versionId, javaPath }. Quien tiene personajes puede abrir además una
// segunda ventana de su modpack con otro personaje: clave «<modpack>:2».
// Puede haber uno por modpack a la vez (un admin con el normal y el de admins).
const games = new Map();
const seatId = (pack) => `${pack}:2`;
const seatDirName = (pack) => `${pack}-2`;
// ¿Hay algún juego usando la carpeta de ese modpack?
const packInUse = (id) => games.has(id) || games.has(seatId(id));
let busy = false; // hay una preparación/lanzamiento en marcha (de una en una)
// Invitación al Discord que da el backend (se comprueba antes de abrirla).
const DISCORD_URL_RE = /^https:\/\/(discord\.gg|discord\.com\/invite)\/[\w-]{2,40}$/;
let discordUrl = '';
// Líneas de salida que se guardan de cada juego, para incluirlas al guardar registros.
const MAX_GAME_LOG_LINES = 4000;
// Lo último que escribió el juego de cada modpack, aunque ya se haya cerrado.
const lastLogs = new Map();
// Con qué nick y cuánta memoria se abrió por última vez cada juego (para los registros).
const lastRuns = new Map();

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function backendUrl() {
  return api.cleanBaseUrl(loadConfig().backendUrl || DEFAULT_BACKEND_URL);
}

// Colores de la interfaz que puede elegir el jugador (el primero es el de serie).
const THEMES = ['emerald', 'end', 'nether', 'ocean', 'gold'];

// Tamaños de texto de Ajustes: multiplican la ampliación de la interfaz.
const TEXT_SCALES = { 1: 1, 2: 1.15, 3: 1.3 };

function textSize() {
  const size = Number(loadConfig().textSize);
  return TEXT_SCALES[size] ? size : 1;
}

function settings() {
  const cfg = loadConfig();
  return {
    ...memoryPlan(os.totalmem(), cfg),
    javaPath: cfg.javaPath || '',
    joinServer: cfg.joinServer === true,
    language: i18n.getLanguage(),
    textSize: textSize(),
    theme: THEMES.includes(cfg.theme) ? cfg.theme : THEMES[0],
    calm: cfg.calm === true,
    // Avisar del próximo evento con una notificación del sistema.
    eventAlerts: cfg.eventAlerts !== false,
    backendUrl: backendUrl(),
    backendConfigured: !backendUrl().includes('CAMBIA-ESTO'),
  };
}

// Lo que ve la interfaz de la cuenta: nunca los tokens.
function publicAccount(account) {
  if (!account) return null;
  return {
    type: account.type,
    username: account.username,
    uuid: account.uuid || null,
    admin: Boolean(account.player && account.player.admin),
  };
}

// ============================================================================
// SESIÓN
// ============================================================================

async function microsoftTokens(xbox) {
  const minecraft = await xbox.getMinecraft();
  return { mclcAuth: minecraft.mclc(), msRefreshToken: xbox.save(), msTokenAt: Date.now() };
}

// Renueva el token de Minecraft con el refresh token guardado, sin volver a
// abrir la ventana de Microsoft.
async function refreshMicrosoft(account, { force = false } = {}) {
  if (account.type !== 'microsoft') return account;
  if (!force && Date.now() - (account.msTokenAt || 0) < MS_TOKEN_MAX_AGE_MS) return account;
  if (!account.msRefreshToken) throw new Error(t('err.msExpired'));
  let tokens;
  try {
    tokens = await microsoftTokens(await new Auth('select_account').refresh(account.msRefreshToken));
  } catch (err) {
    console.warn('[AVISO] No se pudo renovar la sesión de Microsoft:', err);
    throw new Error(t('err.msExpired'), { cause: err });
  }
  const updated = { ...account, ...tokens, username: tokens.mclcAuth.name };
  saveConfig({ account: updated });
  return updated;
}

// Abre sesión en el backend con la cuenta guardada y la deja en la config.
async function backendLogin(account) {
  let result;
  if (account.type === 'microsoft') {
    result = await api.loginMicrosoft(backendUrl(), account.mclcAuth.access_token);
  } else {
    result = await api.loginOffline(backendUrl(), account.username);
  }
  const updated = { ...account, sessionToken: result.token, player: result.player };
  saveConfig({ account: updated });
  return updated;
}

// Ejecuta una llamada autenticada al backend. Si la sesión ha caducado (401)
// se vuelve a abrir sola una vez, renovando antes el token de Microsoft.
async function withSession(call) {
  let account = loadConfig().account;
  if (!account) throw new Error(t('err.notLogged'));
  if (!account.sessionToken) account = await backendLogin(await refreshMicrosoft(account));
  try {
    return await call(account.sessionToken);
  } catch (err) {
    if (err.status !== 401) throw err;
    try {
      account = await backendLogin(await refreshMicrosoft(account));
    } catch (loginErr) {
      if (loginErr.status === 401) account = await backendLogin(await refreshMicrosoft(account, { force: true }));
      else throw loginErr;
    }
    return call(account.sessionToken);
  }
}

ipcMain.handle('login-microsoft', async () => {
  let tokens;
  try {
    tokens = await microsoftTokens(await new Auth('select_account').launch('electron'));
  } catch (err) {
    // msmc lanza un código tipo "error.gui.closed" si se cierra la ventana.
    // (unas veces como texto y otras como objeto { ts }).
    const code = String((err && (err.ts || err.message)) || err || '');
    if (code.includes('gui.closed')) return { ok: false, cancelled: true };
    console.error('[ERROR] Login con Microsoft:', err);
    const noGame = code.includes('profile') || code.includes('ownership');
    return {
      ok: false,
      message: t(noGame ? 'err.noGame' : 'err.msFailed'),
    };
  }
  let account = {
    type: 'microsoft',
    username: tokens.mclcAuth.name,
    uuid: tokens.mclcAuth.uuid,
    ...tokens,
  };
  saveConfig({ account });
  let warning = null;
  try {
    account = await backendLogin(account);
  } catch (err) {
    warning = err.message;
  }
  return { ok: true, account: publicAccount(account), warning };
});

ipcMain.handle('login-offline', async (event, username) => {
  const name = String(username || '').trim();
  if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) {
    return { ok: false, message: t('err.nick') };
  }
  let account = { type: 'offline', username: name, uuid: null };
  saveConfig({ account });
  let warning = null;
  try {
    account = await backendLogin(account);
  } catch (err) {
    warning = err.message;
  }
  return { ok: true, account: publicAccount(account), warning };
});

ipcMain.handle('logout', () => {
  saveConfig({ account: null });
  return true;
});

// ============================================================================
// PERSONAJES (nicks sin premium con los que entrar al juego sin cambiar de cuenta)
// ============================================================================

// Los tienen los admins (en el modpack de admins, hasta MAX_CHARACTERS) y los
// jugadores a los que el dueño les da permiso desde el panel (en el modpack
// normal, tantos como les haya dado: p. ej. quien lleva dos personajes de rol).
// Se guardan por cuenta: { [id]: { list: [{ nick, label, model }], selected: nick|null } }.
function ownCharacters() {
  const account = loadConfig().account;
  if (!account || !account.player) return null;
  const admin = account.type === 'microsoft' && account.player.admin === true;
  const limit = admin ? MAX_CHARACTERS : Math.min(MAX_CHARACTERS, Number(account.player.characterLimit) || 0);
  if (limit <= 0) return null;
  // Una cuenta sin premium no tiene UUID propio: se guarda por su nick.
  const id = account.type === 'microsoft' ? account.uuid : `offline:${String(account.username).toLowerCase()}`;
  const saved = (loadConfig().characters || {})[id] || {};
  return {
    uuid: id,
    pack: admin ? 'admin' : 'normal',
    limit,
    // Si el dueño le baja el límite, los que sobran dejan de poder usarse.
    list: (saved.list || []).slice(0, limit),
    selected: saved.selected || null,
  };
}

// Personaje con el que se entra a ese modpack, o null (cuenta propia).
function characterFor(modpackId) {
  const own = ownCharacters();
  return own && own.pack === modpackId ? findCharacter(own.list, own.selected) : null;
}

function saveCharacters(uuid, value) {
  saveConfig({ characters: { ...(loadConfig().characters || {}), [uuid]: value } });
}

function charactersState() {
  const own = ownCharacters();
  if (!own) return { available: false, pack: null, limit: 0, characters: [], selected: null, models: [] };
  const selected = findCharacter(own.list, own.selected);
  return {
    available: true,
    // Modpack en el que se usan, y cuántos puede tener.
    pack: own.pack,
    limit: own.limit,
    characters: own.list,
    selected: selected ? selected.nick : null,
    models: describeModels(instanceDir(own.pack)),
  };
}

ipcMain.handle('get-characters', () => charactersState());

// Personajes que el dueño ha quitado desde el panel: se van de la lista.
function dropBlockedCharacters(blocked) {
  const own = ownCharacters();
  if (!own || !Array.isArray(blocked) || blocked.length === 0) return;
  const gone = new Set(blocked.map((nick) => String(nick).toLowerCase()));
  const list = own.list.filter((character) => !gone.has(character.nick.toLowerCase()));
  if (list.length !== own.list.length) saveCharacters(own.uuid, { list, selected: own.selected });
}

ipcMain.handle('select-character', (event, nick) => {
  const own = ownCharacters();
  if (!own) throw new Error(t('char.onlyAdmins'));
  const character = findCharacter(own.list, nick);
  saveCharacters(own.uuid, { list: own.list, selected: character ? character.nick : null });
  return charactersState();
});

ipcMain.handle('save-characters', async (event, list) => {
  const own = ownCharacters();
  if (!own) throw new Error(t('char.onlyAdmins'));
  let characters;
  try {
    characters = normalizeCharacters(list, own.limit);
  } catch (err) {
    if (err.code === 'nick') throw new Error(t('char.errNick', { nick: err.nick || '—' }));
    if (err.code === 'repeated') throw new Error(t('char.errRepeated', { nick: err.nick }));
    if (err.code === 'many') throw new Error(t('char.errMany', { n: own.limit }));
    throw err;
  }
  // El servidor apunta los nicks (el dueño los ve en el panel) y avisa si
  // alguno es de otro jugador.
  try {
    await withSession((token) =>
      api.setCharacters(
        backendUrl(),
        token,
        characters.map((c) => c.nick),
      ),
    );
  } catch (err) {
    if (err.status === 409 && err.data && err.data.nick) {
      throw new Error(t(err.data.code === 'nick-blocked' ? 'char.errBlocked' : 'char.errTaken', { nick: err.data.nick }));
    }
    // Un servidor que aún no conoce los personajes (404) no impide usarlos.
    if (err.status !== 404) throw err;
  }
  saveCharacters(own.uuid, { list: characters, selected: own.selected });
  return charactersState();
});

// ============================================================================
// ESTADO Y MODPACKS
// ============================================================================

ipcMain.handle('get-state', () => ({
  account: publicAccount(loadConfig().account),
  settings: settings(),
  version: app.getVersion(),
  serverAddress: SERVER_ADDRESS,
  selectedModpack: loadConfig().selectedModpack || 'normal',
  playtime: loadConfig().playtime || {},
  runningModpacks: [...games.keys()],
}));

// Lista de modpacks a los que tiene acceso la cuenta, con su estado local
// (sin instalar / hay actualización / al día).
ipcMain.handle('get-modpacks', async () => {
  let data;
  try {
    data = await withSession((token) => api.listModpacks(backendUrl(), token));
  } catch (err) {
    // Acceso suspendido desde el panel: la interfaz lo explica con su fecha y motivo.
    if (err.data && err.data.code === 'banned') {
      return { banned: { until: err.data.until || null, reason: err.data.reason || '' } };
    }
    throw err;
  }
  discordUrl = DISCORD_URL_RE.test(data.discordUrl || '') ? data.discordUrl : '';
  const cfg = loadConfig();
  if (cfg.account) saveConfig({ account: { ...cfg.account, player: data.player } });
  dropBlockedCharacters(data.blockedCharacters);
  nextEvent = data.event || null;
  checkEventAlert();
  return {
    // El servidor tiene clave de CurseForge: se puede buscar también allí.
    curseforge: data.curseforge === true,
    account: publicAccount(loadConfig().account),
    news: data.news || null,
    event: data.event || null,
    // Modo mantenimiento: aviso del dueño; no se puede jugar (salvo los admins).
    maintenance:
      data.maintenance && typeof data.maintenance.message === 'string' ? data.maintenance.message.slice(0, 200) : null,
    hasDiscord: Boolean(discordUrl),
    phrases: Array.isArray(data.phrases) ? data.phrases.filter((p) => typeof p === 'string').slice(0, 60) : [],
    modpacks: data.modpacks.map((modpack) => {
      const meta = loadMeta(instanceDir(modpack.id));
      let status = 'update';
      if (!meta.versionHash && meta.mods.length === 0) status = 'not-installed';
      else if (meta.versionHash === modpack.versionHash) status = 'ready';
      return { ...modpack, status };
    }),
  };
});

ipcMain.handle('select-modpack', (event, id) => {
  saveConfig({ selectedModpack: String(id) });
  return true;
});

ipcMain.handle('server-status', async () => {
  try {
    const res = await fetch(`https://api.mcsrvstat.us/3/${encodeURIComponent(SERVER_ADDRESS)}`, {
      headers: { 'User-Agent': `NovaLauncher/${app.getVersion()}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    // Algunos servidores no dan la lista de nombres: entonces solo hay número.
    const list = data.players && Array.isArray(data.players.list) ? data.players.list : [];
    return {
      online: Boolean(data.online),
      players: data.players && Number.isFinite(data.players.online) ? data.players.online : null,
      max: data.players && Number.isFinite(data.players.max) ? data.players.max : null,
      names: list
        .map((player) => (player && typeof player.name === 'string' ? player.name : ''))
        .filter((name) => /^[A-Za-z0-9_]{1,16}$/.test(name))
        .slice(0, 24),
    };
  } catch {
    return null;
  }
});

// ============================================================================
// MODS DEL JUGADOR
// ============================================================================

// Mods opcionales que este jugador ha desactivado, por modpack.
function disabledMods(modpackId) {
  const all = loadConfig().disabledMods || {};
  return Array.isArray(all[modpackId]) ? all[modpackId] : [];
}

// Hace que el modpack figure como pendiente de sincronizar, para que la
// interfaz avise de que el cambio se aplica al pulsar Jugar.
function markPendingSync(modpackId) {
  const dir = instanceDir(modpackId);
  const meta = loadMeta(dir);
  if (meta.versionHash) saveMeta(dir, { ...meta, versionHash: null });
}

async function fetchManifest(modpackId) {
  return withSession((token) => api.getManifest(backendUrl(), token, modpackId));
}

function ownModFiles(modpackId, manifest) {
  const modsDir = path.join(instanceDir(modpackId), 'mods');
  const packFiles = new Set(manifest.mods.map((m) => m.filename.toLowerCase()));
  const registry = modrinth.loadRegistry(instanceDir(modpackId));
  let names = [];
  try {
    names = fs.readdirSync(modsDir);
  } catch {
    // La carpeta aún no existe: no hay mods propios.
  }
  return names
    .filter((name) => safeModFilename(name) && !packFiles.has(name.toLowerCase()))
    .sort((a, b) => a.localeCompare(b))
    .map((filename) => ({
      filename,
      // Los instalados desde Modrinth se enseñan con el nombre del mod.
      title: (registry[filename] && registry[filename].title) || '',
      size: fs.statSync(path.join(modsDir, filename)).size,
    }));
}

// Lo que enseña la ventana «Mods»: los opcionales del modpack (con si están
// activados) y los que el jugador ha añadido por su cuenta.
async function modsView(modpackId) {
  const manifest = await fetchManifest(modpackId);
  const off = new Set(disabledMods(modpackId));
  return {
    optional: manifest.mods
      .filter((m) => m.optional)
      .map((m) => ({
        key: modKey(m),
        filename: m.filename,
        label: m.label || '',
        description: m.description || '',
        size: m.size,
        enabled: !off.has(modKey(m)),
      })),
    own: ownModFiles(modpackId, manifest),
  };
}

ipcMain.handle('get-mods', (event, modpackId) => modsView(String(modpackId)));

ipcMain.handle('set-mod-enabled', (event, { modpackId, key, enabled }) => {
  const id = String(modpackId);
  instanceDir(id); // valida el id
  const next = new Set(disabledMods(id));
  if (enabled) next.delete(String(key));
  else next.add(String(key));
  saveConfig({ disabledMods: { ...(loadConfig().disabledMods || {}), [id]: [...next] } });
  markPendingSync(id);
  return true;
});

// Copia a la carpeta de mods los .jar que elija el jugador. No deja pisar un
// mod del modpack: la sincronización lo trataría como suyo.
ipcMain.handle('add-own-mods', async (event, modpackId) => {
  const id = String(modpackId);
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: t('dialog.pickMods'),
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Mods', extensions: ['jar'] }],
  });
  if (picked.canceled) return { added: [], skipped: [] };
  const manifest = await fetchManifest(id);
  const packFiles = new Set(manifest.mods.map((m) => m.filename.toLowerCase()));
  const modsDir = path.join(instanceDir(id), 'mods');
  fs.mkdirSync(modsDir, { recursive: true });
  const added = [];
  const skipped = [];
  for (const source of picked.filePaths) {
    const filename = path.basename(source);
    if (!safeModFilename(filename) || packFiles.has(filename.toLowerCase())) {
      skipped.push(filename);
      continue;
    }
    fs.copyFileSync(source, path.join(modsDir, filename));
    added.push(filename);
  }
  return { added, skipped };
});

ipcMain.handle('remove-own-mod', async (event, { modpackId, filename }) => {
  const id = String(modpackId);
  const name = String(filename);
  const manifest = await fetchManifest(id);
  // Solo se pueden borrar desde aquí los mods que NO son del modpack.
  if (!ownModFiles(id, manifest).some((m) => m.filename === name)) throw new Error(t('err.notYourMod'));
  fs.rmSync(path.join(instanceDir(id), 'mods', name), { force: true });
  modrinth.forgetOwnMod(instanceDir(id), name);
  return true;
});

// Buscar mods de cliente para la versión del modpack, en Modrinth o en
// CurseForge (source). Cada resultado dice si ya está instalado o si ya
// viene en el modpack.
ipcMain.handle('search-mods', async (event, { modpackId, query, source }) => {
  const id = String(modpackId);
  const manifest = await fetchManifest(id);
  const text = String(query || '').trim().slice(0, 80);
  let results;
  if (source === 'curseforge') {
    const data = await withSession((token) => api.searchCurseforge(backendUrl(), token, text, manifest.mcVersion, manifest.loader));
    results = curseforge.searchResults(data.hits);
  } else {
    results = await modrinth.searchMods({ query: text, mcVersion: manifest.mcVersion, loader: manifest.loader });
  }
  const installed = modrinth.installedProjects(instanceDir(id));
  const packNames = new Set(manifest.mods.map((m) => modrinth.normalizeName(m.modId)).filter(Boolean));
  return results.map((result) => ({
    ...result,
    installed: Object.hasOwn(installed, result.id),
    inPack: Boolean(result.slug) && packNames.has(modrinth.normalizeName(result.slug)),
  }));
});

ipcMain.handle('install-mod', (event, { modpackId, projectId, title }) =>
  installOwnMod(String(modpackId), projectId, title),
);

// Instala (o pone al día) un mod propio de Modrinth o de CurseForge.
async function installOwnMod(id, projectId, title) {
  if (busy || packInUse(id)) throw new Error(t('mods.closeFirst'));
  const manifest = await fetchManifest(id);
  if (curseforge.isCurseforgeId(projectId)) {
    const modId = projectId.slice(curseforge.PREFIX.length);
    let file;
    try {
      file = await withSession((token) => api.curseforgeFile(backendUrl(), token, modId, manifest.mcVersion, manifest.loader));
    } catch (err) {
      if (err.data && err.data.code === 'no-distribution') throw new Error(t('err.cfBlocked'));
      if (err.status === 404) throw new Error(t('err.modNoVersion', { title: String(title || ''), mc: manifest.mcVersion }));
      throw err;
    }
    return curseforge.installMod({
      projectId,
      title: String(title || '').slice(0, 80),
      file,
      manifestMods: manifest.mods,
      instanceDir: instanceDir(id),
    });
  }
  return modrinth.installMod({
    projectId: String(projectId),
    mcVersion: manifest.mcVersion,
    loader: manifest.loader,
    manifestMods: manifest.mods,
    instanceDir: instanceDir(id),
  });
}

// Qué mods propios (instalados desde Modrinth o CurseForge) tienen una
// versión más nueva, o ya no tienen ninguna para la versión del modpack:
// { [archivo]: 'ok' | 'update' | 'incompatible' }. Sin conexión, {}.
ipcMain.handle('check-own-updates', async (event, modpackId) => {
  const id = String(modpackId);
  const dir = instanceDir(id);
  let manifest;
  try {
    manifest = await fetchManifest(id);
  } catch {
    return {};
  }
  const out = {};
  try {
    Object.assign(out, await modrinth.checkUpdates({ instanceDir: dir, mcVersion: manifest.mcVersion, loader: manifest.loader }));
  } catch (err) {
    console.warn('[AVISO] No se pudo comprobar Modrinth:', err.message);
  }
  for (const [filename, entry] of Object.entries(modrinth.loadRegistry(dir))) {
    if (!entry || !curseforge.isCurseforgeId(entry.projectId) || !safeModFilename(filename)) continue;
    const file = path.join(dir, 'mods', filename);
    if (!fs.existsSync(file)) continue;
    const modId = entry.projectId.slice(curseforge.PREFIX.length);
    try {
      const latest = await withSession((token) => api.curseforgeFile(backendUrl(), token, modId, manifest.mcVersion, manifest.loader));
      out[filename] = latest.sha1 && latest.sha1 !== (await modrinth.sha1File(file)) ? 'update' : 'ok';
    } catch (err) {
      if (err.status === 404) out[filename] = 'incompatible';
    }
  }
  return out;
});

ipcMain.handle('update-own-mod', (event, { modpackId, filename }) => {
  const id = String(modpackId);
  const entry = modrinth.loadRegistry(instanceDir(id))[String(filename)];
  if (!entry || !entry.projectId) throw new Error(t('err.notYourMod'));
  return installOwnMod(id, entry.projectId, entry.title);
});

// ============================================================================
// TRAER COSAS DE OTRO LAUNCHER
// ============================================================================

// Carpetas de origen ofrecidas en esta sesión. Solo se importa de una de
// ellas: la ventana no puede hacer copiar desde una ruta cualquiera.
const importSources = new Map();

function importSource(launcher, name, dir, target) {
  if (path.resolve(dir) === path.resolve(target)) return null;
  const categories = importer.inspect(dir);
  const source = { launcher, name, path: dir, categories };
  importSources.set(dir, source);
  return source;
}

ipcMain.handle('import-sources', (event, modpackId) => {
  const target = instanceDir(String(modpackId));
  const found = importer.findInstances();
  // El otro modpack del propio launcher también vale como origen (p. ej.
  // llevar los ajustes del normal al de admins).
  for (const other of ['normal', 'admin', 'nova3']) {
    const dir = importer.resolveGameDir(instanceDir(other));
    if (dir) found.push({ launcher: 'Nova Launcher', name: other, path: dir });
  }
  return found.map((f) => importSource(f.launcher, f.name, f.path, target)).filter((s) => s && s.categories.length > 0);
});

ipcMain.handle('import-pick', async (event, modpackId) => {
  const picked = await dialog.showOpenDialog(mainWindow, { title: t('import.pick'), properties: ['openDirectory'] });
  if (picked.canceled) return null;
  const dir = importer.resolveGameDir(picked.filePaths[0]);
  if (!dir) return { error: t('import.notGame') };
  const source = importSource('', path.basename(picked.filePaths[0]), dir, instanceDir(String(modpackId)));
  if (!source || source.categories.length === 0) return { error: t('import.empty') };
  return { source };
});

ipcMain.handle('import-run', async (event, { modpackId, from, categories }) => {
  if (busy || packInUse(String(modpackId))) throw new Error(t('play.closeFirst'));
  if (!importSources.has(from)) throw new Error(t('err.importSource'));
  const wanted = Array.isArray(categories) ? categories.map(String) : [];
  try {
    return await importer.importItems({ from, to: instanceDir(String(modpackId)), categories: wanted });
  } catch (err) {
    if (err.message === 'missing-source' || err.message === 'same-folder') throw new Error(t('err.importSource'));
    throw err;
  }
});

// ============================================================================
// CAPTURAS DE PANTALLA
// ============================================================================

// Las miniaturas se sirven a la ventana por un protocolo propio
// (nova-shot://thumb/<modpack>/<archivo>): la ventana no puede leer el disco,
// y así tampoco puede pedir nada que no sea una captura.
protocol.registerSchemesAsPrivileged([{ scheme: 'nova-shot', privileges: { standard: true, secure: true } }]);

const THUMB_WIDTH = 480;
const thumbCache = new Map();

function thumbnail(file) {
  const key = `${file}:${fs.statSync(file).mtimeMs}`;
  if (!thumbCache.has(key)) {
    const image = nativeImage.createFromPath(file);
    if (image.isEmpty()) return null;
    const { width } = image.getSize();
    const small = width > THUMB_WIDTH ? image.resize({ width: THUMB_WIDTH, quality: 'good' }) : image;
    if (thumbCache.size > 300) thumbCache.clear();
    thumbCache.set(key, small.toJPEG(82));
  }
  return thumbCache.get(key);
}

function registerShotProtocol() {
  protocol.handle('nova-shot', (request) => {
    try {
      const url = new URL(request.url);
      const [modpackId, name] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      const file = url.hostname === 'thumb' ? shotPath(instanceDir(modpackId), name) : null;
      const jpeg = file ? thumbnail(file) : null;
      if (!jpeg) return new Response(null, { status: 404 });
      return new Response(jpeg, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' } });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
}

function shotOrThrow(modpackId, name) {
  const file = shotPath(instanceDir(String(modpackId)), name);
  if (!file) throw new Error(t('err.shotGone'));
  return file;
}

ipcMain.handle('list-screenshots', (event, modpackId) => listScreenshots(instanceDir(String(modpackId))));
ipcMain.handle('open-screenshot', (event, { modpackId, name }) => shell.openPath(shotOrThrow(modpackId, name)));
ipcMain.handle('copy-screenshot', (event, { modpackId, name }) => {
  clipboard.writeImage(nativeImage.createFromPath(shotOrThrow(modpackId, name)));
  return true;
});
// Borrar manda la captura a la papelera: se puede recuperar.
ipcMain.handle('delete-screenshot', async (event, { modpackId, name }) => {
  await shell.trashItem(shotOrThrow(modpackId, name));
  return true;
});
ipcMain.handle('open-screenshots-folder', (event, modpackId) => {
  const dir = screenshotsDir(instanceDir(String(modpackId)));
  fs.mkdirSync(dir, { recursive: true });
  return shell.openPath(dir);
});

// ============================================================================
// JUGAR
// ============================================================================

// La preparación se cuenta al jugador en cinco pasos fijos, para que sepa por
// dónde va aunque alguno (Java, el juego) ya esté hecho y pase al instante.
const PLAY_STEPS = 5;

async function play(modpackId) {
  const progress = (step, label, percent = null) =>
    send('play-progress', { modpackId, step, total: PLAY_STEPS, label, percent });
  const cfg = settings();
  const dir = instanceDir(modpackId);

  progress(1, t('prog.checkPack'));
  // De paso se cuenta al servidor qué opcionales están desactivados (estadísticas del panel).
  const manifest = await withSession((token) => api.getManifest(backendUrl(), token, modpackId, disabledMods(modpackId)));
  if (manifest.maintenance) throw new Error(t('maint.blocked', { message: String(manifest.maintenance).slice(0, 200) }));
  if (!['forge', 'fabric'].includes(manifest.loader)) throw new Error(t('err.loader', { loader: String(manifest.loader) }));

  progress(2, t('prog.javaReady'));
  const java = await ensureJava({
    runtimeDir: RUNTIME_DIR,
    gameRoot: GAME_ROOT,
    mcVersion: manifest.mcVersion,
    customPath: cfg.javaPath,
    onProgress: (p) => progress(2, p.label, p.percent),
  });
  if (java.warning) {
    send('game-log', {
      modpackId,
      line: t('warn.java', { mc: manifest.mcVersion, wanted: java.warning.wanted, found: java.warning.found }),
    });
  }

  progress(3, t('prog.gameReady'));
  const onProgress = (p) => progress(3, p.label, p.percent);
  const versionId =
    manifest.loader === 'fabric'
      ? await ensureFabric({
          root: GAME_ROOT,
          mcVersion: manifest.mcVersion,
          loaderVersion: manifest.loaderVersion,
          onProgress,
          installVanilla,
          installLibraries,
        })
      : await ensureForge({
          root: GAME_ROOT,
          mcVersion: manifest.mcVersion,
          forgeVersion: manifest.loaderVersion,
          javaPath: java.javaPath,
          onProgress,
        });

  progress(4, t('prog.syncMods'));
  const result = await syncMods({
    instanceDir: dir,
    manifest,
    disabled: disabledMods(modpackId),
    download: (mod, dest) =>
      withSession((token) => api.downloadMod(backendUrl(), token, modpackId, mod.sha1, dest)),
    onProgress: ({ doneFiles, totalFiles, doneBytes, totalBytes }) => {
      if (totalFiles === 0) return;
      progress(
        4,
        t('prog.mods', { done: doneFiles, total: totalFiles }),
        totalBytes > 0 ? Math.round((doneBytes / totalBytes) * 100) : Math.round((doneFiles / totalFiles) * 100),
      );
    },
  });
  send('modpack-synced', { id: modpackId, ...result });

  progress(5, t('prog.msLogin'));
  // En el modpack de admins se puede entrar como uno de los personajes del
  // admin: un nick sin premium, con su modelo de CPM ya elegido. Que la cuenta
  // es admin ya lo ha comprobado el servidor al dar el manifiesto.
  const character = characterFor(modpackId);
  let account;
  if (character) {
    account = { type: 'offline', username: character.nick };
    if (character.model && !selectModel(dir, character.model)) {
      send('game-log', { modpackId, line: t('char.modelMissing', { model: character.model }) });
    }
  } else {
    account = await refreshMicrosoft(loadConfig().account);
  }
  progress(5, t('prog.starting'));
  // Con otro juego ya abierto, a este se le da la memoria que queda libre.
  const memoryGb = memoryForGame(cfg);
  const game = {
    child: null,
    startedAt: Date.now(),
    log: [],
    memoryGb,
    stoppedByUser: false,
    // Nick con el que está dentro (para no abrir el mismo en la segunda ventana).
    nick: account.type === 'microsoft' ? account.mclcAuth.name : account.username,
    versionId,
    javaPath: java.javaPath,
  };
  lastLogs.set(modpackId, game.log);
  lastRuns.set(modpackId, { nick: game.nick, memoryGb });
  game.child = await launchGame(
    {
      account,
      gameRoot: GAME_ROOT,
      // Cada modpack tiene su propia carpeta de juego (mods, mundos, opciones),
      // pero comparten versiones, librerías y assets.
      instanceDir: dir,
      versionId,
      javaPath: java.javaPath,
      memoryGb,
      serverAddress: SERVER_ADDRESS,
      // Solo el modpack normal entra solo al servidor. El de admins abre en el
      // menú normal de Minecraft (ahí está el mod para cambiar de cuenta), y
      // el de pruebas de NOVA 3 no tiene servidor todavía.
      joinOnStart: cfg.joinServer && modpackId === 'normal',
      freeMenu: modpackId === 'admin',
    },
    {
      onLog: (line) => {
        game.log.push(line);
        if (game.log.length > MAX_GAME_LOG_LINES) game.log.splice(0, game.log.length - MAX_GAME_LOG_LINES);
        send('game-log', { modpackId, line });
      },
      onClose: (code) => {
        game.closed = true;
        games.delete(modpackId);
        // Cierre con error (y no porque el jugador lo haya cerrado desde el
        // launcher): se mira si el juego ha dejado un informe.
        const failed = code !== 0 && !game.stoppedByUser;
        const crash = failed ? analyzeCrash({ instanceDir: dir, since: game.startedAt - 5000, logLines: game.log }) : null;
        if (failed) reportCrash(crash);
        const playtime = addPlaytime(loadConfig().playtime, modpackId, game.startedAt, Date.now());
        saveConfig({ playtime });
        send('game-closed', { code, crash, modpackId, playtime });
        afterGameClosed(Boolean(crash));
      },
    },
  );
  // Si el juego se ha cerrado nada más arrancar, ya no se apunta como abierto.
  if (!game.closed) games.set(modpackId, game);
  send('game-started', { id: modpackId, character: character ? character.nick : null });
}

ipcMain.handle('play', async (event, modpackId) => {
  const id = String(modpackId);
  // Se prepara un modpack cada vez (comparten descargas), y cada modpack solo
  // puede estar abierto una vez (es una única carpeta de juego).
  if (busy || packInUse(id)) return { ok: false, message: t('err.busy') };
  busy = true;
  try {
    await play(id);
    return { ok: true };
  } catch (err) {
    console.error('[ERROR] No se pudo lanzar el juego:', err);
    // 403 = la cuenta ya no tiene acceso a ese modpack (p.ej. dejó de ser admin).
    return { ok: false, message: err.message || String(err), accessLost: err.status === 403 };
  } finally {
    busy = false;
  }
});

// Memoria para el juego que se va a abrir, contando los que ya están abiertos.
// Si no cabe, se para aquí con un mensaje que dice qué hacer: abrirlo igual
// cerraría por falta de memoria los dos juegos.
function memoryForGame(cfg) {
  const open = [...games.values()].map((other) => other.memoryGb);
  const result = memoryForExtraGame(os.totalmem(), cfg, open);
  if (result.memoryGb !== null) return result.memoryGb;
  const total = Math.round(os.totalmem() / 1024 ** 3);
  throw new Error(
    result.suggestGb ? t('mem.noRoomSuggest', { total, n: result.suggestGb }) : t('mem.noRoom', { total }),
  );
}

// Cuenta al servidor que el juego se ha cerrado por error, con los mods que
// señala el informe. Si no hay conexión, no pasa nada.
function reportCrash(crash) {
  const suspects = ((crash && crash.suspects) || []).map((mod) => String((mod && mod.name) || mod)).slice(0, 5);
  withSession((token) => api.reportCrash(backendUrl(), token, suspects)).catch(() => {});
}

// Abre una segunda ventana del modpack con otro personaje, mientras la
// primera sigue abierta. Usa una carpeta espejo (main/seat.js): mismos
// mods y mundos, configuración copiada, y su propio modelo de CPM.
async function playSecond(nick) {
  const own = ownCharacters();
  const character = own ? findCharacter(own.list, nick) : null;
  if (!character) throw new Error(t('char.onlyAdmins'));
  const pack = own.pack;
  const seat = seatId(pack);
  if (games.has(seat)) throw new Error(t('err.busy'));
  const first = games.get(pack);
  if (!first) throw new Error(t('char.secondNeedsFirst'));
  if (first.nick && first.nick.toLowerCase() === character.nick.toLowerCase()) throw new Error(t('char.secondSame'));
  // El servidor confirma que la cuenta sigue teniendo acceso (y que no hay
  // mantenimiento) antes de abrir nada.
  const manifest = await withSession((token) => api.getManifest(backendUrl(), token, pack));
  if (manifest.maintenance) throw new Error(t('maint.blocked', { message: String(manifest.maintenance).slice(0, 200) }));

  const mainDir = instanceDir(pack);
  const dir = instanceDir(seatDirName(pack));
  prepareSeat(mainDir, dir);
  const log = (line) => {
    first.log.push(line);
    if (first.log.length > MAX_GAME_LOG_LINES) first.log.splice(0, first.log.length - MAX_GAME_LOG_LINES);
    send('game-log', { modpackId: pack, line });
  };
  if (character.model && !selectModel(dir, character.model)) log(t('char.modelMissing', { model: character.model }));

  const cfg = settings();
  const memoryGb = memoryForGame(cfg);
  const game = { child: null, startedAt: Date.now(), log: [], memoryGb, stoppedByUser: false, nick: character.nick };
  lastLogs.set(seat, game.log);
  lastRuns.set(seat, { nick: character.nick, memoryGb });
  game.child = await launchGame(
    {
      account: { type: 'offline', username: character.nick },
      gameRoot: GAME_ROOT,
      instanceDir: dir,
      versionId: first.versionId,
      javaPath: first.javaPath,
      memoryGb,
      serverAddress: SERVER_ADDRESS,
      // Igual que la primera ventana: el de admins abre en el menú de Minecraft;
      // el normal, en el menú de NOVA 2 (y entra solo si así está en Ajustes).
      joinOnStart: cfg.joinServer && pack === 'normal',
      freeMenu: pack === 'admin',
    },
    {
      // Sus líneas salen en la consola del modpack de admins, marcadas.
      onLog: (line) => {
        game.log.push(line);
        if (game.log.length > MAX_GAME_LOG_LINES) game.log.splice(0, game.log.length - MAX_GAME_LOG_LINES);
        send('game-log', { modpackId: pack, line: `[2] ${line}` });
      },
      onClose: (code) => {
        game.closed = true;
        games.delete(seat);
        const failed = code !== 0 && !game.stoppedByUser;
        const crash = failed ? analyzeCrash({ instanceDir: dir, since: game.startedAt - 5000, logLines: game.log }) : null;
        if (failed) reportCrash(crash);
        send('game-closed', { code, crash, modpackId: seat });
        afterGameClosed(Boolean(crash));
      },
    },
  );
  if (!game.closed) games.set(seat, game);
  send('game-started', { id: seat, character: character.nick });
}

ipcMain.handle('play-second', async (event, nick) => {
  if (busy) return { ok: false, message: t('err.busy') };
  busy = true;
  try {
    await playSecond(String(nick || ''));
    return { ok: true };
  } catch (err) {
    console.error('[ERROR] No se pudo abrir la segunda ventana:', err);
    return { ok: false, message: err.message || String(err) };
  } finally {
    busy = false;
  }
});

ipcMain.handle('stop-game', (event, modpackId) => {
  const game = games.get(String(modpackId));
  if (game) {
    game.stoppedByUser = true;
    game.child.kill();
  }
  return true;
});

// ============================================================================
// AJUSTES
// ============================================================================

ipcMain.handle('save-settings', (event, partial = {}) => {
  const next = {};
  const previousTextSize = textSize();
  if (partial.memoryAuto !== undefined) next.memoryAuto = Boolean(partial.memoryAuto);
  if (partial.memoryGb !== undefined) next.memoryGb = Math.round(Number(partial.memoryGb)) || 4;
  if (partial.theme !== undefined) next.theme = THEMES.includes(partial.theme) ? partial.theme : THEMES[0];
  if (partial.calm !== undefined) next.calm = Boolean(partial.calm);
  if (partial.eventAlerts !== undefined) next.eventAlerts = Boolean(partial.eventAlerts);
  if (partial.textSize !== undefined) next.textSize = TEXT_SCALES[Number(partial.textSize)] ? Number(partial.textSize) : 1;
  if (partial.javaPath !== undefined) next.javaPath = String(partial.javaPath).trim();
  if (partial.joinServer !== undefined) next.joinServer = Boolean(partial.joinServer);
  if (partial.language !== undefined) next.language = i18n.setLanguage(partial.language);
  if (partial.backendUrl !== undefined) {
    const url = api.cleanBaseUrl(partial.backendUrl);
    if (url && !/^https?:\/\/[^\s/]+/i.test(url)) throw new Error(t('err.backendUrl'));
    next.backendUrl = url;
    // Otra dirección = otro servidor: la sesión anterior no vale.
    const cfg = loadConfig();
    if (cfg.account && url !== (cfg.backendUrl || '')) {
      next.account = { ...cfg.account, sessionToken: null, player: null };
    }
  }
  saveConfig(next);
  if (partial.textSize !== undefined && next.textSize !== previousTextSize) applyTextSize({ resize: true });
  return settings();
});

ipcMain.handle('pick-java', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: t('dialog.pickJava'),
    properties: ['openFile'],
    filters: process.platform === 'win32' ? [{ name: 'Java', extensions: ['exe'] }] : [],
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('open-folder', (event, modpackId) => {
  const dir = instanceDir(String(modpackId));
  fs.mkdirSync(dir, { recursive: true });
  return shell.openPath(dir);
});

// Reparar: olvida qué mods hay bajados para que el siguiente "Jugar" los
// compruebe y vuelva a bajar todos. No toca mundos ni opciones.
// Deja de recordar qué archivos de configuración y recursos se le pusieron al
// jugador: en el próximo Jugar se vuelven a poner todos los del modpack, y los
// que hubiera retocado quedan como los reparte el dueño.
ipcMain.handle('reset-config', (event, modpackId) => {
  const id = String(modpackId);
  if (busy || packInUse(id)) throw new Error(t('play.closeFirst'));
  const dir = instanceDir(id);
  const meta = loadMeta(dir);
  if (meta.versionHash || meta.mods.length > 0 || meta.files.length > 0) saveMeta(dir, { ...meta, files: [] });
  return true;
});

ipcMain.handle('repair', (event, modpackId) => {
  const id = String(modpackId);
  if (busy || packInUse(id)) throw new Error(t('play.closeFirst'));
  fs.rmSync(path.join(instanceDir(id), META_FILE), { force: true });
  return true;
});

ipcMain.handle('open-web', () => shell.openExternal(WEB_URL));
ipcMain.handle('open-discord', () => (discordUrl ? shell.openExternal(discordUrl) : false));

// Guarda en un .zip los registros del modpack, listos para mandar por Discord.
ipcMain.handle('export-logs', async (event, modpackId) => {
  const id = String(modpackId);
  const dir = instanceDir(id);
  const consoleLines = lastLogs.get(id) || [];
  // La segunda ventana tiene su propia carpeta: sus registros van en
  // «ventana-2/» dentro del mismo .zip.
  const seatDir = instanceDir(seatDirName(id));
  const seatLines = lastLogs.get(seatId(id)) || [];
  const extra = [];
  if (collectLogFiles(seatDir).length > 0 || seatLines.length > 0) {
    extra.push({ instanceDir: seatDir, prefix: 'ventana-2', consoleLines: seatLines });
  }
  if (collectLogFiles(dir).length === 0 && consoleLines.length === 0 && extra.length === 0) {
    return { ok: false, reason: 'none' };
  }
  const run = (key) => {
    const last = lastRuns.get(key);
    return last ? `${last.nick || '?'} con ${last.memoryGb} GB` : 'no se ha abierto en esta sesión';
  };

  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  const picked = await dialog.showSaveDialog(mainWindow, {
    title: t('logs.dialog'),
    defaultPath: path.join(app.getPath('desktop'), `nova-registros-${id}-${stamp}.zip`),
    filters: [{ name: 'ZIP', extensions: ['zip'] }],
  });
  if (picked.canceled || !picked.filePath) return { ok: false, reason: 'cancelled' };

  const cfg = settings();
  const account = loadConfig().account;
  await writeLogsZip({
    dest: picked.filePath,
    instanceDir: dir,
    consoleLines,
    extra,
    info: {
      Launcher: app.getVersion(),
      Modpack: id,
      Fecha: new Date().toISOString(),
      Sistema: `${os.type()} ${os.release()} ${os.arch()}`,
      'Memoria del equipo': `${Math.round(os.totalmem() / 1024 ** 3)} GB`,
      'Memoria para el juego': `${cfg.memoryGb} GB`,
      Java: cfg.javaPath || 'automático',
      Cuenta: account ? `${account.username} (${account.type})` : 'sin sesión',
      'Último juego': run(id),
      ...(extra.length > 0 ? { 'Segunda ventana': run(seatId(id)) } : {}),
      'Opcionales desactivados': disabledMods(id).join(', ') || 'ninguno',
    },
  });
  shell.showItemInFolder(picked.filePath);
  return { ok: true };
});

// ============================================================================
// ACTUALIZACIONES DEL PROPIO LAUNCHER
// ============================================================================

function setupAutoUpdates() {
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-downloaded', (info) => send('update-ready', { version: info.version }));
  autoUpdater.on('error', (err) => console.warn('[AVISO] Actualizaciones:', err && err.message));
  autoUpdater.checkForUpdates().catch(() => {});
}

ipcMain.handle('install-update', () => {
  if (games.size === 0) autoUpdater.quitAndInstall();
});

// ============================================================================
// VENTANA
// ============================================================================

// Tamaño para el que está dibujada la interfaz. Con la ventana más grande
// (maximizada, pantalla completa) se amplía todo en proporción, en vez de
// dejar el contenido pequeño en una esquina.
const BASE_WIDTH = 1040;
const BASE_HEIGHT = 680;
const MIN_WIDTH = 900;
const MIN_HEIGHT = 600;
const MAX_ZOOM = 3;

// "scale" es el tamaño de texto elegido en Ajustes: la interfaz se dibuja
// como si la ventana fuera más pequeña y luego se amplía.
function zoomFor(width, height, scale = 1) {
  const fit = Math.max(1, Math.min(width / (BASE_WIDTH * scale), height / (BASE_HEIGHT * scale)));
  return Math.min(MAX_ZOOM, fit * scale);
}

function fitZoom() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const [width, height] = mainWindow.getContentSize();
  mainWindow.webContents.setZoomFactor(zoomFor(width, height, TEXT_SCALES[textSize()]));
}

// Con el texto más grande hace falta más ventana para que quepa lo mismo: se
// sube el tamaño mínimo y, si la ventana se queda corta, se agranda (sin
// pasarse de la pantalla). Al cambiar el ajuste ("resize") la ventana se pone
// en el tamaño de ese texto, también hacia abajo: si no, al volver a un texto
// más pequeño la ventana grande lo ampliaría y no se notaría el cambio.
function applyTextSize({ resize = false } = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const scale = TEXT_SCALES[textSize()];
  const { workAreaSize } = screen.getDisplayMatching(mainWindow.getBounds());
  const fitScreen = (value, limit) => Math.min(Math.round(value * scale), limit);
  mainWindow.setMinimumSize(fitScreen(MIN_WIDTH, workAreaSize.width), fitScreen(MIN_HEIGHT, workAreaSize.height));
  if (!mainWindow.isMaximized() && !mainWindow.isFullScreen()) {
    const [width, height] = mainWindow.getContentSize();
    const wantWidth = fitScreen(BASE_WIDTH, workAreaSize.width);
    const wantHeight = fitScreen(BASE_HEIGHT, workAreaSize.height - 40);
    if (resize) mainWindow.setContentSize(wantWidth, wantHeight);
    else if (width < wantWidth || height < wantHeight) {
      mainWindow.setContentSize(Math.max(width, wantWidth), Math.max(height, wantHeight));
    }
  }
  fitZoom();
}

// ---------- Avisos del próximo evento ----------

let nextEvent = null;
const shownAlerts = new Set();

function checkEventAlert() {
  if (!settings().eventAlerts || !Notification.isSupported()) return;
  const alert = dueAlert(nextEvent, Date.now(), shownAlerts);
  if (!alert) return;
  const notification = new Notification({
    title: t(alert.kind === 'now' ? 'event.alertNow' : 'event.alertSoon', { name: alert.name, n: alert.minutes }),
    body: t('event.alertBody'),
    icon: ICON_PATH,
  });
  notification.on('click', showWindow);
  notification.show();
}

// Con el launcher minimizado la ventana no pide novedades: aquí se vuelve a
// preguntar por el evento de vez en cuando para que el aviso llegue igual.
async function refreshEvent() {
  if (!loadConfig().account || backendUrl().includes('CAMBIA-ESTO')) return;
  try {
    const data = await withSession((token) => api.listModpacks(backendUrl(), token));
    nextEvent = data.event || null;
  } catch {
    // Sin conexión: se queda el último evento conocido.
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: BASE_WIDTH,
    height: BASE_HEIGHT,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    backgroundColor: '#17150f',
    icon: ICON_PATH,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.on('did-finish-load', () => applyTextSize());
  for (const event of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
    mainWindow.on(event, fitZoom);
  }

  // La interfaz es local: ningún enlace debe navegar dentro de la ventana.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  // Con un juego abierto, cerrar la ventana la esconde en la bandeja: así se
  // sigue contando el tiempo jugado y se avisa si el juego se cierra por error.
  mainWindow.on('close', (event) => {
    if (quitting || games.size === 0) return;
    event.preventDefault();
    hideToTray();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ---------- Bandeja (launcher escondido con el juego abierto) ----------

let tray = null;
let quitting = false;

function showWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (tray) {
    tray.destroy();
    tray = null;
  }
}

function hideToTray() {
  if (!mainWindow) return;
  mainWindow.hide();
  if (!tray) {
    tray = new Tray(ICON_PATH);
    tray.setToolTip(t('tray.tooltip'));
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: t('tray.open'), click: showWindow },
        {
          label: t('tray.quit'),
          click: () => {
            quitting = true;
            app.quit();
          },
        },
      ]),
    );
    tray.on('click', showWindow);
    if (Notification.isSupported()) {
      new Notification({ title: t('tray.hiddenTitle'), body: t('tray.hiddenBody'), icon: ICON_PATH }).show();
    }
  }
}

// Al cerrarse un juego con la ventana escondida: si ha sido por un error se
// vuelve a enseñar (con el aviso); si no queda ninguno abierto, el launcher se
// cierra, que es lo que el jugador pidió al cerrar la ventana.
function afterGameClosed(failed) {
  if (!tray) return;
  if (failed) showWindow();
  else if (games.size === 0) {
    quitting = true;
    app.quit();
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.on('before-quit', () => {
    quitting = true;
  });
  app.whenReady().then(() => {
    // Idioma guardado o, la primera vez, el del sistema.
    i18n.setLanguage(loadConfig().language || app.getLocale());
    api.setClientVersion(app.getVersion());
    modrinth.setUserAgent(app.getVersion());
    registerShotProtocol();
    Menu.setApplicationMenu(null);
    // Windows enseña las notificaciones a nombre de este identificador.
    app.setAppUserModelId('com.hcuadrado428.novalauncher');
    createWindow();
    setupAutoUpdates();
    setInterval(checkEventAlert, 30_000);
    setInterval(refreshEvent, 10 * 60_000);
  });
  app.on('window-all-closed', () => app.quit());
}
