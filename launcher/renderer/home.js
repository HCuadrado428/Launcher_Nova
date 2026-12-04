// Interfaz del Nova Launcher · Inicio: idioma, cuenta, servidor, novedades, modpacks y jugar.
// Se carga con <script> después de renderer/base.js (ver index.html): todos
// los archivos comparten el mismo ámbito global, en ese orden.

// ---------- Idioma ----------

// Rellena los textos fijos del HTML (data-i18n / data-i18n-attr).
function applyStaticTexts() {
  document.documentElement.lang = i18n.getLanguage();
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-attr]')) {
    for (const pair of el.dataset.i18nAttr.split('|')) {
      const [attr, key] = pair.split(':');
      el.setAttribute(attr, t(key));
    }
  }
}

// Repinta todo lo que depende del idioma.
function applyLanguage() {
  applyStaticTexts();
  if (state && state.account) renderAccount();
  renderServerStatus();
  if (modpacks.length > 0) renderModpacks();
  renderInfo();
  if (page === 'mods') refreshMods();
  if (page === 'shots') refreshShots();
  renderPlayButton();
  renderUpdate();
}

// ---------- Cuenta ----------

function renderAccount() {
  const account = state.account;
  if (!account) return;
  $('accountName').textContent = account.username;
  $('accountType').textContent = t(account.type === 'microsoft' ? 'account.microsoft' : 'account.offline');
  $('adminBadge').hidden = !account.admin;

  const avatar = $('avatar');
  if (avatar.dataset.user === account.username) return;
  avatar.dataset.user = account.username;
  avatar.textContent = account.username[0].toUpperCase();
  if (account.type === 'microsoft' && account.uuid) {
    const img = new Image();
    img.alt = '';
    img.onload = () => {
      if (avatar.dataset.user === account.username) avatar.replaceChildren(img);
    };
    img.src = `https://mc-heads.net/avatar/${encodeURIComponent(account.uuid)}/80`;
  }
}

async function enterMain() {
  setView('main');
  renderAccount();
  $('versionLabel').textContent = `v${state.version}`;
  $('copyIpBtn').textContent = state.serverAddress;
  refreshServerStatus();
  await loadModpacks();
}

function showLoginError(message) {
  $('loginError').textContent = message || '';
  $('loginError').hidden = !message;
}

async function handleLogin(result) {
  if (!result.ok) {
    if (!result.cancelled) showLoginError(result.message);
    return;
  }
  showLoginError('');
  state.account = result.account;
  await enterMain();
}

$('msLoginBtn').addEventListener('click', async () => {
  const button = $('msLoginBtn');
  button.disabled = true;
  button.textContent = t('login.microsoftOpening');
  try {
    await handleLogin(await bridge.loginMicrosoft());
  } catch (err) {
    showLoginError(errorText(err));
  } finally {
    button.disabled = false;
    button.textContent = t('login.microsoft');
  }
});

$('offlineForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const button = $('offlineLoginBtn');
  button.disabled = true;
  try {
    await handleLogin(await bridge.loginOffline($('offlineNick').value));
  } catch (err) {
    showLoginError(errorText(err));
  } finally {
    button.disabled = false;
  }
});

$('logoutBtn').addEventListener('click', async () => {
  if (anyGame()) {
    toast(t('play.closeFirst'), 'error');
    return;
  }
  await bridge.logout();
  state.account = null;
  modpacks = [];
  delete $('avatar').dataset.user;
  setView('login');
});

// ---------- Servidor ----------

function renderServerStatus() {
  const box = $('serverBox');
  if (serverStatus === undefined) {
    box.dataset.state = 'unknown';
    $('serverText').textContent = t('server.checking');
  } else if (!serverStatus) {
    box.dataset.state = 'unknown';
    $('serverText').textContent = t('server.noData');
  } else if (serverStatus.online) {
    box.dataset.state = 'online';
    $('serverText').textContent =
      serverStatus.players === null
        ? t('server.online')
        : t('server.onlineCount', { online: serverStatus.players, max: serverStatus.max });
  } else {
    box.dataset.state = 'offline';
    $('serverText').textContent = t('server.offline');
  }
}

