'use strict';

const { FatalError, SessionError } = require('../errors');
const { EP } = require('../config');
const {
  explainLoginFailure,
  extractToken,
  fmtDuration,
  needsLogin,
  parseJson,
  parseLoginForm,
  parsePlayerApi,
} = require('../parsers');

function createHomeTask(ctx) {
  const { getConfig, client, state, terminal, getDiscord, getScheduler } = ctx;
  let lastLogin = null;

  async function login() {
    const cfg = getConfig();
    terminal.log('Login', 'Login dengan email/password...');
    const page = await client.get(EP.login);
    if (/g-recaptcha|h-captcha|cf-turnstile/i.test(page.text)) {
      throw new FatalError('Halaman login memakai captcha. Login manual di browser, lalu pakai curl.txt atau "cookie".');
    }
    const form = parseLoginForm(page.text);
    if (form && form.livewire) {
      throw new FatalError('Form login memakai Livewire (tidak bisa dikirim sebagai form biasa). Pakai curl.txt atau "cookie" dari browser.');
    }
    if (!form || !form.userField || !form.passField) {
      throw new FatalError('Form login tidak ditemukan di halaman /login. Pakai curl.txt atau "cookie" dari browser.');
    }
    const token = extractToken(page.text);
    if (token) client.token = token;
    const body = { ...form.fields, [form.userField]: cfg.email, [form.passField]: cfg.password };
    if (token && !('_token' in body)) body._token = token;
    const target = new URL(form.action, page.url).toString();
    lastLogin = await client.request('POST', target, { form: body, referer: EP.login });
  }

  async function ensureSession() {
    const cfg = getConfig();
    let res = await client.get(EP.home);
    if (!needsLogin(res)) {
      if (client.jar.size > 0) client.saveSession();
      return;
    }
    if (client.loadedFromSession) {
      terminal.log('Login', 'Sesi di session.json kedaluwarsa, mencoba fallback config/curl.txt...', 'yellow');
      client.loadedFromSession = false;
      if (cfg.cookie && cfg.cookie !== client.cookieHeader()) {
        client.jar.clear();
        client.loadCookieString(cfg.cookie);
        res = await client.get(EP.home);
        if (!needsLogin(res)) {
          if (client.jar.size > 0) client.saveSession();
          return;
        }
      }
    }
    const hasCreds = cfg.email && cfg.password;
    if (cfg.cookie && !hasCreds) {
      throw new FatalError('Cookie tidak valid atau sudah kedaluwarsa. Salin ulang curl.txt atau cookie baru dari browser yang sedang login.');
    }
    if (!hasCreds) {
      throw new FatalError('Belum login. Isi curl.txt, "cookie", session.json, atau "email" + "password" di config.json.');
    }
    await login();
    res = await client.get(EP.home);
    if (needsLogin(res)) {
      throw new FatalError(`Login gagal (${explainLoginFailure(lastLogin)}). Cek email/password, atau pakai curl.txt / "cookie".`);
    }
    if (client.jar.size > 0) client.saveSession();
  }

  async function refreshHome() {
    const res = await client.get(EP.webApp, { referer: EP.home, accept: 'application/json' });
    const data = parseJson(res, 'Status pemain', client.base);
    if (data.loggedin !== 'true' && data.loggedin !== true) {
      throw new SessionError('Sesi berakhir (loggedin false dari /api/web-app)');
    }
    state.player = parsePlayerApi(data);
    if (!client.apiToken || !client.token) await client.refreshTokens();
    const discord = getDiscord();
    if (discord) discord.schedulePanelUpdate();
  }

  async function run() {
    const cfg = getConfig();
    await refreshHome();
    if (state.working && Date.now() - state.lastWorkLog > 60000) {
      state.lastWorkLog = Date.now();
      const left = state.workEndsAt - Date.now();
      if (left > 0) terminal.log('Status', `Profesi masih berjalan (${fmtDuration(left)} lagi).`, 'yellow');
      else state.working = false;
    }
    getScheduler().schedule('home', cfg.pollIntervalMs);
  }

  return {
    login,
    ensureSession,
    refreshHome,
    run,
  };
}

module.exports = {
  createHomeTask,
};
