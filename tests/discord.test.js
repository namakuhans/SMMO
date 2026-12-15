'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const discordCompat = require('../discord.js');
const discordSrc = require('../src/discord');

function validateComponentsV2(payload) {
  assert.ok(payload && typeof payload === 'object');
  assert.equal((payload.flags & discordSrc.IS_COMPONENTS_V2) === discordSrc.IS_COMPONENTS_V2, true, 'Missing IS_COMPONENTS_V2 flag');
  assert.ok(Array.isArray(payload.components) && payload.components.length >= 1);

  let totalComponents = 0;
  let totalTextChars = 0;
  const customIds = new Set();

  function walk(node, depth = 0) {
    assert.ok(node && typeof node === 'object', 'Component must be object');
    totalComponents += 1;

    if (depth > 0) {
      assert.notEqual(node.type, 17, 'Container (type 17) must not be nested inside another component');
    }

    if (node.type === 10) {
      assert.equal(typeof node.content, 'string');
      totalTextChars += node.content.length;
    }

    if (node.type === 2) {
      if (node.style === 5) {
        assert.equal(typeof node.url, 'string');
        assert.equal(node.custom_id, undefined);
      } else {
        assert.equal(typeof node.custom_id, 'string');
        assert.equal(customIds.has(node.custom_id), false, `Duplicate custom_id: ${node.custom_id}`);
        customIds.add(node.custom_id);
      }
    }

    if (node.type === 1) {
      assert.ok(Array.isArray(node.components));
      assert.ok(node.components.length >= 1 && node.components.length <= 5, `ActionRow has ${node.components.length} components`);
      for (const child of node.components) walk(child, depth + 1);
      return;
    }

    if (node.type === 9) {
      assert.ok(Array.isArray(node.components));
      assert.ok(node.components.length >= 1 && node.components.length <= 3, `Section has ${node.components.length} text blocks`);
      for (const child of node.components) {
        assert.equal(child.type, 10, 'Section children must be Text Display (type 10)');
        walk(child, depth + 1);
      }
      assert.ok(node.accessory && (node.accessory.type === 2 || node.accessory.type === 11), 'Section requires Button (2) or Thumbnail (11) accessory');
      walk(node.accessory, depth + 1);
      return;
    }

    if (Array.isArray(node.components)) {
      for (const child of node.components) walk(child, depth + 1);
    }
  }

  for (const root of payload.components) {
    walk(root, 0);
  }

  assert.ok(totalComponents <= 40, `Too many components: ${totalComponents} (max 40)`);
  assert.ok(totalTextChars <= 4000, `Too many text chars: ${totalTextChars} (max 4000)`);
  return { totalComponents, totalTextChars, customIds };
}

function collectActionRows(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.type === 1) out.push(node);
  if (Array.isArray(node.components)) {
    for (const child of node.components) collectActionRows(child, out);
  }
  return out;
}

