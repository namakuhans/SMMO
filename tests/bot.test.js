'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const mmo = require('../mmo.js');
const { DEFAULT_CONFIG } = require('../src/config');
const { ChallengeError } = require('../src/errors');
const { SimpleMMOClient } = require('../src/client');
const { formatStatsLine } = require('../src/state');
const { humanStepDelay } = require('../src/tasks/travel');

const ROOT = path.resolve(__dirname, '..');

function walkJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsFiles(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

describe('Modular bot architecture & Web GUI removal', () => {
  it('has removed webui.js and all webui references', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'webui.js')), false);
    assert.equal('webui' in DEFAULT_CONFIG, false);

    const filesToCheck = [
      path.join(ROOT, 'mmo.js'),
      path.join(ROOT, 'discord.js'),
      path.join(ROOT, 'package.json'),
      ...walkJsFiles(path.join(ROOT, 'src')),
    ];
    for (const f of filesToCheck) {
      const content = fs.readFileSync(f, 'utf8');
      assert.equal(/webui/i.test(content), false, `Found stray webui reference in ${f}`);
    }
  });

  it('preserves all backward-compatible exports on mmo.js', () => {
    const expectedExports = [
      'parsePlayer',
      'parsePlayerApi',
      'extractToken',
      'extractApiToken',
      'extractGameData',
      'extractVerifyUrl',
      'parseTravelEncounter',
      'parseAttack',
      'pickQuest',
      'parseListings',
      'extractItemName',
      'looksLikeChallenge',
      'stripHtml',
      'toInt',
      'isUrlExpired',
      'classifyGatherType',
      'extractGatherActionFromHtml',
      'isDefeatResponse',
      'parseSessionData',
      'parseSessionInput',
      'formatStatsLine',
      'createBot',
    ];
    for (const name of expectedExports) {
      assert.equal(typeof mmo[name], 'function', `Missing export ${name} on mmo.js`);
    }

    const line = formatStatsLine({
      steps: 10,
      mine: 2,
      chop: 3,
      catch: 1,
      salvage: 4,
      grab: 5,
      attacks: 7,
      fightsWon: 6,
      fightsLost: 1,
      quests: 8,
      jobs: 2,
      items: 9,
      bought: 1,
      verifications: 1,
    });
    assert.match(line, /Steps:10/);
    assert.match(line, /Mine:2 Chop:3 Catch:1 Salvage:4 Grab:5/);
    assert.match(line, /Atk:7\(W:6\/L:1\)/);
    assert.match(line, /Verif:1/);
  });

  it('generates clean DEFAULT_CONFIG without webui and exits cleanly when masterSwitch=false', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tesmmo-bot-'));
    try {
      const tmpCfg = path.join(tmpDir, 'config.json');
      const res = spawnSync(process.execPath, [path.join(ROOT, 'mmo.js'), tmpCfg], { encoding: 'utf8' });
      assert.equal(res.status, 0);
      const created = JSON.parse(fs.readFileSync(tmpCfg, 'utf8'));
      assert.equal('webui' in created, false);
      assert.equal(created.sessionFile, 'session.json');
      assert.equal(created.liveStats, true);
      assert.equal(created.autostep.grabEventLoot, true);
      assert.equal(created.autobattle.pauseOnDeath, true);

      created.general.masterSwitch = false;
      fs.writeFileSync(tmpCfg, JSON.stringify(created, null, 2));
      const code = await mmo.createBot(tmpCfg).start();
      assert.equal(code, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('keeps workspace config.json intact and valid JSON', () => {
    const cfgObj = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    assert.ok(cfgObj && typeof cfgObj === 'object');
  });

  it('computes natural human-like step delays across encounters, micro-breaks, and elapsed time', () => {
    const minRand = (min) => min;
    const maxRand = (_min, max) => max;

    assert.equal(humanStepDelay(4000, 'other', 0, minRand), 4000 + 180 + 180 + 4000); // minRand hits 1..20 === 1
    const normalNoBreak = (min, max) => (min === 1 && max === 20 ? 2 : min);
    assert.equal(humanStepDelay(4000, 'other', 0, normalNoBreak), 4360);
    assert.equal(humanStepDelay(4000, 'npc', 0, normalNoBreak), 4710);
    assert.equal(humanStepDelay(4000, 'material', 5000, normalNoBreak), 800);
    assert.equal(humanStepDelay(4000, 'item', 0, maxRand), 4000 + 1050 + 1300 + 1400);
  });
});

async function withMockServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tesmmo-verify-'));
  try {
    return await fn(baseUrl, tmpDir);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function writeTestConfig(tmpDir, baseUrl) {
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        baseUrl,
        cookie: 'simplemmo_session=test123',
        curlFile: '',
        sessionFile: '',
        pollIntervalMs: 500,
        minRequestGapMs: 10,
        verifyPollMs: 25,
        liveStats: false,
        notify: false,
        general: { masterSwitch: true, worldBossTimer: false },
        autostep: { enabled: true, autoGather: false, grabEventLoot: false },
        autobattle: { enabled: false },
        autoquest: { enabled: false },
        autojob: { enabled: false },
        marketbot: { enabled: false },
        discord: { enabled: false },
      },
      null,
      2
    )
  );
  return cfgPath;
}

