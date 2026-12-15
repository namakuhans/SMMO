#!/usr/bin/env node
'use strict';

// Diagnostik: simpan HTML halaman captcha + semua gambarnya ke captcha/dump/.
// Pakai: node captcha-capture.js [path-curl.txt]

const fs = require('node:fs');
const path = require('node:path');

function loadSrc(rel, label) {
  const candidates = [path.join(__dirname, 'src', rel), path.join(__dirname, '..', 'src', rel)];
  for (const p of candidates) {
    try {
      return require(p);
    } catch (e) {
      if (e.code !== 'MODULE_NOT_FOUND') throw e;
      if (!String(e.message).includes(`src${path.sep}${rel}`) && !String(e.message).includes(`src/${rel}`)) throw e;
    }
  }
  throw new Error(`${label} tidak ditemukan. Jalankan skrip dari dalam folder repo SMMO.`);
}

const { parseCurl } = loadSrc('config.js', 'src/config.js');
const { extractVerifyUrl } = loadSrc('parsers.js', 'src/parsers.js');

const curlPath = process.argv[2] || path.join(process.cwd(), 'curl.txt');
const outDir = path.join(process.cwd(), 'captcha', 'dump');
const base = 'https://web.simple-mmo.com';
const verifyUrl = `${base}/i-am-not-a-bot?new_page=true`;

if (!fs.existsSync(curlPath)) {
  console.error(`Tidak ada ${curlPath}.`);
  console.error('Salin request /home dari DevTools (Copy as cURL) ke file itu, lalu jalankan lagi.');
  process.exit(1);
}

const parsed = parseCurl(fs.readFileSync(curlPath, 'utf8'));
if (!parsed.cookie) {
  console.error(`${curlPath} tidak memuat header Cookie. Salin request yang sudah login (mis. /home).`);
  process.exit(1);
}

const headers = {
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8',
  Referer: `${base}/travel`,
  'User-Agent':
    parsed.userAgent || 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36',
  Cookie: parsed.cookie,
  ...(parsed.extraHeaders || {}),
};

function dumpTags(html, re, label) {
  const list = [...html.matchAll(re)].map((m) => m[0]);
  console.log(`\n${list.length} tag <${label}>:`);
  list.forEach((t, i) => console.log(`  [${i}] ${t.slice(0, 400)}`));
  return list;
}

(async () => {
  fs.mkdirSync(outDir, { recursive: true });

  console.log(`GET ${verifyUrl}`);
  const res = await fetch(verifyUrl, { headers, redirect: 'manual' });
  const html = await res.text();
  fs.writeFileSync(path.join(outDir, 'page.html'), html);

  console.log(`Status: ${res.status}`);
  const loc = res.headers.get('location');
  if (loc) console.log(`Redirect: ${loc}`);
  const cf = res.headers.get('cf-mitigated');
  if (cf) console.log(`cf-mitigated: ${cf}`);
  console.log(`Panjang HTML: ${html.length} byte`);

  dumpTags(html, /<form\b[^>]*>/gi, 'form');
  dumpTags(html, /<input\b[^>]*>/gi, 'input');
  dumpTags(html, /<img\b[^>]*>/gi, 'img');

  const srcs = [...html.matchAll(/<img\b[^>]*src\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)]
    .map((m) => m[1] || m[2])
    .filter((s) => s && !s.startsWith('data:'));

  let saved = 0;
  for (const src of srcs) {
    try {
      const url = new URL(src, verifyUrl).toString();
      const r = await fetch(url, { headers: { ...headers, Accept: 'image/*' } });
      if (r.status !== 200) {
        console.log(`  lewat ${url} (HTTP ${r.status})`);
        continue;
      }
      const buf = Buffer.from(await r.arrayBuffer());
      const ext = (url.match(/\.(png|jpe?g|webp|gif)(?:$|\?)/i) || [, 'png'])[1].toLowerCase();
      fs.writeFileSync(path.join(outDir, `img-${saved++}.${ext}`), buf);
    } catch (e) {
      console.log(`  gagal ${src}: ${e.message}`);
    }
  }

  console.log(`\n${saved} gambar disimpan.`);
  console.log(`HTML: ${path.join(outDir, 'page.html')}`);
  console.log(`URL verifikasi terdeteksi: ${extractVerifyUrl(html, base)}`);

  const blok = [];
  if (res.status === 403 || res.status === 503) blok.push('Cloudflare menolak: cf_clearance/UA tidak cocok atau kedaluwarsa.');
  if (/\/login/.test(loc || '')) blok.push('Sesi habis: curl.txt harus dari request yang sudah login.');
  if (saved === 0 && res.status === 200) blok.push('Tidak ada gambar tersimpan: halaman mungkin bukan halaman captcha.');
  if (blok.length) {
    console.log('\nCatatan:');
    for (const b of blok) console.log(`  - ${b}`);
  }
})();
