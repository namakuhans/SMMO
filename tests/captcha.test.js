'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const captcha = require('../src/captcha');

function encodePng(w, h, paint) {
  const px = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = paint(x, y);
      const p = (y * w + x) * 4;
      px[p] = px[p + 1] = px[p + 2] = v ? 0 : 255;
      px[p + 3] = v ? 255 : 0;
    }
  }
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    px.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const square = (x, y) => x > 8 && x < 28 && y > 8 && y < 28;
const circle = (x, y) => (x - 18) ** 2 + (y - 18) ** 2 < 100;
const bar = (x, y) => y > 14 && y < 22;
const mk = (p) => captcha.toMask(captcha.decodePng(encodePng(36, 36, p)));

describe('src/captcha.js', () => {
  it('decode PNG RGBA ke piksel', () => {
    const img = captcha.decodePng(encodePng(36, 36, square));
    assert.equal(img.width, 36);
    assert.equal(img.data[3], 0);
    assert.equal(img.data[(18 * 36 + 18) * 4 + 3], 255);
  });

  it('memilih bentuk identik meski posisi dan rotasi berbeda', () => {
    const shadow = mk((x, y) => square(x - 6, y + 2));
    const ranked = captcha.rankIcons(shadow, [
      { uid: 'bar', mask: mk(bar) },
      { uid: 'circle', mask: mk(circle) },
      { uid: 'square', mask: mk(square) },
    ]);
    assert.equal(ranked[0].icon.uid, 'square');
    assert.ok(ranked[0].score > ranked[1].score + 0.1);
  });

  it('mengenali section, csrf, hash pilihan, dan siluet', () => {
    const html = `
      <section id="journey-checkpoint" class="journey-checkpoint" x-data="{}"
        data-submit-url="/api/journey/waypoint" data-csrf-token="tok123">
        <div class="journey-checkpoint__choices">
          <button type="button" data-journey-choice="hashA"><img class="journey-checkpoint__image" src="/journey/waypoint/picture?uid=0"></button>
          <button type="button" data-journey-choice="hashB"><img class="journey-checkpoint__image" src="/journey/waypoint/picture?uid=1"></button>
        </div>
        <div class="journey-checkpoint__drop"><img class="journey-checkpoint__image journey-checkpoint__shadow" src="/journey/waypoint/picture?uid=shadow"></div>
      </section>`;
    const p = captcha.parseChallenge(html, 'https://web.simple-mmo.com/i-am-not-a-bot?new_page=true');
    assert.equal(p.submitUrl, 'https://web.simple-mmo.com/api/journey/waypoint');
    assert.equal(p.csrfToken, 'tok123');
    assert.equal(p.icons.length, 2);
    assert.equal(p.icons[1].hash, 'hashB');
    assert.equal(p.icons[1].uid, '1');
    assert.match(p.shadow.url, /uid=shadow$/);
  });

  it('mengabaikan halaman tanpa widget', () => {
    assert.equal(captcha.parseChallenge('<form action="/search" method="GET"></form>', 'https://x'), null);
  });
});