// Interfaz del Nova Launcher · Teclado, actualización del launcher y arranque.
// Se carga con <script> después de renderer/base.js (ver index.html): todos
// los archivos comparten el mismo ámbito global, en ese orden.

// ---------- Teclado ----------

// Intro en Inicio = Jugar, salvo que se esté escribiendo o haya una ventana abierta.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.repeat || document.body.dataset.view !== 'main' || page !== 'home') return;
  if (document.querySelector('dialog[open]') || stage.dataset.error) return;
  if (e.target.closest('input, textarea, select, button, summary, a')) return;
  if (phaseOf() === 'idle') $('playBtn').click();
});

// ---------- Actualización del launcher ----------

let updateVersion = null;
function renderUpdate() {
  if (updateVersion) $('updateText').textContent = t('update.text', { version: updateVersion });
  $('updateBanner').hidden = !updateVersion;
}
bridge.onUpdateReady(({ version }) => {
  updateVersion = version;
  renderUpdate();
});
$('updateBtn').addEventListener('click', () => {
  if (anyGame()) toast(t('play.closeFirst'), 'error');
  else bridge.installUpdate();
});

// ---------- Arranque ----------

(async () => {
  state = await bridge.getState();
  i18n.setLanguage(state.settings.language);
  playtime = state.playtime || {};
  for (const id of state.runningModpacks || []) running.add(id);
  applyAppearance();
  applyStaticTexts();
  setPage('home');
  renderServerStatus();
  renderPlayButton();
  selectedId = state.selectedModpack;
  if (state.account) await enterMain();
  else setView('login');
})();
