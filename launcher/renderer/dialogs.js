// Interfaz del Nova Launcher · Registros, traer cosas de otro launcher, ayuda, cierre por error y ajustes.
// Se carga con <script> después de renderer/base.js (ver index.html): todos
// los archivos comparten el mismo ámbito global, en ese orden.

// ---------- Registros ----------

// Guarda el .zip de registros. Devuelve el texto del error, o '' si ha ido
// bien o se ha cancelado.
async function saveLogs(modpackId) {
  try {
    const result = await bridge.exportLogs(modpackId);
    if (result.ok) toast(t('logs.saved'));
    else if (result.reason === 'none') return t('logs.none');
    return '';
  } catch (err) {
    return errorText(err);
  }
}

// ---------- Traer cosas de otro launcher ----------

const importDialog = $('importDialog');
let importList = []; // instalaciones ofrecidas
let importFrom = null; // la elegida

function importMessage(error, result = '') {
  $('importError').textContent = error;
  $('importError').hidden = !error;
  $('importResult').textContent = result;
  $('importResult').hidden = !result;
}

function renderImportCategories() {
  const cats = importFrom ? importFrom.categories : [];
  $('importWhatBox').hidden = cats.length === 0;
  $('importCats').replaceChildren(
    ...cats.map((cat) => {
      const li = document.createElement('li');
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = cat.id;
      // Los mundos pueden ocupar mucho: se dejan sin marcar para que sea una decisión.
      box.checked = cat.id !== 'worlds';
      box.addEventListener('change', updateImportButton);
      const text = document.createElement('span');
      text.textContent = `${t(`import.cat.${cat.id}`)} (${cat.count})`;
      label.append(box, text);
      li.append(label);
      return li;
    }),
  );
  $('importWorldsNote').hidden = !(selectedId === 'normal' && cats.some((c) => c.id === 'worlds'));
  updateImportButton();
}

function updateImportButton() {
  $('importRun').disabled = !importFrom || $('importCats').querySelectorAll('input:checked').length === 0;
}

