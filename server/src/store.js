const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Almacén de datos del backend: un único JSON en el volumen (admins y los
// dos modpacks) más una carpeta files/ con los .jar guardados por su SHA-1.
// Son muy pocos datos y solo los cambia el dueño desde el panel, así que no
// hace falta una base de datos: basta con escribir el archivo de forma
// atómica (temporal + rename) para que un corte a mitad no lo corrompa.

const MODPACK_IDS = ['normal', 'admin', 'nova3'];
// Modpacks que solo ven y descargan las cuentas admin.
const ADMIN_ONLY = new Set(['admin', 'nova3']);
const PLAYER_SEEN_INTERVAL_MS = 5 * 60 * 1000;
// Versiones anteriores que se guardan de cada modpack para poder deshacer.
const MAX_HISTORY = 15;
// Cambios seguidos con menos de esto entre uno y otro se guardan en el
// historial como uno solo (el estado de antes del primero).
const HISTORY_GROUP_MS = 5 * 60 * 1000;
// Lo que no corre prisa (jugador visto, mods opcionales desactivados) se
// escribe a disco agrupado, como mucho cada tanto.
const LAZY_SAVE_MS = 3000;
// Días de actividad que se guardan para las estadísticas del panel.
const STATS_DAYS = 60;
const MAX_SUSPECTS_PER_DAY = 60;
// Horas que se guardan de la gente conectada al servidor (31 días).
const ONLINE_HOURS = 31 * 24;

const DEFAULT_MODPACKS = {
  normal: { name: 'NOVA 2', description: 'El modpack del servidor. Para todo el mundo.' },
  admin: { name: 'NOVA 2 · ADMIN', description: 'Modpack con herramientas de administración. Solo cuentas admin.' },
  // Para ir probando los mods de la próxima temporada. Fabric; la versión del
  // loader vacía hace que el launcher use la última estable.
  nova3: {
    name: 'NOVA 3 · PRUEBAS',
    description: 'Modpack en preparación de NOVA 3, para probar mods. Solo cuentas admin.',
    loader: 'fabric',
    loaderVersion: '',
  },
};

// Loaders que sabe instalar el launcher.
const LOADERS = ['forge', 'fabric'];

function emptyModpack(id) {
  const defaults = DEFAULT_MODPACKS[id];
  return {
    id,
    name: defaults.name,
    description: defaults.description,
    mcVersion: '1.20.1',
    loader: defaults.loader || 'forge',
    loaderVersion: defaults.loaderVersion !== undefined ? defaults.loaderVersion : '47.4.10',
    mods: [],
    // Archivos sueltos que se reparten además de los mods (config, recursos, shaders).
    files: [],
    // Notas de la versión: qué ha cambiado, escritas por el dueño. El
    // launcher las enseña junto al modpack.
    notes: { text: '', updatedAt: null },
    updatedAt: null,
  };
}

// Huella del contenido del modpack: cambia si cambia cualquier mod o la
// versión de Minecraft/Forge. El launcher la compara con la última que
// sincronizó para saber si hay actualización.
function versionHash(modpack) {
  const lines = modpack.mods
    .map((m) => `${m.sha1}:${m.filename}${m.optional ? `:opcional:${m.label || ''}:${m.description || ''}` : ''}`)
    .sort();
  for (const file of modpack.files || []) lines.push(`archivo:${file.path}:${file.sha1}`);
  lines.sort();
  lines.push(`${modpack.mcVersion}|${modpack.loader}|${modpack.loaderVersion}`);
  return crypto.createHash('sha1').update(lines.join('\n')).digest('hex');
}

// Deja los datos leídos de db.json (o de una copia de seguridad) con todos
// sus apartados, rellenando lo que falte. Devuelve el mismo objeto.
function normalize(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Los datos no tienen el formato esperado.');
  data.admins = Array.isArray(data.admins) ? data.admins : [];
  data.modpacks = data.modpacks && typeof data.modpacks === 'object' ? data.modpacks : {};
  for (const id of MODPACK_IDS) {
    data.modpacks[id] = { ...emptyModpack(id), ...data.modpacks[id], id };
    if (!Array.isArray(data.modpacks[id].mods)) data.modpacks[id].mods = [];
    if (!Array.isArray(data.modpacks[id].files)) data.modpacks[id].files = [];
    const notes = data.modpacks[id].notes;
    if (!notes || typeof notes.text !== 'string') data.modpacks[id].notes = { text: '', updatedAt: null };
  }
  // Versiones anteriores de cada modpack, de la más reciente a la más antigua.
  data.history = data.history && typeof data.history === 'object' ? data.history : {};
  for (const id of MODPACK_IDS) if (!Array.isArray(data.history[id])) data.history[id] = [];
  // Quién ha abierto el launcher cada día: { 'AAAA-MM-DD': [claves de jugador] }.
  data.stats = data.stats && typeof data.stats === 'object' ? data.stats : {};
  data.stats.days = data.stats.days && typeof data.stats.days === 'object' ? data.stats.days : {};
  // Cierres del juego por error cada día: { 'AAAA-MM-DD': { total, mods: { nombre: veces } } }.
  data.stats.crashes = data.stats.crashes && typeof data.stats.crashes === 'object' ? data.stats.crashes : {};
  // Gente conectada al servidor de Minecraft: el máximo visto en cada hora
  // (en UTC): { 'AAAA-MM-DDTHH': jugadores }. Y la última comprobación.
  data.stats.online = data.stats.online && typeof data.stats.online === 'object' ? data.stats.online : {};
  data.stats.onlineLast = data.stats.onlineLast && data.stats.onlineLast.at ? data.stats.onlineLast : null;
  data.news = data.news && typeof data.news.text === 'string' ? data.news : { text: '', updatedAt: null };
  data.event = data.event && data.event.name && data.event.start ? data.event : null;
  data.discordUrl = typeof data.discordUrl === 'string' ? data.discordUrl : '';
  // Frases del servidor que el launcher enseña al azar junto al título.
  data.phrases = Array.isArray(data.phrases) ? data.phrases.filter((p) => typeof p === 'string') : [];
  // Modo mantenimiento: { message, since } mientras está puesto; si no, null.
  data.maintenance = data.maintenance && typeof data.maintenance.message === 'string' ? data.maintenance : null;
  // Jugadores que han usado el launcher y accesos suspendidos, por clave de jugador.
  data.players = data.players && typeof data.players === 'object' ? data.players : {};
  data.bans = data.bans && typeof data.bans === 'object' ? data.bans : {};
  return data;
}

// options.historyGroupMs: ventana para agrupar cambios en el historial (los
// tests la ponen a 0 para que cada cambio cuente).
function createStore(dataDir, { historyGroupMs = HISTORY_GROUP_MS } = {}) {
  const dbPath = path.join(dataDir, 'db.json');
  const filesDir = path.join(dataDir, 'files');
  const tmpDir = path.join(dataDir, 'tmp');
  fs.mkdirSync(filesDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  // Restos de subidas que se quedaron a medias en un arranque anterior.
  for (const name of fs.readdirSync(tmpDir)) fs.rmSync(path.join(tmpDir, name), { force: true, recursive: true });

  let data;
  try {
    data = normalize(JSON.parse(fs.readFileSync(dbPath, 'utf8')));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`db.json está corrupto y no se puede leer: ${err.message}`);
    data = normalize({});
  }

  // Quien quiere enterarse de cada cambio (el panel, en tiempo real).
  const listeners = new Set();
  let lazyTimer = null;

  function writeNow() {
    if (lazyTimer) {
      clearTimeout(lazyTimer);
      lazyTimer = null;
    }
    const tmp = `${dbPath}.${process.pid}.tmp`;
    // Sin sangría: con el historial lleno ocupa casi la mitad y se escribe antes.
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, dbPath);
  }

  function notify() {
    for (const listener of listeners) {
      try {
        listener();
      } catch (err) {
        console.warn('[AVISO] Fallo al avisar de un cambio:', err.message);
      }
    }
  }

  // Cambios del dueño: se escriben al momento.
  function save() {
    writeNow();
    notify();
  }

  // Cambios que llegan a menudo y no importa perder unos segundos si el
  // servidor se cae: se juntan y se escriben de una vez.
  function saveLater() {
    if (!lazyTimer) {
      lazyTimer = setTimeout(writeNow, LAZY_SAVE_MS);
      lazyTimer.unref();
    }
    notify();
  }

  function filePath(sha1) {
    return path.join(filesDir, `${sha1}.jar`);
  }

  // Archivos en uso: los de los modpacks y los de sus versiones guardadas.
  function usedSha1() {
    const used = new Set();
    for (const id of MODPACK_IDS) {
      for (const state of [data.modpacks[id], ...data.history[id]]) {
        for (const item of [...state.mods, ...(state.files || [])]) used.add(item.sha1);
      }
    }
    return used;
  }

  // Borra del disco los archivos que ya no usa ningún modpack ni su historial.
  function removeOrphanFiles(candidates) {
    const used = usedSha1();
    for (const sha1 of candidates) {
      if (!used.has(sha1)) fs.rmSync(filePath(sha1), { force: true });
    }
  }

  function touch(modpack) {
    modpack.updatedAt = new Date().toISOString();
  }

  return {
    tmpDir,
    filesDir,
    filePath,
    getModpack: (id) => (MODPACK_IDS.includes(id) ? data.modpacks[id] : null),
    listAdmins: () => data.admins,

    publicModpack(modpack, { withMods = false } = {}) {
      const out = {
        id: modpack.id,
        name: modpack.name,
        description: modpack.description,
        mcVersion: modpack.mcVersion,
        loader: modpack.loader,
        loaderVersion: modpack.loaderVersion,
        modCount: modpack.mods.length,
        fileCount: modpack.files.length,
        totalSize: [...modpack.mods, ...modpack.files].reduce((sum, m) => sum + m.size, 0),
        updatedAt: modpack.updatedAt,
        notes: modpack.notes && modpack.notes.text ? modpack.notes : null,
        versionHash: versionHash(modpack),
      };
      if (withMods) {
        out.mods = [...modpack.mods].sort((a, b) => a.filename.localeCompare(b.filename));
        out.files = [...modpack.files].sort((a, b) => a.path.localeCompare(b.path));
      }
      return out;
    },

    // Añade un .jar ya subido a tmp/. Sustituye al mod que tuviera el mismo
    // nombre de archivo o el mismo modId (otra versión del mismo mod: dos
    // copias harían que Forge no arrancara), y hereda si era opcional.
    addMod(id, { tmpPath, filename, sha1, size, modId = null }) {
      const modpack = data.modpacks[id];
      const dest = filePath(sha1);
      if (fs.existsSync(dest)) fs.rmSync(tmpPath, { force: true });
      else fs.renameSync(tmpPath, dest);

      const replaced = modpack.mods.filter(
        (m) => m.filename.toLowerCase() === filename.toLowerCase() || (modId && m.modId === modId),
      );
      modpack.mods = modpack.mods.filter((m) => !replaced.includes(m));
      const mod = {
        id: crypto.randomUUID(),
        filename,
        sha1,
        size,
        modId,
        optional: replaced.some((m) => m.optional),
        // El nombre y la descripción que ve el jugador se conservan al actualizar el mod.
        label: (replaced.find((m) => m.label) || {}).label || '',
        description: (replaced.find((m) => m.description) || {}).description || '',
        uploadedAt: new Date().toISOString(),
      };
      modpack.mods.push(mod);
      touch(modpack);
      save();
      removeOrphanFiles(replaced.map((m) => m.sha1));
      return { mod, replaced: replaced.map((m) => m.filename) };
    },

    // Cambia cómo ve el jugador un mod: si es opcional y con qué nombre y
    // descripción sale en el launcher.
    updateMod(id, modId, fields) {
      const modpack = data.modpacks[id];
      const mod = modpack.mods.find((m) => m.id === modId);
      if (!mod) return false;
      Object.assign(mod, fields);
      touch(modpack);
      save();
      return true;
    },

    // Los mods subidos antes de que se guardara el modId no lo tienen: se lee
    // de sus .jar una vez, al arrancar.
    async backfillModIds(readModId) {
      let changed = false;
      for (const id of MODPACK_IDS) {
        for (const mod of data.modpacks[id].mods) {
          if (mod.modId !== undefined) continue;
          mod.modId = await readModId(filePath(mod.sha1));
          changed = true;
        }
      }
      if (changed) save();
    },

    removeMods(id, modIds) {
      const modpack = data.modpacks[id];
      const removed = modpack.mods.filter((m) => modIds.includes(m.id));
      if (removed.length === 0) return 0;
      modpack.mods = modpack.mods.filter((m) => !removed.includes(m));
      touch(modpack);
      save();
      removeOrphanFiles(removed.map((m) => m.sha1));
      return removed.length;
    },

    // Deja el modpack "toId" con exactamente los mismos mods que "fromId".
    // No copia archivos: los .jar se guardan una sola vez por SHA-1.
    copyMods(fromId, toId) {
      const from = data.modpacks[fromId];
      const to = data.modpacks[toId];
      const previous = to.mods.map((m) => m.sha1);
      to.mods = from.mods.map((m) => ({ ...m, id: crypto.randomUUID() }));
      touch(to);
      save();
      removeOrphanFiles(previous);
      return to.mods.length;
    },

    // ---------- Archivos sueltos (config, recursos, shaders) ----------

    // Añade archivos ya subidos a tmp/. Uno con la misma ruta sustituye al anterior.
    addFiles(id, entries) {
      const modpack = data.modpacks[id];
      const replaced = [];
      for (const { tmpPath, path: filePathInPack, sha1, size } of entries) {
        const dest = filePath(sha1);
        if (fs.existsSync(dest)) fs.rmSync(tmpPath, { force: true });
        else fs.renameSync(tmpPath, dest);
        const old = modpack.files.filter((f) => f.path.toLowerCase() === filePathInPack.toLowerCase());
        replaced.push(...old.map((f) => f.sha1));
        modpack.files = modpack.files.filter((f) => !old.includes(f));
        modpack.files.push({ path: filePathInPack, sha1, size });
      }
      touch(modpack);
      save();
      removeOrphanFiles(replaced);
    },

    // Quita los archivos cuya ruta está en la lista, o está dentro de una
    // de esas carpetas («config/create» quita todo lo de esa carpeta).
    removeFiles(id, paths) {
      const modpack = data.modpacks[id];
      const removed = modpack.files.filter((f) => paths.some((p) => f.path === p || f.path.startsWith(`${p}/`)));
      if (removed.length === 0) return 0;
      modpack.files = modpack.files.filter((f) => !removed.includes(f));
      touch(modpack);
      save();
      removeOrphanFiles(removed.map((f) => f.sha1));
      return removed.length;
    },

    // ---------- Historial ----------

    // Guarda cómo está el modpack ahora mismo, antes de cambiarlo. Si el
    // último guardado es de hace muy poco, no se guarda otro: ese ya tiene
    // el estado de antes de toda la tanda de cambios, y así una tarde de
    // retoques no borra del historial las versiones buenas. force: guardar
    // siempre (al volver a una versión, para poder deshacerlo).
    snapshot(id, label, { force = false } = {}) {
      const modpack = data.modpacks[id];
      const list = data.history[id];
      const last = list[0];
      const now = Date.now();
      if (!force && last && now - new Date(last.lastChange || last.at).getTime() < historyGroupMs) {
        last.lastChange = new Date(now).toISOString();
        last.changes = (last.changes || 1) + 1;
        save();
        return;
      }
      list.unshift({
        id: crypto.randomUUID(),
        at: new Date().toISOString(),
        label,
        mcVersion: modpack.mcVersion,
        loader: modpack.loader,
        loaderVersion: modpack.loaderVersion,
        mods: modpack.mods.map((m) => ({ ...m })),
        files: modpack.files.map((f) => ({ ...f })),
      });
      const dropped = list.splice(MAX_HISTORY);
      save();
      removeOrphanFiles(dropped.flatMap((state) => [...state.mods, ...state.files].map((item) => item.sha1)));
    },

    listHistory: (id) =>
      data.history[id].map((state) => ({
        id: state.id,
        at: state.at,
        // Si es una tanda, cuántos cambios se hicieron después de guardarlo.
        label: state.changes > 1 ? `${state.label} (y ${state.changes - 1} cambios más)` : state.label,
        modCount: state.mods.length,
        fileCount: state.files.length,
        loaderVersion: state.loaderVersion,
      })),

    // Deja el modpack como estaba en esa versión guardada. Lo que había
    // justo antes de volver se guarda también, por si hay que deshacerlo.
    restoreSnapshot(id, snapshotId) {
      const state = data.history[id].find((entry) => entry.id === snapshotId);
      if (!state) return false;
      this.snapshot(id, 'Antes de volver a una versión anterior', { force: true });
      const modpack = data.modpacks[id];
      modpack.mcVersion = state.mcVersion;
      modpack.loader = state.loader;
      modpack.loaderVersion = state.loaderVersion;
      modpack.mods = state.mods.map((m) => ({ ...m }));
      modpack.files = state.files.map((f) => ({ ...f }));
      touch(modpack);
      save();
      return true;
    },

    updateModpack(id, fields) {
      const modpack = data.modpacks[id];
      Object.assign(modpack, fields);
      touch(modpack);
      save();
      return modpack;
    },

    addAdmin({ nick, uuid }) {
      const existing = data.admins.find((a) => a.uuid === uuid);
      if (existing) {
        existing.nick = nick;
        save();
        return { admin: existing, created: false };
      }
      const admin = { id: crypto.randomUUID(), nick, uuid, addedAt: new Date().toISOString() };
      data.admins.push(admin);
      save();
      return { admin, created: true };
    },

    removeAdmin(adminId) {
      const before = data.admins.length;
      data.admins = data.admins.filter((a) => a.id !== adminId);
      if (data.admins.length === before) return false;
      save();
      return true;
    },

    // Novedades y próximo evento: lo que ve todo el mundo al abrir el launcher.
    getAnnouncements: () => ({
      news: data.news,
      event: data.event,
      discordUrl: data.discordUrl,
      phrases: data.phrases,
      maintenance: data.maintenance,
    }),

    // Modo mantenimiento: con un mensaje se pone; con null se quita.
    setMaintenance(message) {
      data.maintenance = message === null ? null : { message, since: new Date().toISOString() };
      save();
    },

    // Borra las versiones guardadas de todos los modpacks (y sus archivos).
    clearHistory() {
      const dropped = MODPACK_IDS.flatMap((id) => data.history[id]);
      for (const id of MODPACK_IDS) data.history[id] = [];
      save();
      removeOrphanFiles(dropped.flatMap((state) => [...state.mods, ...state.files].map((item) => item.sha1)));
    },

    // Cuánto ocupa lo que se reparte ahora y cuánto lo que solo se guarda
    // por el historial, y el sitio libre que queda en el disco.
    storage() {
      const sizes = new Map();
      const current = new Set();
      for (const id of MODPACK_IDS) {
        for (const item of [...data.modpacks[id].mods, ...data.modpacks[id].files]) {
          current.add(item.sha1);
          sizes.set(item.sha1, item.size);
        }
        for (const state of data.history[id]) {
          for (const item of [...state.mods, ...state.files]) sizes.set(item.sha1, item.size);
        }
      }
      let inUse = 0;
      let historyOnly = 0;
      for (const [sha1, size] of sizes) {
        if (current.has(sha1)) inUse += size;
        else historyOnly += size;
      }
      let free = null;
      let total = null;
      try {
        const disk = fs.statfsSync(dataDir);
        free = disk.bavail * disk.bsize;
        total = disk.blocks * disk.bsize;
      } catch {
        // Sin ese dato (sistema que no lo da): se enseña solo lo que ocupa.
      }
      return { inUse, historyOnly, free, total };
    },

    setPhrases(phrases) {
      data.phrases = phrases;
      save();
    },

    // ---------- Copia de seguridad ----------

    // Los datos tal cual se guardan en db.json, y los .jar que usan los modpacks.
    // withHistory: false deja fuera el historial (copia más pequeña y rápida).
    exportData: ({ withHistory = true } = {}) =>
      JSON.stringify(withHistory ? data : { ...data, history: {} }, null, 2),
    // Archivos que usa algo: los modpacks y, si se pide, su historial.
    usedFiles: ({ withHistory = true } = {}) => {
      if (withHistory) return [...usedSha1()];
      const used = new Set();
      for (const id of MODPACK_IDS) {
        for (const item of [...data.modpacks[id].mods, ...data.modpacks[id].files]) used.add(item.sha1);
      }
      return [...used];
    },

    // Avisa de cada cambio; devuelve la función para dejar de escuchar.
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    // Escribe ya lo que esté pendiente (al apagar el servidor).
    flush: () => {
      if (lazyTimer) writeNow();
    },

    // Sustituye todos los datos por los de una copia (ya validada y con sus
    // .jar puestos en files/) y borra los .jar que dejan de usarse.
    replaceData(raw) {
      data = normalize(raw);
      save();
      const used = new Set(this.usedFiles());
      for (const name of fs.readdirSync(filesDir)) {
        const sha1 = name.replace(/\.jar$/, '');
        if (!used.has(sha1)) fs.rmSync(path.join(filesDir, name), { force: true });
      }
    },

    setDiscordUrl(url) {
      data.discordUrl = url;
      save();
    },

    setNews(text) {
      data.news = { text, updatedAt: text ? new Date().toISOString() : null };
      save();
    },

    setEvent(event) {
      data.event = event;
      save();
    },

    // ---------- Jugadores ----------

    // Apunta que un jugador ha usado el launcher. Para no escribir el archivo
    // en cada petición, la fecha solo se actualiza si la guardada tiene más
    // de unos minutos (o si ha cambiado el nick o la versión).
    touchPlayer(key, { name, uuid, premium, launcherVersion }) {
      const now = Date.now();
      const known = data.players[key];
      // Estadísticas: se apunta que hoy ha abierto el launcher (una vez al día).
      const today = new Date(now).toISOString().slice(0, 10);
      let dayChanged = false;
      if (!data.stats.days[today]) {
        data.stats.days[today] = [];
        for (const date of Object.keys(data.stats.days).sort().slice(0, -STATS_DAYS)) delete data.stats.days[date];
      }
      if (!data.stats.days[today].includes(key)) {
        data.stats.days[today].push(key);
        dayChanged = true;
      }
      const version = launcherVersion || (known && known.launcherVersion) || '';
      if (
        known &&
        known.name === name &&
        known.launcherVersion === version &&
        now - new Date(known.lastSeen).getTime() < PLAYER_SEEN_INTERVAL_MS
      ) {
        if (dayChanged) saveLater();
        return;
      }
      const stamp = new Date(now).toISOString();
      // Se conserva todo lo que ya tuviera (personajes, permisos, notas...).
      data.players[key] = {
        ...(known || {}),
        name,
        uuid: uuid || null,
        premium: Boolean(premium),
        firstSeen: known ? known.firstSeen : stamp,
        lastSeen: stamp,
        launcherVersion: version,
      };
      // Un jugador nuevo se guarda al momento; uno conocido, agrupado.
      if (known) saveLater();
      else save();
    },

    // Personajes de un admin: nicks sin premium con los que entra desde el
    // modpack de admins. Devuelve null si se han guardado, o por qué no:
    // { code: 'taken' | 'blocked', nick } (lo usa otro jugador, o el dueño
    // lo ha quitado desde el panel).
    setCharacters(key, nicks) {
      const own = data.players[key];
      if (!own) return null;
      const blocked = (own.blockedCharacters || []).map((nick) => nick.toLowerCase());
      const refused = nicks.find((nick) => blocked.includes(nick.toLowerCase()));
      if (refused) return { code: 'blocked', nick: refused };
      const taken = new Set();
      for (const [other, player] of Object.entries(data.players)) {
        if (other === key) continue;
        taken.add(player.name.toLowerCase());
        for (const nick of player.characters || []) taken.add(nick.toLowerCase());
      }
      const clash = nicks.find((nick) => taken.has(nick.toLowerCase()));
      if (clash) return { code: 'taken', nick: clash };
      if (nicks.length > 0) own.characters = nicks;
      else delete own.characters;
      save();
      return null;
    },

    // Cuántos personajes puede tener un jugador que no es admin (0: ninguno).
    // Lo da el dueño desde el panel, p. ej. a quien lleva dos personajes de rol.
    characterLimit: (key) => (data.players[key] && data.players[key].characterLimit) || 0,

    // Al bajar el límite se quitan los personajes que sobran (los últimos),
    // para que esos nicks vuelvan a estar libres.
    setCharacterLimit(key, limit) {
      const player = data.players[key];
      if (!player) return false;
      if (limit > 0) player.characterLimit = limit;
      else delete player.characterLimit;
      if (player.characters) {
        player.characters = player.characters.slice(0, limit);
        if (player.characters.length === 0) delete player.characters;
      }
      save();
      return true;
    },

    // El dueño quita un personaje a un admin: deja de estar en su lista y
    // ya no puede volver a ponerlo hasta que se le permita.
    blockCharacter(key, nick) {
      const player = data.players[key];
      if (!player) return false;
      const same = (other) => other.toLowerCase() === nick.toLowerCase();
      player.characters = (player.characters || []).filter((other) => !same(other));
      if (player.characters.length === 0) delete player.characters;
      if (!(player.blockedCharacters || []).some(same)) player.blockedCharacters = [...(player.blockedCharacters || []), nick];
      save();
      return true;
    },

    unblockCharacter(key, nick) {
      const player = data.players[key];
      if (!player || !player.blockedCharacters) return false;
      player.blockedCharacters = player.blockedCharacters.filter((other) => other.toLowerCase() !== nick.toLowerCase());
      if (player.blockedCharacters.length === 0) delete player.blockedCharacters;
      save();
      return true;
    },

    blockedCharacters: (key) => (data.players[key] && data.players[key].blockedCharacters) || [],

    // Mods opcionales que ese jugador tiene desactivados en un modpack (lo
    // cuenta el launcher al pedir el modpack). Solo se usa para estadísticas.
    setDisabledMods(key, modpackId, keys) {
      const player = data.players[key];
      if (!player) return;
      const before = JSON.stringify((player.disabled || {})[modpackId] || null);
      if (before === JSON.stringify(keys)) return;
      player.disabled = { ...(player.disabled || {}), [modpackId]: keys };
      saveLater();
    },

    // Apunta un cierre del juego por error (lo avisa el launcher). suspects:
    // mods que el informe de error señala como posibles culpables.
    recordCrash(suspects) {
      const today = new Date().toISOString().slice(0, 10);
      if (!data.stats.crashes[today]) {
        data.stats.crashes[today] = { total: 0, mods: {} };
        for (const date of Object.keys(data.stats.crashes).sort().slice(0, -STATS_DAYS)) delete data.stats.crashes[date];
      }
      const day = data.stats.crashes[today];
      day.total += 1;
      for (const name of suspects) {
        if (day.mods[name] === undefined && Object.keys(day.mods).length >= MAX_SUSPECTS_PER_DAY) continue;
        day.mods[name] = (day.mods[name] || 0) + 1;
      }
      save();
    },

    // Apunta cuánta gente hay en el servidor de Minecraft (lo mira el backend
    // cada pocos minutos). players: número, o null si el servidor no respondía.
    recordOnline(players, now = Date.now()) {
      const stamp = new Date(now).toISOString();
      data.stats.onlineLast = { at: stamp, players: Number.isFinite(players) ? players : null };
      if (Number.isFinite(players)) {
        const hour = stamp.slice(0, 13);
        data.stats.online[hour] = Math.max(players, data.stats.online[hour] || 0);
        for (const key of Object.keys(data.stats.online).sort().slice(0, -ONLINE_HOURS)) delete data.stats.online[key];
      }
      saveLater();
    },

    // Resumen para el panel: actividad y cierres por error cada día, versiones
    // del launcher en uso y qué mods opcionales desactiva más la gente.
    stats() {
      const days = [];
      const suspects = {};
      for (let i = 29; i >= 0; i--) {
        const date = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
        const crashes = data.stats.crashes[date] || { total: 0, mods: {} };
        days.push({ date, players: (data.stats.days[date] || []).length, crashes: crashes.total });
        // Mods señalados en los cierres de la última semana.
        if (i < 7) for (const [name, count] of Object.entries(crashes.mods)) suspects[name] = (suspects[name] || 0) + count;
      }
      const recent = Date.now() - 30 * 86400000;
      const versions = {};
      for (const player of Object.values(data.players)) {
        if (new Date(player.lastSeen).getTime() < recent) continue;
        const version = player.launcherVersion || 'desconocida';
        versions[version] = (versions[version] || 0) + 1;
      }
      const optional = {};
      for (const id of MODPACK_IDS) {
        const reports = Object.values(data.players)
          .map((player) => player.disabled && player.disabled[id])
          .filter(Array.isArray);
        optional[id] = {
          players: reports.length,
          mods: data.modpacks[id].mods
            .filter((mod) => mod.optional)
            .map((mod) => ({
              name: mod.label || mod.filename,
              disabled: reports.filter((keys) => keys.includes(String(mod.modId || mod.filename).toLowerCase())).length,
            }))
            .sort((a, b) => b.disabled - a.disabled),
        };
      }
      return {
        days,
        suspects: Object.entries(suspects)
          .map(([name, crashes]) => ({ name, crashes }))
          .sort((a, b) => b.crashes - a.crashes)
          .slice(0, 8),
        versions: Object.entries(versions)
          .map(([version, players]) => ({ version, players }))
          .sort((a, b) => b.players - a.players),
        optional,
        // Máximo de conectados de cada hora de los últimos 30 días; el panel
        // lo agrupa por días y por horas en la zona horaria de quien lo mira.
        online: Object.entries(data.stats.online)
          .filter(([hour]) => new Date(`${hour}:00:00Z`).getTime() >= Date.now() - 30 * 86400000)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([hour, players]) => ({ at: `${hour}:00:00.000Z`, players })),
        onlineLast: data.stats.onlineLast,
      };
    },

    listPlayers() {
      return Object.entries(data.players)
        .map(([key, player]) => ({ key, ...player, ban: this.activeBan(key) }))
        .sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
    },

    hasPlayer: (key) => Object.hasOwn(data.players, key),

    // Quita a un jugador de la lista (con sus personajes y su permiso). No le
    // impide volver: si abre el launcher otra vez, aparece de nuevo, desde cero.
    removePlayer(key) {
      if (!data.players[key]) return false;
      delete data.players[key];
      save();
      return true;
    },

    // Suspensión en vigor de ese jugador, o null. Las caducadas se borran solas.
    activeBan(key) {
      const ban = data.bans[key];
      if (!ban) return null;
      if (ban.until && new Date(ban.until).getTime() <= Date.now()) {
        delete data.bans[key];
        save();
        return null;
      }
      return ban;
    },

    // until: fecha ISO de fin, o null si no tiene fin.
    setBan(key, { until, reason }) {
      data.bans[key] = { until, reason, createdAt: new Date().toISOString() };
      save();
    },

    removeBan(key) {
      if (!data.bans[key]) return false;
      delete data.bans[key];
      save();
      return true;
    },

    isAdminUuid: (uuid) => Boolean(uuid) && data.admins.some((a) => a.uuid === uuid),
  };
}

module.exports = { createStore, MODPACK_IDS, ADMIN_ONLY, LOADERS, versionHash };
