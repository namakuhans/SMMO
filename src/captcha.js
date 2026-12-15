'use strict';

// Solver captcha SimpleMMO (drag ikon ke bayangannya).
// Siluet adalah sprite yang sama yang dirender hitam, jadi cukup shape matching:
// decode PNG -> mask alpha -> normalisasi -> IoU dengan toleransi rotasi.
// Tanpa dependency: PNG di-decode pakai node:zlib.

const zlib = require('node:zlib');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { looksLikeChallenge, extractApiToken } = require('./parsers');

const MASK = 32;
const ANGLES = [-30, -15, 0, 15, 30];
const MAX_SHIFT = 3;
const MIN_SCORE = 0.42;
const LOW_MARGIN = 0.08;
const PAYLOAD_KEYS = ['choice', 'journey_choice', 'uid', 'answer'];

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('bukan PNG');
  let off = 8;
  let w = 0;
  let h = 0;
  let depth = 0;
  let ctype = 0;
  let interlace = 0;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    if (type === 'IHDR') {
      w = buf.readUInt32BE(off + 8);
      h = buf.readUInt32BE(off + 12);
      depth = buf[off + 16];
      ctype = buf[off + 17];
      interlace = buf[off + 20];
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(off + 8, off + 8 + len));
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (!w || !h) throw new Error('IHDR tidak valid');
  if (depth !== 8 || interlace !== 0) throw new Error('PNG tidak didukung');
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[ctype];
  if (!channels) throw new Error('color type tidak didukung');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const px = Buffer.alloc(stride * h);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const base = y * (stride + 1) + 1;
    const cur = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      let v = raw[base + i];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) v += paeth(a, b, c);
      cur[i] = v & 0xff;
    }
    cur.copy(px, y * stride);
    prev = cur;
  }
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0, p = 0; i < w * h; i++, p += channels) {
    let r;
    let g;
    let b;
    let a = 255;
    if (channels === 1) r = g = b = px[p];
    else if (channels === 2) {
      r = g = b = px[p];
      a = px[p + 1];
    } else if (channels === 3) {
      r = px[p];
      g = px[p + 1];
      b = px[p + 2];
    } else {
      r = px[p];
      g = px[p + 1];
      b = px[p + 2];
      a = px[p + 3];
    }
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = a;
  }
  return { width: w, height: h, data: rgba };
}

// Mask biner dari alpha (latar putih opaque dianggap kosong), crop ke bbox,
// lalu diskalakan & dipusatkan ke kanvas MASK x MASK dengan aspek terjaga.
function toMask(img) {
  const { width: w, height: h, data } = img;
  const bin = new Uint8Array(w * h);
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      const a = data[p + 3];
      const lum = (data[p] + data[p + 1] + data[p + 2]) / 3;
      if (a <= 32) continue;
      if (a === 255 && lum > 248) continue;
      bin[y * w + x] = 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return null;
  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const side = Math.max(bw, bh);
  const s = MASK / side;
  const dw = Math.max(1, Math.round(bw * s));
  const dh = Math.max(1, Math.round(bh * s));
  const ox = Math.floor((MASK - dw) / 2);
  const oy = Math.floor((MASK - dh) / 2);
  const m = new Uint8Array(MASK * MASK);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      const sx = minX + Math.min(bw - 1, Math.floor(((x + 0.5) * bw) / dw));
      const sy = minY + Math.min(bh - 1, Math.floor(((y + 0.5) * bh) / dh));
      if (bin[sy * w + sx]) m[(oy + y) * MASK + ox + x] = 1;
    }
  }
  return m;
}

function rotate(m, deg) {
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const c = (MASK - 1) / 2;
  const out = new Uint8Array(MASK * MASK);
  for (let y = 0; y < MASK; y++) {
    for (let x = 0; x < MASK; x++) {
      const dx = x - c;
      const dy = y - c;
      const sx = Math.round(cos * dx + sin * dy + c);
      const sy = Math.round(-sin * dx + cos * dy + c);
      if (sx >= 0 && sx < MASK && sy >= 0 && sy < MASK) out[y * MASK + x] = m[sy * MASK + sx];
    }
  }
  return out;
}

function centroid(m) {
  let sx = 0;
  let sy = 0;
  let n = 0;
  for (let y = 0; y < MASK; y++) {
    for (let x = 0; x < MASK; x++) {
      if (!m[y * MASK + x]) continue;
      sx += x;
      sy += y;
      n += 1;
    }
  }
  return n ? { cx: sx / n, cy: sy / n } : { cx: MASK / 2, cy: MASK / 2 };
}

function shift(m, dx, dy) {
  if (!dx && !dy) return m;
  const out = new Uint8Array(MASK * MASK);
  for (let y = 0; y < MASK; y++) {
    for (let x = 0; x < MASK; x++) {
      if (!m[y * MASK + x]) continue;
      const tx = x + dx;
      const ty = y + dy;
      if (tx >= 0 && tx < MASK && ty >= 0 && ty < MASK) out[ty * MASK + tx] = 1;
    }
  }
  return out;
}

