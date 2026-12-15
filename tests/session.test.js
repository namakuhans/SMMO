'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEFAULT_CONFIG } = require('../src/config');
const session = require('../src/session');
const { SimpleMMOClient } = require('../src/client');

describe('src/session.js & src/client.js', () => {
  it('parses native, Playwright cookie array, and flat map session formats', () => {
    const nativeJson = JSON.stringify({
      version: 1,
      savedAt: '2026-12-03T00:00:00.000Z',
      userAgent: 'TestUA/1.0',
      cookies: { simplemmo_session: 'abc', XSRF_TOKEN: 'xyz' },
    });
    const pNative = session.parseSessionData(nativeJson);
    assert.equal(pNative.format, 'native');
    assert.equal(pNative.userAgent, 'TestUA/1.0');
    assert.deepEqual(pNative.cookies, { simplemmo_session: 'abc', XSRF_TOKEN: 'xyz' });

    const futureSec = Math.floor(Date.now() / 1000) + 3600;
    const pastSec = Math.floor(Date.now() / 1000) - 3600;
    const pwArray = JSON.stringify([
      { name: 'sess', value: 'valid1', domain: '.simple-mmo.com', expires: futureSec },
      { name: 'sess_noexp', value: 'valid2', domain: 'web.simple-mmo.com', expires: -1 },
      { name: 'expired_c', value: 'old', domain: '.simple-mmo.com', expires: pastSec },
      { name: 'other_dom', value: 'evil', domain: 'example.com', expires: futureSec },
    ]);
    const pArray = session.parseSessionData(pwArray, 'https://web.simple-mmo.com');
    assert.equal(pArray.format, 'array');
    assert.deepEqual(pArray.cookies, { sess: 'valid1', sess_noexp: 'valid2' });

    const pFlat = session.parseSessionData(JSON.stringify({ a: '1', b: '2' }));
    assert.equal(pFlat.format, 'map');
    assert.deepEqual(pFlat.cookies, { a: '1', b: '2' });
  });

  it('parses cURL, raw Cookie headers, and JSON session inputs', () => {
    const inCurl = session.parseSessionInput(
      "curl 'https://web.simple-mmo.com/home' -H 'User-Agent: MyBrowser' -H 'Cookie: foo=bar; baz=qux'"
    );
    assert.equal(inCurl.userAgent, 'MyBrowser');
    assert.deepEqual(inCurl.cookies, { foo: 'bar', baz: 'qux' });

    const inHeader = session.parseSessionInput('Cookie: alpha=1; beta=2');
    assert.deepEqual(inHeader.cookies, { alpha: '1', beta: '2' });

    assert.throws(() => session.parseSessionInput('   '), /kosong/);
    assert.throws(() => session.parseSessionInput('not-a-cookie'), /tidak ditemukan|valid/i);
  });

  it('saves, loads (with curl.txt mtime precedence), updates on Set-Cookie, and clears session.json', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tesmmo-session-'));
    try {
      const cfgPath = path.join(tmpDir, 'config.json');
      const curlPath = path.join(tmpDir, 'curl.txt');
      const sessPath = path.join(tmpDir, 'session.json');
      const cfg = { ...DEFAULT_CONFIG, cookie: 'init=1', curlFile: 'curl.txt', sessionFile: 'session.json' };

      const client = new SimpleMMOClient(cfg, { configPath: cfgPath, log: () => {} });
      assert.equal(client.saveSession(true), true);
      assert.equal(fs.existsSync(sessPath), true);

      // Simulate newer curl.txt than session.json -> loadSessionFile() should defer to curl.txt
      fs.writeFileSync(curlPath, "curl 'https://web.simple-mmo.com/home' -H 'Cookie: from_curl=9'");
      const past = new Date(Date.now() - 60000);
      fs.utimesSync(sessPath, past, past);

      const client2 = new SimpleMMOClient(cfg, { configPath: cfgPath, log: () => {} });
      assert.equal(client2.loadSessionFile(), false);
      assert.equal(client2.loadSessionFile(true), true);
      assert.equal(client2.jar.get('init'), '1');

      // storeCookies auto-persists when cookies change
      client2.storeCookies({ getSetCookie: () => ['new_tok=xyz; Path=/; HttpOnly'] });
      const saved = JSON.parse(fs.readFileSync(sessPath, 'utf8'));
      assert.equal(saved.cookies.new_tok, 'xyz');

      client2.clearSession();
      assert.equal(fs.existsSync(sessPath), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
