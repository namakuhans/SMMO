#!/usr/bin/env node
/*
 * SimpleMMO Bot untuk Termux (Node.js)
 *
 * Fitur: Autostep (+ AutoGather per-aksi & Grab Event Loot), Autobattle (+ Battle Arena & Pause saat Mati),
 *        Autoquest, Autojob (Profession), Market Bot, World Boss Timer, Master Switch,
 *        Persistensi Sesi (session.json), Statistik Real-Time + Hotkey Terminal, & Panel Discord.
 *
 * Pasang & jalankan di Termux:
 *   pkg update && pkg install nodejs
 *   termux-wake-lock                  # opsional, supaya tidak dimatikan Android
 *   node mmo.js                       # pertama kali: membuat config.json
 *   (edit config.json: isi email+password ATAU cookie / curl.txt / session.json, aktifkan fitur)
 *   node mmo.js                       # jalankan bot, Ctrl+C untuk berhenti
 *
 * Catatan penting:
 *  - Login pakai curl.txt / cookie / session.json (disarankan): salin request /home sebagai cURL
 *    dari DevTools browser ke curl.txt, atau tempel header Cookie ke config.json.
 *    Kalau ada cf_clearance, "userAgent" di config harus sama dengan browsernya.
 *  - File session.json berisi data sesi akunmu; periksa sebelum dibagikan.
 *  - Bot BERHENTI / MENJEDA kalau muncul captcha / Cloudflare challenge / HTTP 399. Script ini
 *    tidak mencoba melewatinya: selesaikan sendiri di browser, lalu lanjutkan.
 *  - Memakai bot kemungkinan melanggar aturan game dan bisa membuat akun diblokir.
 */
'use strict';

const path = require('node:path');
const { errText } = require('./src/errors');
const parsers = require('./src/parsers');
const session = require('./src/session');
const { formatStatsLine } = require('./src/state');
const { createBot } = require('./src/bot');

module.exports = {
  parsePlayer: parsers.parsePlayer,
  parsePlayerApi: parsers.parsePlayerApi,
  extractToken: parsers.extractToken,
  extractApiToken: parsers.extractApiToken,
  extractGameData: parsers.extractGameData,
  extractVerifyUrl: parsers.extractVerifyUrl,
  parseTravelEncounter: parsers.parseTravelEncounter,
  parseAttack: parsers.parseAttack,
  pickQuest: parsers.pickQuest,
  parseListings: parsers.parseListings,
  extractItemName: parsers.extractItemName,
  looksLikeChallenge: parsers.looksLikeChallenge,
  stripHtml: parsers.stripHtml,
  toInt: parsers.toInt,
  isUrlExpired: parsers.isUrlExpired,
  classifyGatherType: parsers.classifyGatherType,
  extractGatherActionFromHtml: parsers.extractGatherActionFromHtml,
  isDefeatResponse: parsers.isDefeatResponse,
  parseSessionData: session.parseSessionData,
  parseSessionInput: session.parseSessionInput,
  formatStatsLine,
  createBot,
};

if (require.main === module) {
  const configPath = process.argv[2] || path.join(process.cwd(), 'config.json');
  createBot(configPath)
    .start()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((e) => {
      console.error(errText(e));
      process.exitCode = 1;
    });
}