function iou(a, b) {
  let inter = 0;
  let union = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x && y) inter += 1;
    if (x || y) union += 1;
  }
  return union ? inter / union : 0;
}

// Skor tertinggi siluet vs satu ikon, dengan penyelarasan centroid.
function matchScore(shadow, icon) {
  const cs = centroid(shadow);
  let best = 0;
  for (const deg of ANGLES) {
    const rot = rotate(icon, deg);
    const cr = centroid(rot);
    const ax = Math.round(cs.cx - cr.cx);
    const ay = Math.round(cs.cy - cr.cy);
    for (let dy = -MAX_SHIFT; dy <= MAX_SHIFT; dy++) {
      for (let dx = -MAX_SHIFT; dx <= MAX_SHIFT; dx++) {
        const s = iou(shadow, shift(rot, ax + dx, ay + dy));
        if (s > best) best = s;
      }
    }
  }
  return best;
}

function rankIcons(shadow, icons) {
  return icons
    .map((icon) => ({ icon, score: matchScore(shadow, icon.mask) }))
    .sort((a, b) => b.score - a.score);
}

// --- ekstraksi halaman -------------------------------------------------

function attr(tag, name) {
  const m = tag.match(new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return m ? m[1] !== undefined ? m[1] : m[2] : null;
}

function absUrl(src, base) {
  try {
    return new URL(src, base || undefined).toString();
  } catch (e) {
    return '';
  }
}

function uidOf(url) {
  try {
    const v = new URL(url).searchParams.get('uid');
    return v === null ? '' : v;
  } catch (e) {
    return '';
  }
}

// Struktur yang dipakai SimpleMMO: <section data-submit-url data-csrf-token>
// dengan tombol .journey-checkpoint__choice[data-journey-choice] dan
// img .journey-checkpoint__shadow sebagai target.
function parseChallenge(html, baseUrl) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const s = String(html || '');
  const sectionTag = (s.match(/<section\b[^>]*id=["']journey-checkpoint["'][^>]*>/i) || [])[0];
  if (!sectionTag) return null;
  const submitUrl = absUrl(attr(sectionTag, 'data-submit-url') || '', base);
  const csrfToken = attr(sectionTag, 'data-csrf-token') || '';

  const shadowTag = (s.match(/<img\b[^>]*journey-checkpoint__shadow[^>]*>/i) || [])[0];
  const shadowSrc = shadowTag ? attr(shadowTag, 'src') : null;

  const icons = [];
  for (const m of s.matchAll(/<button\b[^>]*data-journey-choice\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/button>/gi)) {
    const hash = m[1] !== undefined ? m[1] : m[2];
    const src = attr(m[3], 'src');
    if (!hash || !src) continue;
    const url = absUrl(src, base);
    if (!url) continue;
    icons.push({ url, uid: uidOf(url), hash });
  }

  if (!submitUrl || !shadowSrc || icons.length < 2) return null;
  return {
    submitUrl,
    csrfToken,
    shadow: { url: absUrl(shadowSrc, base) },
    icons,
  };
}

// --- I/O ---------------------------------------------------------------

async function fetchBinary(client, url, referer) {
  const headers = {
    'User-Agent': client.cfg.userAgent,
    Accept: 'image/avif,image/webp,image/png,image/*,*/*;q=0.8',
    Referer: referer,
    ...(client.cfg.extraHeaders || {}),
  };
  const cookie = client.cookieHeader();
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  if (res.status !== 200) throw new Error(`gambar HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function storeSprite(dir, buf) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, `${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16)}.png`);
    if (!fs.existsSync(p)) fs.writeFileSync(p, buf);
    return p;
  } catch (e) {
    return null;
  }
}

function stillChallenge(res) {
  return looksLikeChallenge(res.url, res.status, res.text, res.headers?.get?.('cf-mitigated'));
}

async function ensureApiToken(client, referer) {
  if (client.apiToken) return;
  try {
    const res = await client.request('GET', '/home', { raw: true, referer });
    const tok = extractApiToken(res.text);
    if (tok) client.apiToken = tok;
  } catch (e) {
    /* biarkan, submit akan mencoba tanpa bearer */
  }
}

// Kirim jawaban ke /api/journey/waypoint. Nama field dicoba berurutan kalau 400/422.
async function submitAnswer(client, ch, icon, referer, log = () => {}) {
  await ensureApiToken(client, referer);
  if (ch.csrfToken) client.token = ch.csrfToken;
  const xsrf = decodeURIComponent(client.jar.get('XSRF-TOKEN') || '');
  const extra = xsrf ? { 'X-XSRF-TOKEN': xsrf } : {};
  let last = { ok: false, reason: 'tidak ada respons' };

  for (const key of PAYLOAD_KEYS) {
    const value = key === 'uid' ? Number(icon.uid) : icon.hash;
    const body = { [key]: value };
    let res;
    try {
      res = await client.request('POST', ch.submitUrl, {
        bearer: true,
        json: body,
        referer,
        raw: true,
        headers: extra,
      });
    } catch (e) {
      last = { ok: false, reason: `submit error (${e.message})` };
      continue;
    }

    const excerpt = String(res.text || '').replace(/\s+/g, ' ').slice(0, 400);
    try {
      const dir = path.join(process.cwd(), 'captcha', 'debug');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'last-submit.json'),
        JSON.stringify({ at: new Date().toISOString(), key, body, status: res.status, excerpt }, null, 2)
      );
    } catch (e) {
      /* abaikan */
    }

    let data = null;
    try {
      data = JSON.parse(res.text);
    } catch (e) {
      data = null;
    }
    const okFlag =
      res.status === 200 &&
      data &&
      (data.success === true || data.correct === true || data.ok === true || data.verified === true);
    if (okFlag) return { ok: true };
    if (res.status === 200 && !data && /correct|verified|success/i.test(res.text.slice(0, 2000))) {
      return { ok: true };
    }

    last = { ok: false, reason: `[${key}] HTTP ${res.status}: ${excerpt.slice(0, 140)}` };
    log('Captcha', `Submit ${key} ditolak: ${excerpt.slice(0, 140)}`, 'yellow');
    if (!(res.status === 400 || res.status === 422)) break;
  }
  return last;
}

// --- orkestrasi --------------------------------------------------------

async function trySolve({
  client,
  cfg,
  verifyUrl,
  log = () => {},
  isRunning = () => true,
  spriteDir = 'captcha/sprites',
}) {
  const c = cfg && cfg.captcha ? cfg.captcha : {};
  const maxAttempts = Math.max(1, Math.min(4, Number(c.maxAttempts) || 4));
  const tried = new Set();
  let lastReason = 'tidak diketahui';

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (!isRunning()) return { ok: false, reason: 'dihentikan', attempts: attempt };

    let page;
    try {
      page = await client.request('GET', verifyUrl, { raw: true, referer: client.resolveUrl('/home') });
    } catch (e) {
      return { ok: false, reason: `halaman captcha gagal dimuat (${e.message})`, attempts: attempt };
    }
    if (!isRunning()) return { ok: false, reason: 'dihentikan', attempts: attempt };

    // Status non-200 (mis. 404) bukan bukti captcha selesai; serahkan ke alur lama.
    if (page.status !== 200) return { ok: false, reason: `halaman captcha HTTP ${page.status}`, attempts: attempt };
    if (!stillChallenge(page)) return { ok: true, score: 1, attempts: attempt };

    const parsed = parseChallenge(page.text, client.base);
    if (!parsed) return { ok: false, reason: 'widget journey-checkpoint tidak dikenali', attempts: attempt };

    let shadowMask;
    const icons = [];
    try {
      shadowMask = toMask(decodePng(await fetchBinary(client, parsed.shadow.url, verifyUrl)));
      for (const icon of parsed.icons) {
        if (!isRunning()) return { ok: false, reason: 'dihentikan', attempts: attempt };
        const buf = await fetchBinary(client, icon.url, verifyUrl);
        storeSprite(spriteDir, buf);
        const mask = toMask(decodePng(buf));
        if (mask) icons.push({ ...icon, mask });
      }
    } catch (e) {
      return { ok: false, reason: `gambar captcha gagal diproses (${e.message})`, attempts: attempt };
    }
    if (!shadowMask || icons.length < 2) return { ok: false, reason: 'mask siluet/ikon kosong', attempts: attempt };

    const ranked = rankIcons(shadowMask, icons);
    const top = ranked[0];
    const margin = ranked.length > 1 ? top.score - ranked[1].score : 1;
    const pick = ranked.find((r) => !tried.has(r.icon.uid)) || top;
    tried.add(pick.icon.uid);

    log(
      'Captcha',
      `Percobaan ${attempt + 1}: pilih uid=${pick.icon.uid} skor ${pick.score.toFixed(3)} ` +
        `(teratas ${top.score.toFixed(3)}, margin ${margin.toFixed(3)}` +
        `${margin < LOW_MARGIN ? ', ambigu' : ''}${top.score < MIN_SCORE ? ', lemah' : ''})`,
      margin < LOW_MARGIN || top.score < MIN_SCORE ? 'yellow' : 'cyan'
    );

    if (!isRunning()) return { ok: false, reason: 'dihentikan', attempts: attempt };
    const r = await submitAnswer(client, parsed, pick.icon, verifyUrl, log);
    if (r.ok) return { ok: true, score: pick.score, margin, attempts: attempt + 1 };
    lastReason = r.reason;
  }
  return { ok: false, reason: lastReason, attempts: maxAttempts };
}

module.exports = { decodePng, toMask, matchScore, rankIcons, parseChallenge, submitAnswer, fetchBinary, trySolve };