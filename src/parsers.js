'use strict';

const { ChallengeError, SessionError, SignatureError } = require('./errors');
const { DEFAULT_CONFIG, EP } = require('./config');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${d ? d + ' hari ' : ''}${h ? h + ' jam ' : ''}${m ? m + ' menit ' : ''}${s % 60} detik`;
}

function toInt(v) {
  if (v === null || v === undefined || v === '') return NaN;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : NaN;
  const n = parseInt(String(v).replace(/,/g, '').trim(), 10);
  return Number.isNaN(n) ? NaN : n;
}

function stripHtml(s) {
  return String(s || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  if (!m) return null;
  return m[1] !== undefined ? m[1] : m[2];
}

function extractToken(html) {
  const head = String(html || '').slice(0, 20000);
  const meta = head.match(/<meta[^>]*name=["']csrf-token["'][^>]*>/i);
  if (meta) {
    const v = attr(meta[0], 'content');
    if (v) return v;
  }
  const input = String(html || '').match(/<input[^>]*name=["']_token["'][^>]*>/i);
  if (input) return attr(input[0], 'value');
  return null;
}

function extractApiToken(html) {
  const meta = String(html || '').slice(0, 20000).match(/<meta[^>]*name=["']api-token["'][^>]*>/i);
  return meta ? attr(meta[0], 'content') : null;
}

function extractGameData(html) {
  const out = {};
  for (const m of String(html || '').matchAll(/game_data\.push\((\{[^\r\n]*\})\);/g)) {
    try {
      Object.assign(out, JSON.parse(m[1]));
    } catch (e) {
      /* abaikan blok yang tidak valid */
    }
  }
  return out;
}

// Signed endpoint Laravel punya ?expires=<detik_unix>; perbarui sebelum kedaluwarsa.
function isUrlExpired(url, bufferSec = 60) {
  if (!url) return true;
  try {
    const exp = Number(new URL(url, DEFAULT_CONFIG.baseUrl).searchParams.get('expires'));
    if (!exp) return false;
    return exp < Date.now() / 1000 + bufferSec;
  } catch (e) {
    return true;
  }
}

function extractVerifyUrl(text, baseUrl = DEFAULT_CONFIG.baseUrl, isCloudflare = false) {
  const base = String(baseUrl || DEFAULT_CONFIG.baseUrl).replace(/\/+$/, '');
  const s = String(text || '').slice(0, 20000).replace(/\\\//g, '/');
  const m = s.match(/href=['"]([^'"]*\/i-am-not-a-bot[^'"]*)['"]/i) || s.match(/(\/i-am-not-a-bot[^\s"'<>\\]*)/i);
  if (m) {
    try {
      return new URL(m[1], base).toString();
    } catch (e) {
      /* pakai fallback di bawah */
    }
  }
  return `${base}${isCloudflare ? '/home' : '/i-am-not-a-bot'}`;
}

function looksLikeChallenge(url, status, body, cfMitigated) {
  if (status === 399) return true;
  if (String(cfMitigated || '').toLowerCase() === 'challenge') return true;
  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch (e) {
    /* pakai url apa adanya */
  }
  if (/i-am-not-a-bot|captcha|\/challenge/i.test(pathname)) return true;
  const head = (body || '').slice(0, 20000);
  if ((status === 403 || status === 503) && /cloudflare|just a moment|cf-chl|attention required|captcha/i.test(head)) return true;
  if (/<title>\s*(just a moment|attention required)/i.test(head)) return true;
  if (head.length < 4000 && /i-am-not-a-bot|verify you are human|are you a robot/i.test(head)) return true;
  return false;
}

function parseJson(res, label, baseUrl = DEFAULT_CONFIG.baseUrl) {
  const base = baseUrl || DEFAULT_CONFIG.baseUrl;
  const meta = { url: res.url, method: res.method || null, status: res.status, isCloudflare: false };
  if (res.status === 399) throw new ChallengeError(`${label}: verifikasi manusia (HTTP 399)`, extractVerifyUrl(res.text, base, false), meta);
  if (res.status === 401 || res.status === 419) throw new SessionError(`${label}: sesi/token ditolak (HTTP ${res.status})`);
  if (res.status === 403 && /signature/i.test(res.text || '')) throw new SignatureError(`${label}: signed URL kedaluwarsa (HTTP 403)`);
  if (res.status !== 200) throw new Error(`${label}: HTTP ${res.status}`);
  let data;
  try {
    data = JSON.parse(res.text);
  } catch (e) {
    throw new Error(`${label}: respons bukan JSON`);
  }
  if (/i-am-not-a-bot|captcha|verify you are human|are you a robot/i.test(JSON.stringify(data))) {
    throw new ChallengeError(label, extractVerifyUrl(res.text, base, false), meta);
  }
  return data;
}

function parsePlayerApi(d) {
  return {
    username: d.username || '',
    level: toInt(d.level),
    health: toInt(d.current_hp),
    maxHealth: toInt(d.max_hp),
    healthPercent: toInt(d.hp_percent),
    energy: toInt(d.energy),
    maxEnergy: toInt(d.max_energy),
    energyPercent: toInt(d.energy_percent),
    questPoints: toInt(d.quest_points),
    maxQuestPoints: toInt(d.max_quest_points),
    gold: toInt(d.gold),
    bank: toInt(d.bank),
    diamonds: toInt(d.diamonds),
    exp: toInt(d.exp),
    maxExp: toInt(d.max_exp),
    expRemaining: toInt(d.exp_remaining),
    expPercent: toInt(d.exp_percent),
    totalSteps: toInt(d.total_steps),
  };
}

function parsePlayer(html) {
  const m = String(html || '').match(/window\.user\s*=\s*(\{[^\r\n]*\});/);
  if (m) {
    try {
      const u = JSON.parse(m[1]);
      return {
        username: u.name || '',
        level: toInt(u.level),
        health: toInt(u.current_health),
        maxHealth: toInt(u.max_health),
        healthPercent: toInt(u.health_percentage),
        energy: toInt(u.current_energy),
        maxEnergy: toInt(u.max_energy),
        energyPercent: toInt(u.energy_percentage),
        questPoints: toInt(u.current_quest_points),
        maxQuestPoints: toInt(u.max_quest_points),
        gold: toInt(u.gold),
        bank: toInt(u.bank_gold),
        diamonds: toInt(u.diamonds),
      };
    } catch (e) {
      /* lanjut ke fallback */
    }
  }
  return {};
}

function needsLogin(res) {
  let pathname = '/';
  try {
    pathname = new URL(res.url).pathname;
  } catch (e) {
    /* abaikan */
  }
  if (pathname.startsWith('/login')) return true;
  if (/type=["']password["']/i.test(res.text)) return true;
  return /href=["']\/login["']/i.test(res.text) && /href=["']\/register["']/i.test(res.text);
}

function parseLoginForm(html) {
  const forms = [...html.matchAll(/<form\b[\s\S]*?<\/form>/gi)].map((m) => m[0]);
  const form = forms.find((f) => /type=["']password["']/i.test(f));
  if (!form) return null;
  const open = form.match(/<form\b[^>]*>/i)[0];
  const fields = {};
  let userField = null;
  let passField = null;
  for (const m of form.matchAll(/<input\b[^>]*>/gi)) {
    const name = attr(m[0], 'name');
    if (!name) continue;
    const type = (attr(m[0], 'type') || 'text').toLowerCase();
    if (type === 'hidden') fields[name] = attr(m[0], 'value') || '';
    else if (type === 'password') passField = passField || name;
    else if (type === 'checkbox') {
      if (/remember/i.test(name)) fields[name] = attr(m[0], 'value') || 'on';
    } else if (type === 'text' || type === 'email') userField = userField || name;
  }
  return {
    action: attr(open, 'action') || EP.login,
    fields,
    userField,
    passField,
    livewire: /wire:(submit|model)/i.test(form),
  };
}

function explainLoginFailure(res) {
  if (!res) return 'tidak ada respons';
  const t = res.text || '';
  let reason = '';
  if (/credentials do not match|invalid (email|credentials|login)|incorrect (email|password)/i.test(t)) reason = 'email/password ditolak game';
  else if (/too many (login )?attempts|throttle/i.test(t)) reason = 'terlalu banyak percobaan login, tunggu beberapa menit';
  else if (res.status === 419 || /page expired/i.test(t)) reason = 'token halaman kedaluwarsa (419)';
  else if (/verif(y|ication)/i.test(t)) reason = 'game meminta verifikasi';
  let where = '?';
  try {
    where = new URL(res.url).pathname;
  } catch (e) {
    /* abaikan */
  }
  return `HTTP ${res.status}, berakhir di ${where}${reason ? ': ' + reason : ''}`;
}

function classifyGatherType(text) {
  const s = String(text || '').toLowerCase();
  if (!s) return null;
  if (/\b(mine|mining)\b/.test(s)) return 'mine';
  if (/\b(chop|chopping|woodcutting|logging|wood)\b/.test(s)) return 'chop';
  if (/\b(catch|catching|fishing|fish)\b/.test(s)) return 'catch';
  if (/\b(salvage|salvaging)\b/.test(s)) return 'salvage';
  if (/\b(grab|grabbing|event|treasure|scaveng\w*|forag\w*)\b/.test(s)) return 'grab';
  return null;
}

function extractGatherActionFromHtml(html) {
  const s = String(html || '');
  for (const m of s.matchAll(/<(button|a)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const label = stripHtml(m[2]);
    if (!label) continue;
    const kind = classifyGatherType(label);
    if (kind) return kind;
  }
  return null;
}

function extractItemName(html) {
  const s = String(html || '');
  const m = s.match(/id=['"]item-id[^'"]*['"][^>]*>([\s\S]*?)<\/span>/i) || s.match(/retrieveItem\([^)]*\)[^>]*>([\s\S]*?)<\/span>/i);
  return m ? stripHtml(m[1]) || 'item' : null;
}

function parseAttack(text) {
  const s = String(text || '');
  const link = s.match(/href=['"]([^'"]*\/npcs\/attack\/\d+[^'"]*)['"]/i);
  const npcIdMatch = /initialise-npc-stats-modal/i.test(s) ? s.match(/(?:&quot;|"|')?id(?:&quot;|"|')?\s*:\s*(\d+)/) : null;
  const url = link ? link[1] : npcIdMatch ? `/npcs/attack/${npcIdMatch[1]}` : null;
  if (!url) return null;
  const nm = s.match(/(?:&quot;|")name(?:&quot;|")\s*:\s*(?:&quot;|")([^"&]+)(?:&quot;|")/) || s.match(/showNPC\(\s*['"]([^'"]+)['"]/);
  return { url, enemy: nm ? stripHtml(nm[1]) : 'musuh' };
}

function parseTravelEncounter(text, heading) {
  const s = String(text || '');
  const atk = parseAttack(s);
  if (atk) {
    if (atk.enemy === 'musuh' && heading) atk.enemy = stripHtml(heading);
    return { kind: 'npc', ...atk };
  }
  const mat =
    s.match(/material_session_id['"]?\s*:\s*['"]?([a-zA-Z0-9_-]+)['"]?/i) ||
    s.match(/\/crafting\/material\/gather\/(\d+)/i);
  if (mat) {
    return {
      kind: 'material',
      sessionId: /^\d+$/.test(mat[1]) ? parseInt(mat[1], 10) : mat[1],
      gatherType: extractGatherActionFromHtml(s),
      skillTooLow: /your skill level isn(?:'|&#0?39;|&#x27;)t high enough/i.test(s),
    };
  }
  const item = extractItemName(s);
  if (item) return { kind: 'item', item };
  return { kind: 'other' };
}

function isDefeatResponse(res, playerHp = NaN) {
  if (playerHp === 0) return true;
  if (!res || res.type !== 'error') return false;
  const title = String(res.title || '');
  const msg = stripHtml(res.result || res.message || '');
  return (
    /oh no/i.test(title) ||
    /you have been defeated|you died|you are dead|you were defeated/i.test(msg)
  );
}

function pickQuest(expeditions, c) {
  return (expeditions || []).find(
    (q) => (Number(q.success_chance) || 0) >= c.minimumPercentage && (!q.is_completed || !c.onlyUncompleted)
  ) || null;
}

function parseListings(html) {
  const out = [];
  for (const m of String(html || '').matchAll(/<tr\b[^>]*id=["']listing-(\d+)["'][^>]*>([\s\S]*?)<\/tr>/gi)) {
    const id = m[1];
    const row = m[2];
    if (!/itemAction\s*=\s*['"]buy['"]/.test(row)) continue;
    const nm = row.match(/item\.name\s*=\s*'((?:\\.|[^'])*)'/);
    const pm = row.match(/item\.price\s*=\s*'((?:\\.|[^'])*)'/);
    const fm = row.match(/item\.priceWithFee\s*=\s*'((?:\\.|[^'])*)'/);
    const sm = row.match(/Listed by\s+([\s\S]*?)<\/div>/i);
    const price = toInt(pm ? pm[1] : '');
    if (Number.isNaN(price)) continue;
    const rawFee = toInt(fm ? fm[1] : '');
    const priceWithFee = Number.isNaN(rawFee) ? Math.ceil(price * 1.025) : rawFee;
    out.push({
      id,
      name: nm ? nm[1].replace(/\\'/g, "'") : `Item #${id}`,
      price,
      priceWithFee,
      seller: sm ? stripHtml(sm[1]) : '?',
    });
  }
  return out;
}

module.exports = {
  sleep,
  randInt,
  fmtDuration,
  toInt,
  stripHtml,
  attr,
  extractToken,
  extractApiToken,
  extractGameData,
  isUrlExpired,
  extractVerifyUrl,
  looksLikeChallenge,
  parseJson,
  parsePlayerApi,
  parsePlayer,
  needsLogin,
  parseLoginForm,
  explainLoginFailure,
  classifyGatherType,
  extractGatherActionFromHtml,
  extractItemName,
  parseAttack,
  parseTravelEncounter,
  isDefeatResponse,
  pickQuest,
  parseListings,
};