// Cabezas de quienes están jugando ahora, si el servidor da sus nombres.
const MAX_ONLINE_SHOWN = 8;
function renderOnline() {
  const names = (serverStatus && serverStatus.online && serverStatus.names) || [];
  const list = $('onlineList');
  list.replaceChildren(
    ...names.slice(0, MAX_ONLINE_SHOWN).map((name) => {
      const li = document.createElement('li');
      const img = new Image(20, 20);
      img.alt = '';
      img.loading = 'lazy';
      // Si la cabeza no carga, se queda solo el nombre.
      img.onerror = () => img.remove();
      img.src = `https://mc-heads.net/avatar/${encodeURIComponent(name)}/40`;
      li.append(img, name);
      return li;
    }),
  );
  if (names.length > MAX_ONLINE_SHOWN) {
    const more = document.createElement('li');
    more.className = 'online-more';
    more.textContent = t('online.more', { n: names.length - MAX_ONLINE_SHOWN });
    list.append(more);
  }
  return names.length > 0;
}

async function refreshServerStatus() {
  serverStatus = await bridge.serverStatus().catch(() => null);
  renderServerStatus();
  renderInfo();
}
setInterval(() => {
  if (document.body.dataset.view === 'main' && !document.hidden) refreshServerStatus();
}, SERVER_REFRESH_MS);

$('copyIpBtn').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(state.serverAddress);
    toast(t('server.ipCopied'));
  } catch {
    toast(state.serverAddress);
  }
});

$('webBtn').addEventListener('click', () => bridge.openWeb());

// ---------- Novedades y evento ----------

