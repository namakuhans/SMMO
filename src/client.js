'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ChallengeError, RateLimitError, SessionError } = require('./errors');
const { EP } = require('./config');
const { extractToken, extractApiToken, extractVerifyUrl, looksLikeChallenge, needsLogin } = require('./parsers');
const { getSessionPath, parseSessionData } = require('./session');

class SimpleMMOClient {
  constructor(config, opts = {}) {
    this.cfg = config;
    this.configPath = opts.configPath || path.join(process.cwd(), 'config.json');
    this.log = opts.log || (() => {});
    this.base = config.baseUrl.replace(/\/+$/, '');
    this.jar = new Map();
    this.token = null;
    this.apiToken = null;
    this.requests = 0;
    this.loadedFromSession = false;
    this.sessionSavedAt = null;
    if (config.cookie) this.loadCookieString(config.cookie);
  }

  loadCookieString(str) {
    for (const part of String(str || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) this.jar.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
  }

  loadCookieMap(map) {
    for (const [k, v] of Object.entries(map || {})) {
      const name = String(k).trim();
      if (name && v !== undefined && v !== null) this.jar.set(name, String(v));
    }
  }

  cookieHeader() {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  getSessionInfo() {
    const p = getSessionPath(this.cfg, this.configPath);
    let exists = false;
    let savedAt = this.sessionSavedAt;
    if (p && fs.existsSync(p)) {
      exists = true;
      if (!savedAt) {
        try {
          savedAt = new Date(fs.statSync(p).mtimeMs).toISOString();
        } catch (e) {
          /* abaikan */
        }
      }
    }
    return {
      exists,
      path: p || '',
      cookieCount: this.jar.size,
      savedAt: savedAt || null,
    };
  }

  saveSession(throwOnError = false) {
    const p = getSessionPath(this.cfg, this.configPath);
    if (!p || this.jar.size === 0) return false;
    const savedAt = new Date().toISOString();
    const payload =
      JSON.stringify(
        {
          version: 1,
          savedAt,
          baseUrl: this.base,
          userAgent: this.cfg.userAgent,
          cookies: Object.fromEntries(this.jar),
        },
        null,
        2
      ) + '\n';
    const tmp = `${p}.tmp.${process.pid}`;
    try {
      fs.writeFileSync(tmp, payload, { mode: 0o600 });
      fs.renameSync(tmp, p);
      try {
        fs.chmodSync(p, 0o600);
      } catch (e) {
        /* abaikan di filesystem non-POSIX */
      }
      this.sessionSavedAt = savedAt;
      return true;
    } catch (e) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch (e2) {
        /* abaikan */
      }
      try {
        fs.writeFileSync(p, payload, { mode: 0o600 });
        this.sessionSavedAt = savedAt;
        return true;
      } catch (e3) {
        if (throwOnError) throw e3;
        return false;
      }
    }
  }

  loadSessionFile(force = false) {
    const sessionPath = getSessionPath(this.cfg, this.configPath);
    if (!sessionPath || !fs.existsSync(sessionPath)) return false;
    let sessionMtime = 0;
    try {
      sessionMtime = fs.statSync(sessionPath).mtimeMs;
    } catch (e) {
      return false;
    }
    const curlPath = this.cfg.curlFile ? path.resolve(path.dirname(this.configPath), this.cfg.curlFile) : null;
    const curlExists = Boolean(curlPath && fs.existsSync(curlPath));
    let curlMtime = 0;
    if (curlExists) {
      try {
        curlMtime = fs.statSync(curlPath).mtimeMs;
      } catch (e) {
        curlMtime = 0;
      }
    }
    if (!force && curlExists && sessionMtime < curlMtime) {
      return false;
    }
    let parsed;
    try {
      parsed = parseSessionData(fs.readFileSync(sessionPath, 'utf8'), this.base);
    } catch (e) {
      return false;
    }
    if (!parsed) return false;
    this.jar.clear();
    this.loadCookieMap(parsed.cookies);
    this.loadedFromSession = true;
    this.sessionSavedAt = parsed.savedAt || new Date(sessionMtime).toISOString();
    if (!this.cfg._curlHasUa && parsed.userAgent) {
      this.cfg.userAgent = parsed.userAgent;
    }
    this.log('Session', `Sesi dimuat dari ${path.basename(sessionPath)} (${Object.keys(parsed.cookies).length} cookie).`, 'cyan');
    return true;
  }

  clearSession() {
    const sessionPath = getSessionPath(this.cfg, this.configPath);
    if (sessionPath && fs.existsSync(sessionPath)) {
      fs.unlinkSync(sessionPath);
    }
    this.loadedFromSession = false;
    this.sessionSavedAt = null;
  }

  storeCookies(headers) {
    const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
    let changed = false;
    for (const line of list) {
      const first = line.split(';')[0];
      const i = first.indexOf('=');
      if (i <= 0) continue;
      const name = first.slice(0, i).trim();
      const value = first.slice(i + 1).trim();
      if (value === '' || /max-age=0/i.test(line) || /expires=Thu, 01 Jan 1970/i.test(line)) {
        if (this.jar.delete(name)) changed = true;
      } else if (this.jar.get(name) !== value) {
        this.jar.set(name, value);
        changed = true;
      }
    }
    if (changed && this.cfg?.sessionFile && this.jar.size > 0) {
      this.saveSession();
    }
  }

  resolveUrl(p) {
    return /^https?:/i.test(p) ? p : this.base + (p.startsWith('/') ? p : '/' + p);
  }

  async request(method, p, opts = {}) {
    const initialUrl = this.resolveUrl(p);
    let url = initialUrl;
    let curMethod = method;
    let body = null;
    let contentType = null;
    if (opts.bearer) {
      body = JSON.stringify(opts.json || {});
      contentType = 'application/json';
    } else if (opts.payload) {
      body = JSON.stringify({ _token: this.token, ...opts.payload });
      contentType = 'application/json';
    } else if (opts.form) {
      body = new URLSearchParams(opts.form).toString();
      contentType = 'application/x-www-form-urlencoded';
    }

    const ref = opts.referer || '/';
    const referer = /^https?:/i.test(ref) ? ref : this.resolveUrl(ref);

    for (let hop = 0; ; hop++) {
      const headers = {
        'Accept-Language': 'en-US,en;q=0.9',
        ...(this.cfg.extraHeaders || {}),
        ...(opts.headers || {}),
        'User-Agent': this.cfg.userAgent,
        Accept:
          opts.accept ||
          (opts.bearer || opts.payload
            ? 'application/json, text/plain, */*'
            : 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8'),
        Referer: referer,
      };
      const cookie = this.cookieHeader();
      if (cookie) headers.Cookie = cookie;
      if (curMethod !== 'GET') {
        headers.Origin = this.base;
        if (contentType) headers['Content-Type'] = contentType;
        if (opts.bearer) {
          if (this.apiToken) headers.Authorization = `Bearer ${this.apiToken}`;
          if (this.token) headers['X-CSRF-TOKEN'] = this.token;
        } else if (opts.payload) {
          headers['X-Requested-With'] = 'XMLHttpRequest';
          if (this.token) headers['X-CSRF-TOKEN'] = this.token;
        }
      }

      this.requests += 1;
      const res = await fetch(url, {
        method: curMethod,
        headers,
        body: curMethod === 'GET' ? undefined : body,
        redirect: 'manual',
        signal: AbortSignal.timeout(30000),
      });
      this.storeCookies(res.headers);

      if ([301, 302, 303, 307, 308].includes(res.status) && hop < 5) {
        const loc = res.headers.get('location');
        if (loc) {
          const nextUrl = new URL(loc, url).toString();
          if (!opts.raw && looksLikeChallenge(nextUrl, 200, '', null)) {
            throw new ChallengeError(`HTTP ${res.status} -> ${nextUrl}`, nextUrl, {
              method: curMethod,
              url: initialUrl,
              status: res.status,
              isCloudflare: false,
            });
          }
          url = nextUrl;
          if (res.status !== 307 && res.status !== 308) {
            curMethod = 'GET';
            body = null;
            contentType = null;
          }
          continue;
        }
      }

      const text = await res.text();
      if (res.status === 429) {
        const ra = parseInt(res.headers.get('retry-after') || '', 10);
        throw new RateLimitError(`HTTP 429 di ${url}`, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 15000);
      }
      const cf = res.headers.get('cf-mitigated');
      if (!opts.raw && looksLikeChallenge(url, res.status, text, cf)) {
        throw new ChallengeError(
          `HTTP ${res.status} di ${url}${cf ? `, cf-mitigated: ${cf}` : ''}`,
          extractVerifyUrl(text, this.base, Boolean(cf)),
          {
            method,
            url: initialUrl,
            status: res.status,
            isCloudflare:
              Boolean(cf) ||
              ((res.status === 403 || res.status === 503) && /cloudflare|just a moment|cf-chl/i.test(text.slice(0, 20000))),
          }
        );
      }
      // Perbarui token CSRF & Bearer secara otomatis tiap kali mendapat HTML 200
      if (res.status === 200 && (res.headers.get('content-type') || '').includes('text/html')) {
        const tok = extractToken(text);
        if (tok) this.token = tok;
        const apiTok = extractApiToken(text);
        if (apiTok) this.apiToken = apiTok;
      }
      return { status: res.status, url, text, method };
    }
  }

  get(p, opts) {
    return this.request('GET', p, opts);
  }

  async refreshTokens() {
    const home = await this.get(EP.home);
    if (needsLogin(home)) throw new SessionError('Sesi tidak valid (diarahkan ke halaman login)');
    return home;
  }

  async postJson(p, payload = {}, referer) {
    for (let attempt = 0; ; attempt++) {
      const res = await this.request('POST', p, { payload, referer });
      if (res.status === 419 && attempt === 0) {
        await this.refreshTokens();
        continue;
      }
      return res;
    }
  }

  async postApi(url, body = {}, referer = '/') {
    if (!this.apiToken) await this.refreshTokens();
    for (let attempt = 0; ; attempt++) {
      const res = await this.request('POST', url, { bearer: true, json: body, referer });
      if (res.status === 419 && attempt === 0) {
        await this.refreshTokens();
        continue;
      }
      return res;
    }
  }
}

module.exports = {
  SimpleMMOClient,
};
