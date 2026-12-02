const { Auth } = require('msmc');
const { loadConfig, saveConfig } = require('./config');
const { DEFAULT_BACKEND_URL } = require('./constants');
const api = require('./api');
const { t } = require('../i18n');

// Sesión del jugador: los tokens de Microsoft (con su renovación) y la sesión
// con el backend del launcher. Todo se guarda en la config (cifrada).

// El token de Minecraft dura 24 h; pasado este tiempo se renueva antes de jugar.
const MS_TOKEN_MAX_AGE_MS = 12 * 60 * 60 * 1000;

function backendUrl() {
  return api.cleanBaseUrl(loadConfig().backendUrl || DEFAULT_BACKEND_URL);
}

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

module.exports = { backendUrl, microsoftTokens, refreshMicrosoft, backendLogin, withSession };
