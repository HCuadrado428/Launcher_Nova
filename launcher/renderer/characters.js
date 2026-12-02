// Interfaz del Nova Launcher · Personajes y segunda ventana.
// Se carga con <script> después de renderer/base.js (ver index.html): todos
// los archivos comparten el mismo ámbito global, en ese orden.

// ---------- Personajes (modpack de admins) ----------

// Nicks sin premium de un admin. Se elige uno en «Jugar como» y el juego se
// abre con ese nick y con su modelo de CPM ya puesto.
const charDialog = $('charDialog');

function charName(nick) {
  const character = chars.characters.find((c) => c.nick === nick);
  return character && character.label ? `${character.label} (${nick})` : nick;
}

async function loadCharacters() {
  try {
    chars = await bridge.getCharacters();
  } catch {
    chars = { available: false, pack: null, limit: 0, characters: [], selected: null, models: [] };
  }
  renderCharBox();
}

const modelOf = (file) => chars.models.find((model) => model.file === file) || null;
// Nombre que se enseña de un modelo: el que lleva dentro, o el del archivo.
const modelLabel = (model) => model.name || model.file.replace(/\.cpmmodel$/, '');

function setIcon(img, file) {
  const model = file ? modelOf(file) : null;
  img.hidden = !(model && model.icon);
  if (model && model.icon) img.src = model.icon;
  else img.removeAttribute('src');
}

function charOption(value, text) {
  const el = document.createElement('option');
  el.value = value;
  el.textContent = text;
  return el;
}

function renderCharBox() {
  const box = $('charBox');
  box.hidden = !(chars.available && selectedId === chars.pack);
  renderSeatBox();
  if (box.hidden) return;
  const select = $('charSelect');
  select.replaceChildren(
    charOption('', t('char.me', { name: state.account ? state.account.username : '' })),
    ...chars.characters.map((c) => charOption(c.nick, charName(c.nick))),
  );
  select.value = chars.selected || '';
  const current = chars.characters.find((c) => c.nick === chars.selected);
  setIcon($('charIcon'), current ? current.model : null);
  // Con el juego abierto o preparándose ya no se cambia con quién se entra.
  select.disabled = isBusy(chars.pack);
  $('charManage').disabled = isBusy(chars.pack);
}

// Segunda ventana: solo con el modpack de admins ya abierto y algún personaje
// que no sea el que está dentro en la primera.
function renderSeatBox() {
  const box = $('seatBox');
  const pack = charPack();
  const seat = seatOf(pack);
  const open = running.has(seat);
  const first = chars.characters.find((c) => charName(c.nick) === runningAs[pack]);
  const free = chars.characters.filter((c) => c !== first);
  box.hidden = !(pack && selectedId === pack && (open || seatOpening || (running.has(pack) && free.length > 0)));
  if (box.hidden) return;
  const select = $('seatSelect');
  const button = $('seatBtn');
  select.hidden = open;
  $('seatRunning').hidden = !open;
  if (open) {
    $('seatRunning').textContent = runningAs[seat] || '';
    button.textContent = t('char.secondClose');
    button.disabled = false;
    return;
  }
  const previous = select.value;
  select.replaceChildren(...free.map((c) => charOption(c.nick, charName(c.nick))));
  if (free.some((c) => c.nick === previous)) select.value = previous;
  select.disabled = seatOpening;
  button.textContent = t(seatOpening ? 'char.secondOpening' : 'char.secondOpen');
  // Mientras se prepara otro modpack hay que esperar, como con el botón de jugar.
  button.disabled = seatOpening || preparingId !== null || free.length === 0;
}

$('seatBtn').addEventListener('click', async () => {
  if (running.has(seatOf(charPack()))) {
    bridge.stopGame(seatOf(charPack()));
    return;
  }
  const nick = $('seatSelect').value;
  if (!nick || seatOpening) return;
  seatOpening = true;
  renderPlayButton();
  let result;
  try {
    result = await bridge.playSecond(nick);
  } catch (err) {
    result = { ok: false, message: errorText(err) };
  }
  seatOpening = false;
  if (!result.ok) toast(result.message, 'error');
  renderPlayButton();
});

$('charSelect').addEventListener('change', async (event) => {
  try {
    chars = await bridge.selectCharacter(event.target.value || null);
  } catch (err) {
    toast(errorText(err), 'error');
  }
  renderCharBox();
});

function charMessage(text) {
  $('charError').textContent = text;
  $('charError').hidden = !text;
}

function renderCharRows() {
  $('charEmpty').hidden = charDraft.length > 0;
  // No se pueden añadir más de los que permite la cuenta.
  $('charAdd').disabled = charDraft.length >= chars.limit;
  $('charRows').replaceChildren(
    ...charDraft.map((character, index) => {
      const li = document.createElement('li');
      const field = (key, labelKey, attrs) => {
        const input = document.createElement('input');
        input.type = 'text';
        input.spellcheck = false;
        input.value = character[key] || '';
        input.placeholder = t(labelKey);
        input.setAttribute('aria-label', t(labelKey));
        Object.assign(input, attrs);
        input.addEventListener('input', () => {
          character[key] = input.value;
        });
        return input;
      };
      const icon = new Image(40, 40);
      icon.className = 'char-icon';
      icon.alt = '';
      setIcon(icon, character.model);
      const model = document.createElement('select');
      model.setAttribute('aria-label', t('char.model'));
      const option = (value, text) => {
        const el = document.createElement('option');
        el.value = value;
        el.textContent = text;
        model.append(el);
      };
      option('', t('char.noModel'));
      for (const item of chars.models) option(item.file, modelLabel(item));
      // Un modelo guardado que ya no está en la carpeta se sigue enseñando, avisando.
      if (character.model && !modelOf(character.model)) {
        option(character.model, t('char.modelGone', { model: character.model.replace(/\.cpmmodel$/, '') }));
      }
      model.value = character.model || '';
      model.addEventListener('change', () => {
        character.model = model.value || null;
        setIcon(icon, character.model);
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'btn';
      remove.textContent = t('char.remove');
      remove.addEventListener('click', () => {
        charDraft.splice(index, 1);
        renderCharRows();
      });
      const slot = document.createElement('span');
      slot.className = 'char-icon-slot';
      slot.append(icon);
      li.append(slot, field('label', 'char.label', { maxLength: 40 }), field('nick', 'char.nick', { maxLength: 16 }), model, remove);
      return li;
    }),
  );
}

$('charManage').addEventListener('click', async () => {
  if (isBusy(chars.pack)) {
    toast(t('char.closeFirst'), 'error');
    return;
  }
  await loadCharacters(); // por si han cambiado los modelos de la carpeta
  charDraft = chars.characters.map((c) => ({ ...c }));
  charMessage('');
  renderCharRows();
  charDialog.showModal();
});

$('charAdd').addEventListener('click', () => {
  charDraft.push({ nick: '', label: '', model: null });
  renderCharRows();
  const inputs = $('charRows').querySelectorAll('li:last-child input');
  if (inputs[0]) inputs[0].focus();
});

$('charClose').addEventListener('click', () => charDialog.close());

$('charSave').addEventListener('click', async () => {
  charMessage('');
  $('charSave').disabled = true;
  try {
    chars = await bridge.saveCharacters(charDraft);
    charDialog.close();
    toast(t('char.saved'));
  } catch (err) {
    charMessage(errorText(err));
  } finally {
    $('charSave').disabled = false;
    renderCharBox();
  }
});
