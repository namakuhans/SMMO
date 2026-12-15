#!/usr/bin/env node
'use strict';

// Uji kering: unduh captcha, hitung skor, JANGAN submit.
// Pakai: node captcha-dry.js

const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('./src/config');
const { SimpleMMOClient } = require('./src/client');
const captcha = require('./src/captcha');

(async () => {
  const configPath = path.join(process.cwd(), 'config.json');
  if (!fs.existsSync(configPath)) {
    console.error('config.json belum ada. Jalankan `node mmo.js` sekali dulu.');
    process.exit(1);
  }
  if (!fs.existsSync(path.join(process.cwd(), 'curl.txt'))) {
    console.error('curl.txt belum ada. Salin request /home dari DevTools sebagai cURL ke file itu.');
    process.exit(1);
  }

  const cfg = loadConfig(configPath, () => {});
  const client = new SimpleMMOClient(cfg, { configPath, log: () => {} });
  client.loadSessionFile();

  const verifyUrl = `${client.base}/i-am-not-a-bot?new_page=true`;
  console.log(`GET ${verifyUrl}`);
  const page = await client.request('GET', verifyUrl, { raw: true, referer: client.resolveUrl('/home') });
  console.log(`Status: ${page.status}`);

  const parsed = captcha.parseChallenge(page.text, client.base);
  if (!parsed) {
    console.log('Widget journey-checkpoint tidak ditemukan. Halaman mungkin bukan captcha atau sesi mati.');
    process.exit(1);
  }
  console.log(`submitUrl: ${parsed.submitUrl}`);
  console.log(`csrf: ${parsed.csrfToken ? 'ada' : 'tidak ada'}`);
  console.log(`ikon terdeteksi: ${parsed.icons.length}`);

  const dir = path.join(process.cwd(), 'captcha', 'dry');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'page.html'), page.text);

  const shadowBuf = await captcha.fetchBinary(client, parsed.shadow.url, verifyUrl);
  fs.writeFileSync(path.join(dir, 'shadow.png'), shadowBuf);
  const shadowMask = captcha.toMask(captcha.decodePng(shadowBuf));
  if (!shadowMask) {
    console.log('Mask siluet kosong.');
    process.exit(1);
  }

  const icons = [];
  for (const icon of parsed.icons) {
    const buf = await captcha.fetchBinary(client, icon.url, verifyUrl);
    fs.writeFileSync(path.join(dir, `icon-${icon.uid}.png`), buf);
    const mask = captcha.toMask(captcha.decodePng(buf));
    if (mask) icons.push({ ...icon, mask });
  }

  const ranked = captcha.rankIcons(shadowMask, icons);
  console.log('\nPeringkat:');
  ranked.forEach((r, i) => console.log(`  ${i + 1}. uid=${r.icon.uid} skor=${r.score.toFixed(3)}`));

  const margin = ranked.length > 1 ? ranked[0].score - ranked[1].score : 1;
  console.log(`\nPilihan: uid=${ranked[0].icon.uid} | margin ${margin.toFixed(3)}`);
  if (ranked[0].score < 0.42) console.log('Skor di bawah ambang MIN_SCORE.');
  if (margin < 0.08) console.log('Margin tipis, matcher ragu.');

  fs.copyFileSync(
    path.join(dir, `icon-${ranked[0].icon.uid}.png`),
    path.join(dir, 'PILIHAN.png')
  );
  console.log(`\nBuka captcha/dry/shadow.png dan captcha/dry/PILIHAN.png. Bentuknya harus sama.`);
  console.log('Ulangi beberapa kali untuk melihat konsistensi (setiap GET = captcha baru).');
})();