// El buscador sale cuando hay varias instalaciones entre las que elegir
// (quien usa CurseForge o Modrinth suele tener muchas).
function renderImportSources() {
  $('importNone').hidden = importList.length > 0;
  $('importFilter').hidden = importList.length < 2;
  const words = $('importFilter').value.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = importList.filter((source) => {
    const text = `${source.launcher} ${source.name} ${source.path}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  $('importNoMatch').hidden = importList.length === 0 || shown.length > 0;
  $('importSources').replaceChildren(
    ...shown.map((source) => {
      const li = document.createElement('li');
      const label = document.createElement('label');
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'importSource';
      radio.checked = source === importFrom;
      radio.addEventListener('change', () => {
        importFrom = source;
        importMessage('');
        renderImportCategories();
      });
      const text = document.createElement('span');
      const title = document.createElement('strong');
      title.textContent =
        source.launcher === 'Minecraft' && !source.name
          ? t('import.official')
          : [source.launcher, source.name].filter(Boolean).join(' · ');
      const where = document.createElement('small');
      where.textContent = source.path;
      text.append(title, where);
      label.append(radio, text);
      li.append(label);
      return li;
    }),
  );
}

async function openImport() {
  if (isBusy()) {
    toast(t('play.closeFirst'), 'error');
    return;
  }
  const modpack = modpacks.find((m) => m.id === selectedId);
  $('importTarget').textContent = modpack ? `→ ${modpack.name}` : '';
  importList = [];
  importFrom = null;
  $('importFilter').value = '';
  importMessage('');
  renderImportSources();
  renderImportCategories();
  if (dialog.open) dialog.close();
  importDialog.showModal();
  try {
    importList = await bridge.importSources(selectedId);
  } catch (err) {
    importMessage(errorText(err));
  }
  // Con una sola instalación encontrada, se da por elegida.
  if (importList.length === 1) importFrom = importList[0];
  renderImportSources();
  renderImportCategories();
}

$('importFilter').addEventListener('input', renderImportSources);
for (const button of document.querySelectorAll('[data-open-import]')) button.addEventListener('click', openImport);
$('settingsImportBtn').addEventListener('click', openImport);
$('importClose').addEventListener('click', () => importDialog.close());

$('importPick').addEventListener('click', async () => {
  let picked;
  try {
    picked = await bridge.importPick(selectedId);
  } catch (err) {
    importMessage(errorText(err));
    return;
  }
  if (!picked) return;
  if (picked.error) {
    importMessage(picked.error);
    return;
  }
  importList = [...importList.filter((s) => s.path !== picked.source.path), picked.source];
  importFrom = picked.source;
  importMessage('');
  renderImportSources();
  renderImportCategories();
});

$('importRun').addEventListener('click', async () => {
  const categories = [...$('importCats').querySelectorAll('input:checked')].map((box) => box.value);
  const button = $('importRun');
  button.disabled = true;
  button.textContent = t('import.running');
  importMessage('');
  try {
    const report = await bridge.importRun(selectedId, importFrom.path, categories);
    const totals = Object.values(report).reduce(
      (sum, r) => ({ copied: sum.copied + r.copied, skipped: sum.skipped + r.skipped }),
      { copied: 0, skipped: 0 },
    );
    const key = totals.copied === 0 ? 'import.nothing' : totals.skipped > 0 ? 'import.doneSkipped' : 'import.done';
    importMessage('', t(key, totals));
    if (page === 'shots') refreshShots();
  } catch (err) {
    importMessage(errorText(err));
  }
  button.textContent = t('import.run');
  updateImportButton();
});

// ---------- Ayuda ----------

const helpDialog = $('helpDialog');
$('helpBtn').addEventListener('click', () => {
  $('helpError').hidden = true;
  helpDialog.showModal();
});
$('helpClose').addEventListener('click', () => helpDialog.close());
$('helpSave').addEventListener('click', async () => {
  const error = await saveLogs(selectedId);
  $('helpError').textContent = error;
  $('helpError').hidden = !error;
});
for (const id of ['helpDiscord', 'crashDiscord']) $(id).addEventListener('click', () => bridge.openDiscord());

// ---------- Cierre por error ----------

const crashDialog = $('crashDialog');
let crashModpackId = null;

function showCrash(code, crash, modpackId) {
  crashModpackId = modpackId || selectedId;
  $('crashCode').textContent = t('crash.code', { code: code === null ? '—' : code });
  $('crashWhat').textContent = crash.description || t('crash.noReport');
  $('crashException').textContent = crash.exception || '';
  $('crashException').hidden = !crash.exception;
  $('crashSuspects').replaceChildren(
    ...crash.suspects.map((name) => {
      const li = document.createElement('li');
      li.textContent = name;
      return li;
    }),
  );
  $('crashSuspectsBox').hidden = crash.suspects.length === 0;
  $('crashOom').hidden = !crash.outOfMemory;
  $('crashError').hidden = true;
  $('consoleBox').open = true;
  if (!crashDialog.open) crashDialog.showModal();
}

$('crashClose').addEventListener('click', () => crashDialog.close());
$('crashSave').addEventListener('click', async () => {
  const error = await saveLogs(crashModpackId);
  $('crashError').textContent = error;
  $('crashError').hidden = !error;
});

// ---------- Ajustes ----------

const dialog = $('settingsDialog');

$('languageSelect').replaceChildren(
  ...Object.entries(i18n.NAMES).map(([code, name]) => {
    const option = document.createElement('option');
    option.value = code;
    option.textContent = name;
    return option;
  }),
);

function showSettingsError(message) {
  $('settingsError').textContent = message;
  $('settingsError').hidden = !message;
}

function openSettings() {
  const s = state.settings;
  $('memoryRange').max = String(s.maxMemoryGb);
  $('memoryAutoCheck').checked = s.memoryAuto;
  $('memoryLow').hidden = !s.lowMemory;
  $('textSizeSelect').value = String(s.textSize);
  $('themeSelect').value = s.theme;
  $('calmCheck').checked = s.calm;
  $('eventAlertsCheck').checked = s.eventAlerts;
  $('prefetchCheck').checked = s.prefetch;
  syncMemoryControls(s.memoryGb);
  $('joinServerCheck').checked = s.joinServer;
  $('javaPath').value = s.javaPath;
  $('languageSelect').value = i18n.getLanguage();
  $('backendUrl').value = s.backendConfigured ? s.backendUrl : '';
  $('packActions').hidden = document.body.dataset.view !== 'main' || modpacks.length === 0;
  showSettingsError('');
  dialog.showModal();
}

for (const button of document.querySelectorAll('[data-open-settings]')) button.addEventListener('click', openSettings);
$('settingsCancel').addEventListener('click', () => dialog.close());
// En automático el deslizador enseña lo que ha elegido el launcher y no se
// puede mover; al desmarcar la casilla se queda en ese valor para ajustarlo.
function syncMemoryControls(valueGb) {
  const auto = $('memoryAutoCheck').checked;
  const value = auto ? state.settings.recommendedMemoryGb : valueGb;
  $('memoryRange').disabled = auto;
  $('memoryRange').value = String(value);
  $('memoryOut').textContent = `${value} GB`;
}
$('memoryAutoCheck').addEventListener('change', () => syncMemoryControls(Number($('memoryRange').value)));
$('memoryRange').addEventListener('input', (e) => {
  $('memoryOut').textContent = `${e.target.value} GB`;
});
$('pickJavaBtn').addEventListener('click', async () => {
  const picked = await bridge.pickJava();
  if (picked) $('javaPath').value = picked;
});
$('openFolderBtn').addEventListener('click', () => bridge.openFolder(selectedId));
$('repairBtn').addEventListener('click', async () => {
  if (isBusy()) {
    showSettingsError(t('play.closeFirst'));
    return;
  }
  await bridge.repair(selectedId);
  dialog.close();
  toast(t('settings.repairDone'));
  loadModpacks();
});
$('resetConfigBtn').addEventListener('click', async () => {
  if (isBusy()) {
    showSettingsError(t('play.closeFirst'));
    return;
  }
  try {
    await bridge.resetConfig(selectedId);
  } catch (err) {
    showSettingsError(errorText(err));
    return;
  }
  dialog.close();
  toast(t('settings.resetConfigDone'));
});
$('logsBtn').addEventListener('click', async () => showSettingsError(await saveLogs(selectedId)));

$('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const previousUrl = state.settings.backendUrl;
  try {
    state.settings = await bridge.saveSettings({
      memoryAuto: $('memoryAutoCheck').checked,
      memoryGb: Number($('memoryRange').value),
      textSize: Number($('textSizeSelect').value),
      theme: $('themeSelect').value,
      calm: $('calmCheck').checked,
      eventAlerts: $('eventAlertsCheck').checked,
      prefetch: $('prefetchCheck').checked,
      joinServer: $('joinServerCheck').checked,
      javaPath: $('javaPath').value,
      language: $('languageSelect').value,
      backendUrl: $('backendUrl').value,
    });
  } catch (err) {
    showSettingsError(errorText(err));
    return;
  }
  dialog.close();
  applyAppearance();
  if (state.settings.language !== i18n.getLanguage()) {
    i18n.setLanguage(state.settings.language);
    applyLanguage();
  }
  if (state.settings.backendUrl !== previousUrl && document.body.dataset.view === 'main') loadModpacks();
});
