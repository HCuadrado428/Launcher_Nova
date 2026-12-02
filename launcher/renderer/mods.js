// Interfaz del Nova Launcher · Mods del jugador y buscador de Modrinth/CurseForge.
// Se carga con <script> después de renderer/base.js (ver index.html): todos
// los archivos comparten el mismo ámbito global, en ese orden.

// ---------- Mods del jugador ----------

function showModsError(message) {
  $('modsError').textContent = message;
  $('modsError').hidden = !message;
}

// title: lo que se lee como nombre. detail: línea pequeña debajo (opcional).
function modRow(title, size, detail = '') {
  const li = document.createElement('li');
  const name = document.createElement('span');
  name.className = 'mod-name';
  name.textContent = title;
  if (detail) {
    const small = document.createElement('small');
    small.textContent = detail;
    name.append(small);
  }
  const sizeEl = document.createElement('span');
  sizeEl.className = 'mod-size';
  sizeEl.textContent = formatSize(size);
  return { li, name, sizeEl };
}

async function refreshMods() {
  let view;
  try {
    view = await bridge.getMods(selectedId);
  } catch (err) {
    showModsError(errorText(err));
    return;
  }
  showModsError('');

  $('optionalList').replaceChildren(
    ...view.optional.map((mod) => {
      // Con nombre puesto por el dueño se enseña ese y su descripción; si no,
      // el nombre del archivo.
      const { li, name, sizeEl } = modRow(mod.label || mod.filename, mod.size, mod.label ? mod.description : '');
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = mod.enabled;
      box.addEventListener('change', async () => {
        if (isBusy()) {
          box.checked = !box.checked;
          showModsError(t('mods.closeFirst'));
          return;
        }
        await bridge.setModEnabled(selectedId, mod.key, box.checked);
        loadModpacks();
      });
      label.append(box, name);
      li.append(label, sizeEl);
      return li;
    }),
  );
  $('optionalEmpty').hidden = view.optional.length > 0;

  const ownRows = new Map(); // archivo -> { li, name, remove }
  $('ownList').replaceChildren(
    ...view.own.map((mod) => {
      const { li, name, sizeEl } = modRow(mod.title || mod.filename, mod.size, mod.title ? mod.filename : '');
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'remove-btn';
      remove.textContent = t('mods.remove');
      remove.setAttribute('aria-label', t('mods.removeLabel', { name: mod.title || mod.filename }));
      remove.addEventListener('click', async () => {
        remove.disabled = true;
        let error = '';
        try {
          await bridge.removeOwnMod(selectedId, mod.filename);
        } catch (err) {
          error = errorText(err);
        }
        await refreshMods();
        if (error) showModsError(error);
        else if (searchShown) runModSearch(searchQuery);
      });
      li.append(name, sizeEl, remove);
      ownRows.set(mod.filename, { li, name, remove, title: mod.title || mod.filename });
      return li;
    }),
  );
  $('ownEmpty').hidden = view.own.length > 0;
  if (ownRows.size > 0) markOwnUpdates(selectedId, ownRows);
}

// Después de pintar la lista se pregunta (sin hacer esperar) qué mods propios
// tienen versión nueva o ya no valen para la versión del modpack.
async function markOwnUpdates(packId, rows) {
  let status = {};
  try {
    status = await bridge.checkOwnUpdates(packId);
  } catch {
    return;
  }
  if (packId !== selectedId) return;
  for (const [filename, state] of Object.entries(status)) {
    const row = rows.get(filename);
    if (!row || !row.li.isConnected) continue;
    if (state === 'incompatible') {
      const warn = document.createElement('small');
      warn.className = 'mod-warn';
      warn.textContent = t('mods.incompatible');
      row.name.append(warn);
    } else if (state === 'update') {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'remove-btn';
      button.textContent = t('mods.update');
      button.addEventListener('click', async () => {
        if (isBusy()) {
          showModsError(t('mods.closeFirst'));
          return;
        }
        button.disabled = true;
        button.textContent = t('mods.updating');
        try {
          await bridge.updateOwnMod(packId, filename);
          toast(t('mods.updated', { title: row.title }));
        } catch (err) {
          toast(errorText(err), 'error');
        }
        refreshMods();
      });
      row.li.insertBefore(button, row.remove);
    }
  }
}

