'use strict';

const path = require('node:path');
const { DEFAULT_CONFIG, parseCurl } = require('./config');

function getSessionPath(config, configPath) {
  if (!config || !config.sessionFile) return null;
  const baseDir = configPath ? path.dirname(configPath) : process.cwd();
  return path.resolve(baseDir, config.sessionFile);
}

function parseCookieHeaderMap(cookieStr) {
  const cookies = {};
  for (const part of String(cookieStr || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      const name = part.slice(0, i).trim();
      const value = part.slice(i + 1).trim();
      if (name) cookies[name] = value;
    }
  }
  return cookies;
}

function parseSessionData(text, baseUrl = DEFAULT_CONFIG.baseUrl) {
  let parsed;
  try {
    parsed = JSON.parse(String(text || ''));
  } catch (e) {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;

  let host = 'web.simple-mmo.com';
  try {
    host = new URL(baseUrl || DEFAULT_CONFIG.baseUrl).hostname.toLowerCase();
  } catch (e) {
    /* pakai default */
  }

  const nowSec = Date.now() / 1000;
  const cookies = {};

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      if (!name || item.value === undefined || item.value === null) continue;
      if (typeof item.expires === 'number' && item.expires > 0 && item.expires < nowSec) continue;
      const d = String(item.domain || '').trim().toLowerCase().replace(/^\./, '');
      if (d && host !== d && !host.endsWith('.' + d)) continue;
      cookies[name] = String(item.value);
    }
    if (Object.keys(cookies).length === 0) return null;
    return { cookies, savedAt: null, userAgent: null, format: 'array' };
  }

  if (parsed.cookies && typeof parsed.cookies === 'object' && !Array.isArray(parsed.cookies)) {
    for (const [k, v] of Object.entries(parsed.cookies)) {
      const name = String(k).trim();
      if (name && v !== undefined && v !== null) cookies[name] = String(v);
    }
    if (Object.keys(cookies).length === 0) return null;
    return {
      cookies,
      savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : null,
      userAgent: typeof parsed.userAgent === 'string' && parsed.userAgent ? parsed.userAgent : null,
      format: 'native',
    };
  }

  for (const [k, v] of Object.entries(parsed)) {
    const name = String(k).trim();
    if (!name || v === undefined || v === null || typeof v === 'object') continue;
    cookies[name] = String(v);
  }
  if (Object.keys(cookies).length === 0) return null;
  return { cookies, savedAt: null, userAgent: null, format: 'map' };
}

function parseSessionInput(raw, baseUrl = DEFAULT_CONFIG.baseUrl) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) throw new Error('Input sesi kosong.');

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const data = parseSessionData(trimmed, baseUrl);
    if (!data || Object.keys(data.cookies).length === 0) {
      throw new Error('JSON sesi tidak memuat cookie yang valid.');
    }
    return { cookies: data.cookies, userAgent: data.userAgent || null, extraHeaders: null };
  }

  if (/^curl\b/i.test(trimmed) || /(?:^|\s)(?:-H|--header|-b|--cookie)\s+['"]/.test(trimmed)) {
    const c = parseCurl(trimmed);
    const cookies = parseCookieHeaderMap(c.cookie || '');
    if (Object.keys(cookies).length === 0) {
      throw new Error('Perintah cURL tidak memuat header Cookie.');
    }
    return { cookies, userAgent: c.userAgent || null, extraHeaders: c.extraHeaders || null };
  }

  const headerText = trimmed.replace(/^cookie\s*:\s*/i, '');
  const cookies = parseCookieHeaderMap(headerText);
  if (Object.keys(cookies).length === 0) {
    throw new Error('Tidak ditemukan pasangan cookie name=value yang valid.');
  }
  return { cookies, userAgent: null, extraHeaders: null };
}

module.exports = {
  getSessionPath,
  parseCookieHeaderMap,
  parseSessionData,
  parseSessionInput,
};