async function waitForCondition(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function sendHomeOrApp(req, res) {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  if (pathname === '/home') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<meta name="csrf-token" content="tok1"><meta name="api-token" content="api1"><div>Home</div>');
    return true;
  }
  if (pathname === '/api/web-app') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        loggedin: true,
        username: 'Tester',
        level: 10,
        current_hp: 100,
        max_hp: 100,
        hp_percent: 100,
        energy: 5,
        max_energy: 5,
        quest_points: 5,
        max_quest_points: 5,
        gold: 100,
        total_steps: 50,
      })
    );
    return true;
  }
  return false;
}

describe('Auto-resume after captcha verification', () => {
  it('stops on 302 redirect to /i-am-not-a-bot without fetching it and attaches ChallengeError metadata', async () => {
    let verifyHits = 0;
    await withMockServer(
      (req, res) => {
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
        if (pathname.startsWith('/i-am-not-a-bot')) {
          verifyHits += 1;
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html>Verify</html>');
          return;
        }
        if (pathname === '/travel') {
          res.writeHead(302, { Location: '/i-am-not-a-bot?new_page=true' });
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (baseUrl, tmpDir) => {
        const client = new SimpleMMOClient(
          { ...DEFAULT_CONFIG, baseUrl, cookie: 'a=1', sessionFile: '', curlFile: '' },
          { configPath: path.join(tmpDir, 'config.json'), log: () => {} }
        );
        await assert.rejects(
          () => client.get('/travel'),
          (err) => {
            assert.equal(err instanceof ChallengeError, true);
            assert.equal(err.verifyUrl, `${baseUrl}/i-am-not-a-bot?new_page=true`);
            assert.deepEqual(err.meta, {
              method: 'GET',
              url: `${baseUrl}/travel`,
              status: 302,
              isCloudflare: false,
            });
            return true;
          }
        );
        assert.equal(verifyHits, 0);
      }
    );
  });

  it('auto-resumes in headless mode after GET redirect challenge clears, probing the verify page once', async () => {
    let travelGets = 0;
    let stepPosts = 0;
    let verifyHits = 0;

    await withMockServer(
      (req, res) => {
        if (sendHomeOrApp(req, res)) return;
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
        if (pathname.startsWith('/i-am-not-a-bot')) {
          verifyHits += 1;
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html>Verify</html>');
          return;
        }
        if (pathname === '/travel') {
          travelGets += 1;
          if (travelGets <= 3) {
            res.writeHead(302, { Location: '/i-am-not-a-bot?new_page=true' });
            res.end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end("<script>var x = { api_end_point: '/api/action/travel/4' };</script>");
          return;
        }
        if (pathname === '/api/action/travel/4' && req.method === 'POST') {
          stepPosts += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ text: '<p>Walked.</p>', heading: 'Travel', currentGold: 110, wait_length: 100 }));
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (baseUrl, tmpDir) => {
        const cfgPath = writeTestConfig(tmpDir, baseUrl);
        const bot = mmo.createBot(cfgPath);
        const startPromise = bot.start();
        try {
          await waitForCondition(() => {
            const snap = bot.getController()?.getSnapshot();
            return snap && !snap.waitingVerify && snap.stats.verifications === 1 && snap.stats.steps >= 1;
          }, 5000);
        } finally {
          bot.stop();
        }
        const code = await startPromise;
        assert.equal(code, 0);
        assert.equal(verifyHits, 1);
        assert.equal(travelGets >= 4, true);
        assert.equal(stepPosts >= 1, true);
      }
    );
  });

  it('auto-resumes after action-only HTTP 399 challenge without false-resuming on GET 200, probing the verify page once', async () => {
    let stepPosts = 0;
    let verifyHits = 0;

    await withMockServer(
      (req, res) => {
        if (sendHomeOrApp(req, res)) return;
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
        if (pathname.startsWith('/i-am-not-a-bot')) {
          verifyHits += 1;
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html>Verify</html>');
          return;
        }
        if (pathname === '/travel') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end("<script>var x = { api_end_point: '/api/action/travel/4' };</script>");
          return;
        }
        if (pathname === '/api/action/travel/4' && req.method === 'POST') {
          stepPosts += 1;
          if (stepPosts <= 2) {
            res.writeHead(399, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'Bot check', url: '/i-am-not-a-bot' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ text: '<p>Walked.</p>', heading: 'Travel', currentGold: 120, wait_length: 100 }));
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (baseUrl, tmpDir) => {
        const cfgPath = writeTestConfig(tmpDir, baseUrl);
        const bot = mmo.createBot(cfgPath);
        const startPromise = bot.start();
        try {
          await waitForCondition(() => {
            const snap = bot.getController()?.getSnapshot();
            return snap && !snap.waitingVerify && snap.stats.verifications === 1 && snap.stats.steps >= 1;
          }, 5000);
        } finally {
          bot.stop();
        }
        const code = await startPromise;
        assert.equal(code, 0);
        assert.equal(verifyHits, 1);
        assert.equal(stepPosts >= 3, true);
        assert.equal(fs.existsSync(path.join(tmpDir, 'debug_challenge.html')), false);
      }
    );
  });

  it('exits promptly with code 0 when bot.stop() is called during auto-verify probing', async () => {
    let travelGets = 0;
    let verifyHits = 0;

    await withMockServer(
      (req, res) => {
        if (sendHomeOrApp(req, res)) return;
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
        if (pathname.startsWith('/i-am-not-a-bot')) {
          verifyHits += 1;
          res.writeHead(200);
          res.end();
          return;
        }
        if (pathname === '/travel') {
          travelGets += 1;
          res.writeHead(302, { Location: '/i-am-not-a-bot' });
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (baseUrl, tmpDir) => {
        const cfgPath = writeTestConfig(tmpDir, baseUrl);
        const bot = mmo.createBot(cfgPath);
        const startPromise = bot.start();
        try {
          await waitForCondition(() => {
            const snap = bot.getController()?.getSnapshot();
            return snap && Boolean(snap.waitingVerify) && travelGets >= 2;
          }, 3000);
        } finally {
          bot.stop();
        }
        const t0 = Date.now();
        const code = await startPromise;
        assert.equal(code, 0);
        assert.equal(Date.now() - t0 < 1000, true);
        assert.equal(verifyHits, 1);
      }
    );
  });
});