$('modsFolderBtn').addEventListener('click', () => bridge.openFolder(selectedId));
$('addModsBtn').addEventListener('click', async () => {
  let message = '';
  try {
    const result = await bridge.addOwnMods(selectedId);
    if (result.skipped.length > 0) message = t('mods.skipped', { names: result.skipped.join(', ') });
  } catch (err) {
    message = errorText(err);
  }
  await refreshMods();
  if (message) showModsError(message);
});

// ---------- Buscar mods en Modrinth ----------

let searchShown = false; // ya hay resultados pintados para este modpack
let searchQuery = '';
let searchToken = 0;

async function runModSearch(query) {
  const packId = selectedId;
  const token = ++searchToken;
  searchQuery = query;
  $('modSearchStatus').textContent = t('mods.search.searching');
  let results;
  try {
    results = await bridge.searchMods(packId, query, modSource);
  } catch (err) {
    if (token !== searchToken) return;
    $('modSearchStatus').textContent = errorText(err);
    $('modSearchResults').replaceChildren();
    return;
  }
  if (token !== searchToken || packId !== selectedId) return; // llegó una búsqueda más nueva
  searchShown = true;
  $('modSearchStatus').textContent = results.length === 0 ? t('mods.search.empty') : query ? '' : t('mods.search.popular');
  $('modSearchResults').replaceChildren(
    ...results.map((mod) => {
      const li = document.createElement('li');
      const icon = document.createElement('div');
      icon.className = 'result-icon';
      if (mod.iconUrl) {
        const img = new Image(40, 40);
        img.alt = '';
        img.loading = 'lazy';
        img.onerror = () => img.remove();
        img.src = mod.iconUrl;
        icon.append(img);
      }
      const text = document.createElement('div');
      text.className = 'result-text';
      const title = document.createElement('strong');
      title.textContent = mod.title;
      const description = document.createElement('span');
      description.textContent = mod.description;
      const downloads = document.createElement('small');
      downloads.textContent = t('mods.search.downloads', { n: mod.downloads.toLocaleString(locale()) });
      text.append(title, description, downloads);

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn';
      if (mod.blocked) {
        button.disabled = true;
        button.textContent = t('mods.search.cfBlocked');
      } else if (mod.inPack || mod.installed) {
        button.disabled = true;
        button.textContent = t(mod.inPack ? 'mods.search.inPack' : 'mods.search.installed');
      } else {
        button.textContent = t('mods.search.install');
        button.addEventListener('click', async () => {
          button.disabled = true;
          button.textContent = t('mods.search.installing');
          try {
            const installed = await bridge.installMod(packId, mod.id, mod.title);
            button.textContent = t('mods.search.installed');
            toast(
              installed.length > 1
                ? t('mods.search.doneDeps', { title: mod.title, n: installed.length - 1 })
                : t('mods.search.done', { title: mod.title }),
            );
            refreshMods();
          } catch (err) {
            button.disabled = false;
            button.textContent = t('mods.search.install');
            toast(errorText(err), 'error');
          }
        });
      }
      li.append(icon, text, button);
      return li;
    }),
  );
}

// Modrinth o CurseForge. CurseForge solo sale si el servidor tiene su clave.
function renderModSources() {
  if (!hasCurseforge) modSource = 'modrinth';
  $('modSources').hidden = !hasCurseforge;
  $('modSearchCfHint').hidden = modSource !== 'curseforge';
  for (const button of $('modSources').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.source === modSource));
  }
}

$('modSources').addEventListener('click', (e) => {
  const button = e.target.closest('button[data-source]');
  if (!button || button.dataset.source === modSource) return;
  modSource = button.dataset.source;
  renderModSources();
  runModSearch($('modSearchInput').value.trim());
});

$('modSearchForm').addEventListener('submit', (e) => {
  e.preventDefault();
  runModSearch($('modSearchInput').value.trim());
});