describe('src/discord & discord.js compatibility facade', () => {
  it('re-exports Discord helpers identically from root discord.js', () => {
    assert.equal(discordCompat.createDiscordBridge, discordSrc.createDiscordBridge);
    assert.equal(discordCompat.buildPanelPayload, discordSrc.buildPanelPayload);
    assert.equal(discordCompat.buildVerifyPayload, discordSrc.buildVerifyPayload);
    assert.equal(discordCompat.buildDeathPayload, discordSrc.buildDeathPayload);
    assert.equal(discordCompat.buildContainerMessage, discordSrc.buildContainerMessage);
    assert.equal(discordCompat.renderProgressBar, discordSrc.renderProgressBar);
    assert.equal(discordCompat.COMMANDS, discordSrc.COMMANDS);
  });

  it('renders progress bars cleanly across normal, clamped, and NaN values', () => {
    assert.equal(discordSrc.renderProgressBar(0), '░░░░░░░░░░');
    assert.equal(discordSrc.renderProgressBar(50), '█████░░░░░');
    assert.equal(discordSrc.renderProgressBar(100), '██████████');
    assert.equal(discordSrc.renderProgressBar(150), '██████████');
    assert.equal(discordSrc.renderProgressBar(-20), '░░░░░░░░░░');
    assert.equal(discordSrc.renderProgressBar(NaN), '──────────');
    assert.equal(discordSrc.renderProgressBar(undefined), '──────────');
    assert.equal(discordSrc.renderProgressBar(null), '──────────');
  });

  it('includes all 10 features in /toggle choices and validates all panel states against Components V2 limits', () => {
    const toggleCmd = discordSrc.COMMANDS.find((c) => c.name === 'toggle');
    const toggleValues = new Set(toggleCmd.options[0].choices.map((ch) => ch.value));
    const expectedFeatures = [
      'autostep',
      'autoGather',
      'grabEventLoot',
      'autobattle',
      'autoBattleArena',
      'pauseOnDeath',
      'autoquest',
      'autojob',
      'marketbot',
      'worldBossTimer',
    ];
    for (const f of expectedFeatures) {
      assert.ok(toggleValues.has(f), `Missing /toggle choice for ${f}`);
    }

    const allOnCfg = {
      general: { worldBossTimer: true },
      autostep: { enabled: true, autoGather: true, grabEventLoot: true },
      autobattle: { enabled: true, autoBattleArena: true, pauseOnDeath: true },
      autoquest: { enabled: true },
      autojob: { enabled: true },
      marketbot: { enabled: true },
    };

    const baseSnap = {
      running: true,
      paused: false,
      pauseReason: '',
      waitingVerify: null,
      player: { username: 'Hero', level: 10, healthPercent: 80, energy: 5, maxEnergy: 5, questPoints: 3, maxQuestPoints: 5, gold: 1000, totalSteps: 500 },
      stats: { steps: 12, gathered: 5, mine: 1, chop: 1, catch: 1, salvage: 1, grab: 1, attacks: 3, fightsWon: 2, fightsLost: 1, quests: 4, jobs: 1, items: 2, bought: 0, verifications: 1 },
      cfg: allOnCfg,
      lastBossText: 'Boss test',
      recentLogs: ['log 1'],
    };

    // 1) Running panel: only player section and feature buttons, no status icons, no refresh/reload
    const runningPanel = discordSrc.buildPanelPayload(baseSnap, false);
    const runMeta = validateComponentsV2(runningPanel);
    assert.equal(runMeta.customIds.has('mmo_refresh'), false);
    assert.equal(runMeta.customIds.has('mmo_reload'), false);
    assert.equal(runMeta.customIds.has('mmo_stop'), false);
    assert.equal(runMeta.customIds.has('mmo_boss'), false);

    const panelRows = collectActionRows(runningPanel.components[0]);
    assert.equal(panelRows.length, 2);
    const featureButtons = [...panelRows[0].components, ...panelRows[1].components];
    assert.equal(featureButtons.length, 10);
    for (const btn of featureButtons) {
      assert.equal(btn.style, 3);
      assert.match(btn.label, /: ON$/);
    }

    // 2) Paused / stopped / waitingVerify panels keep accent colors and only player + feature buttons
    const pausedPanel = discordSrc.buildPanelPayload(
      { ...baseSnap, paused: true, pauseReason: 'Karakter mati melawan Slime' },
      false
    );
    validateComponentsV2(pausedPanel);
    assert.equal(pausedPanel.components[0].accent_color, 0xf59e0b);

    const stoppedPanel = discordSrc.buildPanelPayload({ ...baseSnap, running: false }, false);
    validateComponentsV2(stoppedPanel);
    assert.equal(stoppedPanel.components[0].accent_color, 0xef4444);

    // 3) Full rich snapshot (HP/maxHP, EXP, Bank, Diamonds) without stats/boss/activity/status icons
    const richPanel = discordSrc.buildPanelPayload(
      {
        ...baseSnap,
        player: { ...baseSnap.player, health: 80, maxHealth: 100, expPercent: 64, bank: 5000, diamonds: 12 },
        sessionInfo: { exists: true, cookieCount: 4 },
        recentLogs: ['l1', 'l2', 'l3', 'l4 ```inject```', 'l5'],
      },
      false
    );
    const richMeta = validateComponentsV2(richPanel);
    const richText = JSON.stringify(richPanel);
    assert.equal(richText.includes('`'), false);
    assert.match(richText, /Hero \(Lv\.10\)/);
    assert.match(richText, /80\/100/);
    assert.match(richText, /EXP:\*\* .*64%/);
    assert.match(richText, /Bank:\*\* 5,000/);
    assert.match(richText, /Diamonds:\*\* 12/);
    assert.equal(richText.includes('Statistik Sesi'), false);
    assert.equal(richText.includes('World Boss'), false);
    assert.equal(richText.includes('Aktivitas Terbaru'), false);
    assert.equal(richText.includes('Control Panel'), false);
    assert.equal(/(?:🟢|🔴|🟡|⏸️|🔵)/.test(richText), false);
    assert.equal(richMeta.customIds.has('mmo_refresh'), false);
    assert.equal(richMeta.customIds.has('mmo_reload'), false);
  });

  it('builds structured verify, death, and generic container payloads cleanly with optional user tags', () => {
    const verifyWithUrl = discordSrc.buildVerifyPayload('Checkpoint', 'https://web.simple-mmo.com/i-am-not-a-bot');
    validateComponentsV2(verifyWithUrl);
    assert.equal(verifyWithUrl.allowed_mentions, undefined);

    const verifyTagged = discordSrc.buildVerifyPayload('Checkpoint', 'https://web.simple-mmo.com/i-am-not-a-bot', '758224726526656513, invalid, 12345');
    validateComponentsV2(verifyTagged);
    assert.deepEqual(verifyTagged.allowed_mentions, { users: ['758224726526656513', '12345'] });
    assert.match(JSON.stringify(verifyTagged), /<@758224726526656513> <@12345>/);

    const verifyNoUrl = discordSrc.buildVerifyPayload('Checkpoint', null, ['758224726526656513']);
    validateComponentsV2(verifyNoUrl);
    assert.deepEqual(verifyNoUrl.allowed_mentions, { users: ['758224726526656513'] });
    assert.match(JSON.stringify(verifyNoUrl), /<@758224726526656513>/);

    const deathPaused = discordSrc.buildDeathPayload('Goblin King', 'HP reached 0', true);
    const dpMeta = validateComponentsV2(deathPaused);
    assert.ok(dpMeta.customIds.has('mmo_start'));
    assert.equal(deathPaused.components[0].components[0].type, 9);

    const deathUnpaused = discordSrc.buildDeathPayload('Goblin King', 'HP reached 0', false);
    validateComponentsV2(deathUnpaused);

    const generic = discordSrc.buildContainerMessage('Judul', 'Isi pesan', 0x3b82f6, [], true);
    validateComponentsV2(generic);
    assert.equal((generic.flags & discordSrc.EPHEMERAL) !== 0 || generic.flags === (discordSrc.IS_COMPONENTS_V2 | 64), true);
  });

  it('routes logs to separate logChannelId, supports /logchannel, and tags ownerId on captcha', async () => {
    assert.ok(discordSrc.COMMANDS.some((c) => c.name === 'logchannel'));

    const requests = [];
    let activeSocket = null;
    class FakeWebSocket {
      constructor() {
        this.readyState = 1;
        this.listeners = new Map();
        activeSocket = this;
        queueMicrotask(() => {
          this.emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60000 } }) });
          this.emit('message', {
            op: 0,
            t: 'READY',
            data: JSON.stringify({
              op: 0,
              t: 'READY',
              s: 1,
              d: { session_id: 'sess1', application: { id: 'app1' }, user: { username: 'TestBot' } },
            }),
          });
        });
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      emit(type, ev) {
        for (const fn of this.listeners.get(type) || []) fn(ev);
      }
      send() {}
      close(code = 1000) {
        this.readyState = 3;
        this.emit('close', { code });
      }
    }

    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) : null;
        requests.push({ method: req.method, url: req.url, body: parsed });
        if (req.url === '/gateway/bot') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ url: 'wss://mock.gateway' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg1' }));
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const savedLogs = [];
    const cfg = {
      token: 'tok',
      panelChannelId: '111',
      panelMessageId: '999',
      logChannelId: '',
      ownerId: '758224726526656513',
    };
    const bridge = discordSrc.createDiscordBridge(
      cfg,
      {
        getSnapshot: () => ({ running: true, paused: false, cfg, player: {}, stats: {}, recentLogs: [] }),
        saveLogChannelId: (id) => savedLogs.push(id),
        getLogs: () => [],
      },
      { apiBase: `http://127.0.0.1:${port}`, WebSocketImpl: FakeWebSocket, log: () => {} }
    );

    try {
      await bridge.start();

      // When logChannelId is empty, logs are not sent, but captcha notification falls back to panelChannelId with tag
      bridge.pushLog('ignored log', 'Step');
      await bridge.flushLogs();
      assert.equal(requests.some((r) => r.url === '/channels/111/messages'), false);

      await bridge.notifyChallenge('Bot check', 'https://web.simple-mmo.com/i-am-not-a-bot');
      const fallbackCaptcha = requests.find((r) => r.method === 'POST' && r.url === '/channels/111/messages');
      assert.ok(fallbackCaptcha);
      assert.deepEqual(fallbackCaptcha.body.allowed_mentions, { users: ['758224726526656513'] });
      assert.match(JSON.stringify(fallbackCaptcha.body), /<@758224726526656513>/);

      // Configure separate log channel via /logchannel interaction
      activeSocket.emit('message', {
        data: JSON.stringify({
          op: 0,
          t: 'INTERACTION_CREATE',
          s: 2,
          d: {
            id: 'int1',
            token: 'itok1',
            type: 2,
            channel_id: '222',
            user: { id: '758224726526656513' },
            data: { name: 'logchannel', options: [] },
          },
        }),
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(cfg.logChannelId, '222');
      assert.deepEqual(savedLogs, ['222']);

      // All non-Discord logs (including Step) route to separate log channel 222 as clean embeds without backticks or clock time
      bridge.pushLog('12:00 [Discord] Ignored internal log', 'Discord', 'Ignored internal log', 'cyan');
      bridge.pushLog('12:01 [Step] Walked past `tree`', 'Step', 'Walked past `tree`', 'green');
      bridge.pushLog('12:02 [step] Gagal: timeout ```err```', 'step', 'Gagal: timeout ```err```', 'red');
      await bridge.flushLogs();
      const logPost = requests.find((r) => r.method === 'POST' && r.url === '/channels/222/messages');
      assert.ok(logPost);
      assert.equal(Array.isArray(logPost.body.embeds), true);
      assert.equal(logPost.body.embeds.length, 1);
      assert.equal(logPost.body.embeds[0].color, 0xef4444);
      assert.equal(logPost.body.embeds[0].timestamp, undefined);
      assert.equal(JSON.stringify(logPost.body).includes('`'), false);
      assert.equal(/(?:🟢|🔴|🟡|🔵)/.test(logPost.body.embeds[0].description), false);
      assert.equal(/12:0[012]/.test(logPost.body.embeds[0].description), false);
      assert.equal(logPost.body.embeds[0].description.includes('Discord'), false);
      assert.match(logPost.body.embeds[0].description, /\*\*Step\*\* — Walked past tree/);
      assert.match(logPost.body.embeds[0].description, /\*\*step\*\* — Gagal: timeout err/);

      await bridge.notifyChallenge('Bot check 2', 'https://web.simple-mmo.com/i-am-not-a-bot');
      const logCaptcha = requests.filter((r) => r.method === 'POST' && r.url === '/channels/222/messages').pop();
      assert.ok(logCaptcha);
      assert.deepEqual(logCaptcha.body.allowed_mentions, { users: ['758224726526656513'] });
      assert.match(JSON.stringify(logCaptcha.body), /<@758224726526656513>/);
    } finally {
      bridge.stop();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('builds log embeds cleanly without backticks, status icons, or clock time', () => {
    const { buildLogEmbedPayload } = discordSrc;
    const embedPayload = buildLogEmbedPayload(['12:00 [Step] +10 gold `bonus`'], '📋 Log Terbaru', true);
    assert.equal(embedPayload.flags, discordCompat.EPHEMERAL || 64);
    assert.equal(embedPayload.embeds[0].timestamp, undefined);
    assert.equal(JSON.stringify(embedPayload).includes('`'), false);
    assert.equal(/(?:🟢|🔴|🟡|🔵)/.test(embedPayload.embeds[0].description), false);
    assert.equal(embedPayload.embeds[0].description.includes('12:00'), false);
    assert.match(embedPayload.embeds[0].description, /\*\*Step\*\* — \+10 gold bonus/);
  });
});