// Cuenta atrás del próximo evento: "2 d 03 h 15 min" y, el último día, con
// segundos. Durante el evento dice que ya ha llegado la hora; después se quita.
function renderEvent() {
  const card = $('eventCard');
  if (!serverEvent) {
    card.hidden = true;
    return false;
  }
  const start = new Date(serverEvent.start).getTime();
  const end = start + (serverEvent.hours || 3) * 3_600_000;
  const now = Date.now();
  if (Number.isNaN(start) || now >= end) {
    card.hidden = true;
    return false;
  }
  $('eventName').textContent = serverEvent.name;
  if (now >= start) {
    $('eventCountdown').textContent = t('event.now');
  } else {
    const total = Math.floor((start - now) / 1000);
    const pad = (n) => String(n).padStart(2, '0');
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    $('eventCountdown').textContent =
      days > 0 ? `${days} d ${pad(hours)} h ${pad(minutes)} min` : `${pad(hours)} h ${pad(minutes)} min ${pad(total % 60)} s`;
  }
  $('eventLocal').textContent = t('event.local', {
    local: new Date(start).toLocaleString(locale(), { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
  });
  card.hidden = false;
  return true;
}

function renderInfo() {
  const hasEvent = renderEvent();
  const hasOnline = renderOnline();
  $('onlineCard').hidden = !hasOnline;
  const hasNews = Boolean(news && news.text);
  $('newsCard').hidden = !hasNews;
  if (hasNews) {
    $('newsText').textContent = news.text;
    $('newsDate').textContent = formatDate(news.updatedAt) || '';
  }
  $('infoBox').hidden = !(hasEvent || hasNews || hasOnline);
}
setInterval(() => {
  if (serverEvent && document.body.dataset.view === 'main' && !document.hidden) renderEvent();
}, 1000);

// ---------- Frase del servidor ----------

// Una frase al azar de las que el dueño escribe en el panel, al lado del
// título como las amarillas de Minecraft. Al pulsarla sale otra distinta.
let phraseIndex = -1;
function renderSplash(next = false) {
  const splash = $('splash');
  if (phrases.length === 0) {
    splash.hidden = true;
    return;
  }
  if (next || phraseIndex < 0 || phraseIndex >= phrases.length) {
    let pick = Math.floor(Math.random() * phrases.length);
    if (phrases.length > 1 && pick === phraseIndex) pick = (pick + 1) % phrases.length;
    phraseIndex = pick;
  }
  splash.textContent = phrases[phraseIndex];
  splash.hidden = false;
}
$('splash').addEventListener('click', () => renderSplash(true));

// ---------- Modpacks ----------

function showStageError(title, text) {
  stage.dataset.error = 'true';
  $('packTabs').replaceChildren();
  $('stageEmpty').hidden = false;
  $('emptyTitle').textContent = title;
  $('emptyText').textContent = text;
}

async function loadModpacks() {
  if (!state.settings.backendConfigured) {
    modpacks = [];
    showStageError(t('stage.noBackend.title'), t('stage.noBackend.text'));
    return;
  }
  try {
    const data = await bridge.getModpacks();
    if (data.banned) {
      modpacks = [];
      const until = data.banned.until
        ? t('ban.until', { date: new Date(data.banned.until).toLocaleString(locale(), { dateStyle: 'long', timeStyle: 'short' }) })
        : t('ban.forever');
      const reason = data.banned.reason ? ` ${t('ban.reason', { reason: data.banned.reason })}` : '';
      showStageError(t('ban.title'), `${until}${reason}`);
      return;
    }
    modpacks = data.modpacks;
    news = data.news;
    serverEvent = data.event;
    hasDiscord = Boolean(data.hasDiscord);
    maintenance = data.maintenance || null;
    hasCurseforge = data.curseforge === true;
    renderModSources();
    phrases = data.phrases || [];
    $('helpDiscord').hidden = !hasDiscord;
    $('crashDiscord').hidden = !hasDiscord;
    state.account = data.account;
    renderAccount();
  } catch (err) {
    modpacks = [];
    showStageError(t('stage.lost.title'), errorText(err));
    return;
  }
  if (!modpacks.some((m) => m.id === selectedId)) selectedId = 'normal';
  $('stageEmpty').hidden = true;
  delete stage.dataset.error;
  renderModpacks();
  renderInfo();
  renderSplash();
  loadCharacters();
}

function renderModpacks() {
  // Las pestañas solo salen si hay más de un modpack (cuentas admin).
  const tabs = $('packTabs');
  if (modpacks.length > 1) {
    tabs.replaceChildren(
      ...modpacks.map((modpack) => {
        const tab = document.createElement('button');
        tab.type = 'button';
        tab.className = 'tab';
        tab.dataset.pack = modpack.id;
        tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-selected', String(modpack.id === selectedId));
        const name = document.createElement('strong');
        name.textContent = modpack.name;
        const meta = document.createElement('span');
        meta.textContent = running.has(modpack.id) ? t('pack.running') : t('pack.mods', { n: modpack.modCount });
        tab.classList.toggle('is-running', running.has(modpack.id));
        tab.append(name, meta);
        return tab;
      }),
    );
  } else {
    tabs.replaceChildren();
  }

  const modpack = modpacks.find((m) => m.id === selectedId);
  if (!modpack) return;
  document.querySelector('.stage').dataset.pack = modpack.id;
  renderCharBox();
  $('packTag').textContent = t(i18n.LANGUAGES.es[`pack.tag.${modpack.id}`] ? `pack.tag.${modpack.id}` : 'pack.tag.other');
  $('packTitle').textContent = modpack.name;
  $('packDesc').textContent = modpack.description;
  $('modsPack').textContent = modpack.name;

  const played = playtime[modpack.id];
  if (played && played.seconds >= 60) {
    const last = formatDate(played.lastPlayed);
    $('playtime').textContent =
      t('home.playtime', { time: formatPlaytime(played.seconds) }) + (last ? ` · ${t('home.lastPlayed', { date: last })}` : '');
  } else {
    $('playtime').textContent = t('home.neverPlayed');
  }

  const chips = [
    `Minecraft ${modpack.mcVersion}`,
    `${modpack.loader === 'fabric' ? 'Fabric' : 'Forge'}${modpack.loaderVersion ? ` ${modpack.loaderVersion}` : ''}`,
    t('pack.mods', { n: modpack.modCount }),
  ];
  if (modpack.totalSize > 0) chips.push(formatSize(modpack.totalSize));
  const updated = formatDate(modpack.updatedAt);
  if (updated) chips.push(t('pack.updatedOn', { date: updated }));
  $('packChips').replaceChildren(
    ...chips.map((text) => {
      const li = document.createElement('li');
      li.textContent = text;
      return li;
    }),
  );

  const notes = modpack.notes && modpack.notes.text ? modpack.notes : null;
  $('packNotes').hidden = !notes;
  if (notes) {
    const date = formatDate(notes.updatedAt);
    $('packNotesTitle').textContent = date ? t('pack.notesOn', { date }) : t('pack.notes');
    $('packNotesText').textContent = notes.text;
  }

  const stateEl = $('packState');
  if (modpack.modCount === 0) {
    stateEl.dataset.status = '';
    stateEl.textContent = t('pack.empty');
  } else {
    stateEl.dataset.status = modpack.status;
    stateEl.textContent = t(`pack.status.${modpack.status}`);
  }
  renderPlayButton();
}

$('packTabs').addEventListener('click', (e) => {
  const tab = e.target.closest('.tab');
  if (!tab) return;
  selectedId = tab.dataset.pack;
  bridge.selectModpack(selectedId);
  renderModpacks();
  // Los resultados dependen del modpack (qué trae y qué tiene instalado).
  searchShown = false;
  $('modSearchResults').replaceChildren();
  if (page === 'mods') setPage('mods');
  if (page === 'shots') refreshShots();
});

$('retryBtn').addEventListener('click', loadModpacks);

// Al volver a la ventana se mira si el dueño ha actualizado algún modpack (o
// si la cuenta ha pasado a ser admin).
let lastFocusRefresh = 0;
window.addEventListener('focus', () => {
  if (document.body.dataset.view !== 'main' || preparingId || !state.settings.backendConfigured) return;
  if (Date.now() - lastFocusRefresh < 20_000) return;
  lastFocusRefresh = Date.now();
  loadModpacks();
});

// ---------- Jugar ----------

// Pinta el botón, el progreso y la consola del modpack seleccionado.
function renderPlayButton() {
  const button = $('playBtn');
  const modpack = modpacks.find((m) => m.id === selectedId);
  const phase = phaseOf();
  if (phase === 'running') {
    button.textContent = t('play.close');
    button.disabled = false;
  } else if (phase === 'preparing') {
    button.textContent = t('play.preparing');
    button.disabled = true;
  } else {
    const ready = modpack && (modpack.status === 'ready' || modpack.status === 'downloaded');
    button.textContent = t(ready ? 'play.play' : 'play.install');
    // Mientras se prepara el otro modpack, este espera su turno.
    button.disabled = !modpack || phase === 'waiting' || playBlocked();
  }
  const banner = $('maintBanner');
  banner.hidden = !maintenance;
  if (maintenance) banner.textContent = `${t(isAdminAccount() ? 'maint.admin' : 'maint.title')} ${maintenance}`;

  $('progressHint').hidden = !(phase === 'preparing' && firstInstall);
  if (phase === 'running') {
    const as = runningAs[selectedId];
    setProgress(as ? `${t('char.runningAs', { name: as })} ${t('play.running')}` : t('play.running'), 100);
  } else if (phase === 'preparing') {
    if (lastProgress) setProgress(lastProgress.label, lastProgress.percent, lastProgress.step, lastProgress.total);
    else setProgress(t('play.preparingLabel'), null);
  } else {
    $('progressBox').hidden = true;
  }
  renderCharBox();
  renderConsole(true);
}

// step/total: «Paso 2 de 5» delante del texto (se omite si no hay paso).
function setProgress(label, percent, step, total) {
  $('progressBox').hidden = false;
  $('progressStep').textContent = step ? `${t('prog.step', { n: step, total })} · ` : '';
  $('progressLabel').textContent = label;
  const bar = $('progressBar');
  const known = typeof percent === 'number';
  bar.classList.toggle('indeterminate', !known);
  $('progressFill').style.width = known ? `${percent}%` : '';
  if (known) bar.setAttribute('aria-valuenow', String(percent));
  else bar.removeAttribute('aria-valuenow');
}

function renderConsole(toBottom = false) {
  const pre = $('consoleLog');
  const atBottom = toBottom || pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
  pre.textContent = (logs[selectedId] || []).join('\n');
  if (atBottom) pre.scrollTop = pre.scrollHeight;
}

function addLog({ modpackId, line }) {
  if (!logs[modpackId]) logs[modpackId] = [];
  const lines = logs[modpackId];
  lines.push(line.replace(/\s+$/, ''));
  if (lines.length > MAX_LOG_LINES) lines.splice(0, lines.length - MAX_LOG_LINES);
  if (modpackId === selectedId) renderConsole();
}

$('playBtn').addEventListener('click', async () => {
  const id = selectedId;
  if (phaseOf(id) === 'running') {
    bridge.stopGame(id);
    return;
  }
  if (phaseOf(id) !== 'idle') return;
  if (running.has(seatOf(id)) || (id === charPack() && seatOpening)) {
    toast(t('char.closeSecond'), 'error');
    return;
  }
  preparingId = id;
  lastProgress = null;
  // La primera instalación es larga: se avisa para que nadie piense que se ha colgado.
  const current = modpacks.find((m) => m.id === id);
  firstInstall = Boolean(current && current.status === 'not-installed');
  logs[id] = [];
  renderPlayButton();

  let result;
  try {
    result = await bridge.play(id);
  } catch (err) {
    result = { ok: false, message: errorText(err) };
  }
  // Si ha ido bien, «game-started» ya ha dejado el modpack como abierto.
  if (preparingId === id) preparingId = null;
  if (!result.ok) {
    toast(result.message, 'error');
    // Recargar la lista: si se ha perdido el acceso al modpack, desaparece.
    await loadModpacks();
  }
  renderPlayButton();
});

bridge.onPlayProgress((progress) => {
  if (progress.modpackId !== preparingId) return;
  lastProgress = progress;
  if (progress.modpackId === selectedId) setProgress(progress.label, progress.percent, progress.step, progress.total);
});

bridge.onGameStarted(({ id, character }) => {
  running.add(id);
  runningAs[id] = character ? charName(character) : null;
  if (preparingId === id) preparingId = null;
  renderPlayButton();
  loadModpacks();
});

bridge.onGameClosed(({ code, crash, modpackId, playtime: updated }) => {
  running.delete(modpackId);
  delete runningAs[modpackId];
  if (updated) playtime = updated;
  if (modpacks.length > 0) renderModpacks();
  if (page === 'shots') refreshShots();
  renderPlayButton();
  // Los registros de la segunda ventana están con los del modpack de admins.
  if (crash) showCrash(code, crash, isSeat(modpackId) ? modpackId.slice(0, -2) : modpackId);
});

bridge.onGameLog(addLog);

// Al actualizar el modpack se cuenta qué ha cambiado: un aviso con el resumen
// y la lista en la consola.
// La descarga previa ha terminado: el modpack sale como listo para jugar.
bridge.onModpackPrefetched(({ id, versionHash }) => {
  const modpack = modpacks.find((m) => m.id === id);
  if (!modpack || modpack.status !== 'update' || modpack.versionHash !== versionHash) return;
  modpack.status = 'downloaded';
  renderModpacks();
});

bridge.onModpackSynced(({ id, changes }) => {
  if (!changes) return;
  const { added, updated, removed } = changes;
  if (added.length + updated.length + removed.length === 0) return;
  toast(t('pack.syncedSummary', { added: added.length, updated: updated.length, removed: removed.length }));
  for (const name of added) addLog({ modpackId: id, line: `+ ${name}` });
  for (const name of updated) addLog({ modpackId: id, line: `~ ${name}` });
  for (const name of removed) addLog({ modpackId: id, line: `- ${name}` });
});
