// Interfaz del Nova Launcher · Capturas de pantalla.
// Se carga con <script> después de renderer/base.js (ver index.html): todos
// los archivos comparten el mismo ámbito global, en ese orden.

// ---------- Capturas ----------

async function refreshShots() {
  const packId = selectedId;
  let shots = [];
  try {
    shots = await bridge.listScreenshots(packId);
  } catch (err) {
    toast(errorText(err), 'error');
  }
  if (packId !== selectedId) return; // se cambió de modpack mientras cargaba
  $('shotsCount').textContent = shots.length > 0 ? t('shots.count', { n: shots.length }) : '';
  $('shotsEmpty').hidden = shots.length > 0;
  $('shotsGrid').replaceChildren(
    ...shots.map((shot) => {
      const li = document.createElement('li');
      li.className = 'shot';

      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'shot-open';
      open.setAttribute('aria-label', t('shots.open', { name: shot.name }));
      const img = new Image();
      img.alt = '';
      img.loading = 'lazy';
      // La fecha de modificación va en la dirección para no enseñar una miniatura antigua.
      img.src = `nova-shot://thumb/${encodeURIComponent(packId)}/${encodeURIComponent(shot.name)}?v=${shot.mtimeMs}`;
      open.append(img);
      open.addEventListener('click', () => bridge.openScreenshot(packId, shot.name).catch(() => refreshShots()));

      const bar = document.createElement('div');
      bar.className = 'shot-bar';
      const date = document.createElement('span');
      date.textContent = new Date(shot.mtimeMs).toLocaleString(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

      const copy = document.createElement('button');
      copy.type = 'button';
      copy.textContent = t('shots.copy');
      copy.addEventListener('click', async () => {
        try {
          await bridge.copyScreenshot(packId, shot.name);
          toast(t('shots.copied'));
        } catch (err) {
          toast(errorText(err), 'error');
          refreshShots();
        }
      });

      // Borrar pide un segundo clic; la captura va a la papelera.
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'shot-delete';
      remove.textContent = t('shots.delete');
      let armed = null;
      remove.addEventListener('click', async () => {
        if (!armed) {
          remove.textContent = t('shots.confirm');
          armed = setTimeout(() => {
            armed = null;
            remove.textContent = t('shots.delete');
          }, 3000);
          return;
        }
        clearTimeout(armed);
        try {
          await bridge.deleteScreenshot(packId, shot.name);
          toast(t('shots.deleted'));
        } catch (err) {
          toast(errorText(err), 'error');
        }
        refreshShots();
      });

      bar.append(date, copy, remove);
      li.append(open, bar);
      return li;
    }),
  );
}

$('shotsRefresh').addEventListener('click', refreshShots);
$('shotsFolder').addEventListener('click', () => bridge.openScreenshotsFolder(selectedId));
