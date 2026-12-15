'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CONFIG = {
  baseUrl: 'https://web.simple-mmo.com',
  cookie: '',
  email: '',
  password: '',
  userAgent: 'SimpleMMO-Termux-Bot/1.0 (Node.js)',
  // Jika curlFile ada, Cookie, User-Agent, dan header browser dibaca dari sana.
  curlFile: 'curl.txt',
  // File persistensi cookie sesi otomatis.
  sessionFile: 'session.json',
  pollIntervalMs: 4000,
  minRequestGapMs: 1200,
  liveStats: true,
  notify: true,
  captcha: { enabled: true, autoSolve: true, maxAttempts: 1 },
  general: { masterSwitch: true, worldBossTimer: true },
  autostep: { enabled: true, autoGather: true, grabEventLoot: true },
  autobattle: { enabled: true, healthPercentThreshold: 50, autoBattleArena: false, useSpecialAttack: false, pauseOnDeath: true },
  autoquest: { enabled: false, minimumPercentage: 100, onlyUncompleted: true },
  // jobAmount: 0 = mati, -1 = maksimal durasi sesuai energi profesi saat ini, >0 = menit
  autojob: { enabled: false, onlyWhenFinished: true, jobAmount: 0 },
  // amount: 0 = mati, -1 = sebanyak yang mampu dibeli; maxPrice/minLevel/maxLevel: -1 = tanpa batas
  marketbot: {
    enabled: false,
    itemNameFilter: '',
    maxPrice: -1,
    minLevel: -1,
    maxLevel: -1,
    amount: 0,
    fastMode: true,
  },
  discord: {
    enabled: false,
    token: '',
    panelChannelId: '',
    panelMessageId: '',
    logChannelId: '',
    ownerId: '',
    guildId: '',
    panelUpdateMs: 5000,
    notifyItems: true,
    notifyBoss: true,
  },
};

const EP = {
  login: '/login',
  home: '/home',
  webApp: '/api/web-app',
  travel: '/travel',
  stepFallback: '/api/action/travel/4',
  battle: '/battle',
  quests: '/quests',
  profession: '/profession',
  professionStart: '/profession/start',
  market: '/market/listings',
  marketBuy: (id) => `/api/market/buy/${id}`,
};

const FEATURE_MAP = {
  autostep: ['autostep', 'enabled', 'step'],
  autoGather: ['autostep', 'autoGather', 'step'],
  grabEventLoot: ['autostep', 'grabEventLoot', 'step'],
  autobattle: ['autobattle', 'enabled', 'battle'],
  autoBattleArena: ['autobattle', 'autoBattleArena', 'battle'],
  pauseOnDeath: ['autobattle', 'pauseOnDeath', 'battle'],
  autoquest: ['autoquest', 'enabled', 'quest'],
  autojob: ['autojob', 'enabled', 'job'],
  marketbot: ['marketbot', 'enabled', 'market'],
  worldBossTimer: ['general', 'worldBossTimer', 'boss'],
  captchaSolver: ['captcha', 'enabled', 'home'],
};

function deepMerge(base, extra) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

// Ambil cookie, User-Agent, dan header browser dari teks "Copy as cURL".
function parseCurl(text) {
  const out = { extraHeaders: {} };
  const t = String(text).replace(/\\\r?\n/g, ' ');
  const unq = (m) => (m[1] !== undefined ? m[1] : m[2]);
  for (const m of t.matchAll(/(?:-H|--header)\s+(?:'([^']*)'|"([^"]*)")/g)) {
    const h = unq(m);
    const i = h.indexOf(':');
    if (i < 0) continue;
    const name = h.slice(0, i).trim().toLowerCase();
    const val = h.slice(i + 1).trim();
    if (name === 'cookie') out.cookie = val;
    else if (name === 'user-agent') out.userAgent = val;
    else if (name === 'accept-language' || name.startsWith('sec-ch-ua')) out.extraHeaders[name] = val;
  }
  if (!out.cookie) {
    const b = t.match(/(?:\s-b|--cookie)\s+(?:'([^']*)'|"([^"]*)")/);
    if (b) out.cookie = unq(b);
  }
  return out;
}

function applyCurlFile(config, configPath, log) {
  config._curlHasUa = false;
  if (!config.curlFile) return config;
  const p = path.resolve(path.dirname(configPath), config.curlFile);
  if (!fs.existsSync(p)) return config;
  const c = parseCurl(fs.readFileSync(p, 'utf8'));
  if (!c.cookie) {
    if (log) log('Config', `${config.curlFile} ditemukan tetapi tidak memuat header Cookie (pilih request Dok, mis. /home).`, 'yellow');
    return config;
  }
  config.cookie = c.cookie;
  if (c.userAgent) {
    config.userAgent = c.userAgent;
    config._curlHasUa = true;
  }
  config.extraHeaders = c.extraHeaders;
  if (log) log('Config', `Cookie dan User-Agent dibaca dari ${config.curlFile}.`, 'cyan');
  return config;
}

function parseConfigFile(configPath, log) {
  return applyCurlFile(deepMerge(DEFAULT_CONFIG, JSON.parse(fs.readFileSync(configPath, 'utf8'))), configPath, log);
}

function loadConfig(configPath, log) {
  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n');
    console.log(`File konfigurasi dibuat: ${configPath}`);
    console.log('Isi "email" + "password" (atau "cookie" / curl.txt), atur fitur yang diinginkan, lalu jalankan lagi.');
    process.exit(0);
  }
  try {
    return parseConfigFile(configPath, log);
  } catch (e) {
    console.error(`config.json tidak valid: ${e.message}`);
    process.exit(1);
  }
}

function saveConfigPatch(configPath, section, key, val) {
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (!raw[section] || typeof raw[section] !== 'object') raw[section] = {};
  raw[section][key] = val;
  fs.writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n');
}

module.exports = {
  DEFAULT_CONFIG,
  EP,
  FEATURE_MAP,
  deepMerge,
  parseCurl,
  applyCurlFile,
  parseConfigFile,
  loadConfig,
  saveConfigPatch,
};
