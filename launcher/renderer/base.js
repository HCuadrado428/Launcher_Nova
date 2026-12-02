// ======================================================
// Interfaz del Nova Launcher
// ======================================================
//
// La interfaz está repartida en varios archivos de renderer/, que index.html
// carga en orden con <script> y comparten el ámbito global. Este va primero.

const $ = (id) => document.getElementById(id);
const bridge = window.nova;
const i18n = window.NovaI18n;
const { t } = i18n;

const SERVER_REFRESH_MS = 60_000;
const MAX_LOG_LINES = 600;

let state = null; // respuesta de get-state
let modpacks = [];
let news = null;
let serverEvent = null;
let hasDiscord = false;
let phrases = [];
let playtime = {};
let page = 'home'; // home | mods | shots
let serverStatus; // undefined = aún no se ha consultado
let selectedId = 'normal';
// Puede haber un juego abierto por modpack a la vez (un admin con el normal y
// el de admins), pero solo se prepara uno cada vez.
let preparingId = null; // modpack que se está preparando ahora
let lastProgress = null; // último aviso de esa preparación
let firstInstall = false; // esa preparación es una primera instalación
const running = new Set(); // modpacks con el juego abierto
const logs = {}; // salida del juego, por modpack
const runningAs = {}; // personaje con el que está abierto cada modpack (si lo hay)
// Personajes del admin (nicks sin premium para el modpack de admins).
let chars = { available: false, pack: null, limit: 0, characters: [], selected: null, models: [] };
let charDraft = []; // copia que se edita en el diálogo
// Modpack en el que esta cuenta usa personajes ('admin', 'normal' o null) y
// clave de su segunda ventana.
const charPack = () => (chars.available ? chars.pack : null);
const seatOf = (pack) => `${pack}:2`;
const isSeat = (id) => String(id).endsWith(':2');
let seatOpening = false;
let hasCurseforge = false; // el servidor permite buscar en CurseForge
let maintenance = null; // aviso de mantenimiento del dueño, o null
// Los admins pueden entrar aunque haya mantenimiento, para probar los cambios.
const isAdminAccount = () => Boolean(state.account && state.account.admin);
const playBlocked = () => Boolean(maintenance) && !isAdminAccount();
let modSource = 'modrinth';

// Estado de un modpack: running | preparing | waiting (se prepara otro) | idle.
function phaseOf(id = selectedId) {
  if (running.has(id)) return 'running';
  if (preparingId === id) return 'preparing';
  return preparingId ? 'waiting' : 'idle';
}
// ¿Se puede tocar la carpeta de ese modpack (mods, importar, reparar)?
const isBusy = (id = selectedId) =>
  running.has(id) || preparingId === id || running.has(seatOf(id)) || (id === charPack() && seatOpening);
const anyGame = () => preparingId !== null || running.size > 0;

// ---------- Utilidades ----------

// Los avisos van en la capa superior del navegador (popover) para que se
// vean también con una ventana de diálogo abierta.
function toast(message, type = 'ok') {
  const box = $('toasts');
  const el = document.createElement('div');
  el.className = 'toast';
  el.dataset.type = type;
  el.textContent = message;
  box.append(el);
  if (box.matches(':popover-open')) box.hidePopover();
  box.showPopover();
  setTimeout(() => {
    el.remove();
    if (box.children.length === 0 && box.matches(':popover-open')) box.hidePopover();
  }, type === 'error' ? 9000 : 4500);
}

function locale() {
  return i18n.LOCALES[i18n.getLanguage()];
}

function formatSize(bytes) {
  if (bytes < 1024 ** 3) return `${Math.max(1, Math.round(bytes / 1024 / 1024))} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function formatDate(iso) {
  if (!iso) return null;
  return new Date(iso).toLocaleDateString(locale(), { day: 'numeric', month: 'short', year: 'numeric' });
}

// Los errores que cruzan desde el proceso principal llegan con un prefijo
// técnico ("Error invoking remote method..."): nos quedamos con el mensaje.
function errorText(err) {
  return String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

function setView(view) {
  document.body.dataset.view = view;
}

// Minutos jugados en texto: «12 h 05 min» o «40 min».
function formatPlaytime(seconds) {
  const minutes = Math.floor(seconds / 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? t('home.hours', { h, m: String(m).padStart(2, '0') }) : t('home.minutes', { m });
}

// Color y efectos elegidos en Ajustes.
function applyAppearance() {
  document.body.dataset.theme = state.settings.theme;
  document.body.classList.toggle('calm', state.settings.calm);
}

// ---------- Secciones ----------

const stage = document.querySelector('.stage');

function setPage(name) {
  page = name;
  stage.dataset.page = name;
  for (const button of document.querySelectorAll('.nav-btn')) {
    if (button.dataset.page === name) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  if (name === 'mods') {
    refreshMods();
    // La primera vez se enseñan los más descargados; luego se conserva lo buscado.
    if (!searchShown) runModSearch('');
  }
  if (name === 'shots') refreshShots();
}
$('pagesNav').addEventListener('click', (e) => {
  const button = e.target.closest('.nav-btn');
  if (button) setPage(button.dataset.page);
});
