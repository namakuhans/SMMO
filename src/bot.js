'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  ChallengeError,
  FatalError,
  RateLimitError,
  SessionError,
  SignatureError,
  errText,
} = require('./errors');
const {
  DEFAULT_CONFIG,
  EP,
  FEATURE_MAP,
  loadConfig,
  parseConfigFile,
  parseCurl,
  saveConfigPatch,
} = require('./config');
const { needsLogin, parseJson, randInt, sleep } = require('./parsers');
const { parseSessionInput } = require('./session');
const { SimpleMMOClient } = require('./client');
const { createBotState, createScheduler, invalidateSignedEndpoints } = require('./state');
const { createTerminal } = require('./terminal');
const { createHomeTask } = require('./tasks/home');
const { createTravelTask } = require('./tasks/travel');
const { createBattleTask } = require('./tasks/battle');
const { createQuestTask } = require('./tasks/quest');
const { createJobTask } = require('./tasks/job');
const { createMarketTask } = require('./tasks/market');
const { createBossTask } = require('./tasks/boss');
const captcha = require('./captcha');

const TASK_PAGE = {
  home: EP.webApp,
  step: EP.travel,
  battle: EP.battle,
  quest: EP.quests,
  job: EP.profession,
  market: EP.market,
  boss: EP.battle,
};

function getVerifyPollDelay(kind, attempt, baseMs) {
  if (kind === 'travel') {
    if (attempt < 6) return baseMs * 2;
    if (attempt < 12) return baseMs * 4;
    if (attempt < 18) return baseMs * 6;
    if (attempt < 28) return baseMs * 12;
    return Math.min(120000, baseMs * 24);
  }
  if (attempt < 24) return baseMs;
  if (attempt < 48) return baseMs * 3;
  return Math.min(60000, baseMs * 6);
}

function createBot(configPath = path.join(process.cwd(), 'config.json')) {
  let cfg = null;
  let client = null;
  let discordBridge = null;
  let scheduler = null;
  let controller = null;
  let travelTask = null;
  let running = true;
  let exitCode = 0;
  let pauseUntil = 0;
  let consecutiveErrors = 0;
  let lastRelogin = 0;
  let lastStopSignalAt = 0;

  const state = createBotState();

  function stopWith(code, message, color = 'red') {
    if (message) terminal.log('Bot', message, color);
    exitCode = code;
    running = false;
  }

  function handleStopSignal() {
    const now = Date.now();
    terminal.clearStatusBar();
    terminal.disableKeys();
    if (!running && now - lastStopSignalAt > 300) process.exit(130);
    lastStopSignalAt = now;
    if (!running) return;
    running = false;
    console.log('\nBerhenti...');
    terminal.resolvePendingVerify('stop');
  }

  const terminal = createTerminal({
    getConfig: () => cfg,
    getState: () => state,
    isRunning: () => running,
    onLog: (entry, tag, msg, color) => {
      if (discordBridge) {
        discordBridge.pushLog(entry, tag, msg, color);
        if (tag !== 'Discord') discordBridge.schedulePanelUpdate();
      }
    },
    onSignalStop: handleStopSignal,
  });

  function reloadCurlSession() {
    if (!cfg || !cfg.curlFile) return;
    const p = path.resolve(path.dirname(configPath), cfg.curlFile);
    if (!fs.existsSync(p)) return;
    const c = parseCurl(fs.readFileSync(p, 'utf8'));
    if (!c.cookie) return;
    if (c.cookie !== cfg.cookie) {
      client.jar.clear();
      client.loadCookieString(c.cookie);
      cfg.cookie = c.cookie;
      terminal.log('Config', `Cookie diperbarui dari ${cfg.curlFile}.`, 'cyan');
    }
    if (c.userAgent) cfg.userAgent = c.userAgent;
    if (c.extraHeaders) cfg.extraHeaders = c.extraHeaders;
  }

  function reloadAllConfig() {
    const prevCookie = cfg.cookie;
    const next = parseConfigFile(configPath, terminal.log);
    if (cfg.discord && next.discord) Object.assign(cfg.discord, next.discord);
    next.discord = cfg.discord || next.discord;
    cfg = next;
    client.cfg = cfg;
    if (cfg.cookie && cfg.cookie !== prevCookie) {
      client.jar.clear();
      client.loadCookieString(cfg.cookie);
    }
    client.loadSessionFile();
    invalidateSignedEndpoints(state);
  }

  function isVerifyPath(u) {
    try {
      const base = client ? client.base : DEFAULT_CONFIG.baseUrl;
      return /i-am-not-a-bot|captcha|\/challenge/i.test(new URL(u, base).pathname);
    } catch (err) {
      return true;
    }
  }

  async function probeGetChallenge(probeUrl) {
    const isApi = String(probeUrl || '').includes(EP.webApp);
    try {
      const res = await client.get(probeUrl, {
        referer: EP.home,
        accept: isApi ? 'application/json' : undefined,
      });
      if (needsLogin(res)) return { status: 'session' };
      if (isApi) {
        const data = parseJson(res, 'Cek verifikasi', client.base);
        return data.loggedin === 'true' || data.loggedin === true ? { status: 'clear' } : { status: 'session' };
      }
      if (res.status !== 200) return { status: 'error' };
      if (/href=["'][^"']*\/i-am-not-a-bot/i.test(res.text)) return { status: 'challenge' };
      return { status: 'clear' };
    } catch (err) {
      if (err instanceof ChallengeError) return { status: 'challenge' };
      if (err instanceof RateLimitError) return { status: 'ratelimit', retryAfterMs: err.retryAfterMs };
      if (err instanceof SessionError) return { status: 'session' };
      return { status: 'error' };
    }
  }

  async function selectVerifyProbe(e, failedTask) {
    if (e && e.meta && e.meta.method === 'GET' && e.meta.url && !isVerifyPath(e.meta.url)) {
      return { kind: 'get', url: e.meta.url };
    }
    const rawCandidates = [
      e && e.meta && e.meta.isCloudflare ? EP.home : null,
      failedTask ? TASK_PAGE[failedTask.name] : null,
      EP.travel,
      EP.webApp,
      EP.home,
    ];
    const seen = new Set();
    const candidates = [];
    for (const c of rawCandidates) {
      if (!c || seen.has(c) || isVerifyPath(c)) continue;
      seen.add(c);
      candidates.push(c);
    }
    for (const candidateUrl of candidates) {
      if (!running || !terminal.hasPendingVerify()) return null;
      const res = await probeGetChallenge(candidateUrl);
      if (res.status === 'challenge') return { kind: 'get', url: candidateUrl };
    }
    if (travelTask && ((failedTask && failedTask.name === 'step') || (cfg && cfg.autostep && cfg.autostep.enabled))) {
      return { kind: 'travel' };
    }
    return null;
  }

  async function probeTravelAction() {
    const before = client.requests;
    try {
      await travelTask.run();
      return client.requests > before ? { status: 'clear', ranTask: true } : { status: 'error' };
    } catch (err) {
      if (err instanceof ChallengeError) return { status: 'challenge' };
      if (err instanceof RateLimitError) return { status: 'ratelimit', retryAfterMs: err.retryAfterMs };
      if (err instanceof SignatureError) {
        invalidateSignedEndpoints(state);
        return { status: 'error' };
      }
      if (err instanceof SessionError) return { status: 'session' };
      return { status: 'error' };
    }
  }

  async function handleChallenge(e, failedTask = null) {
    const url = e.verifyUrl || `${client ? client.base : DEFAULT_CONFIG.baseUrl}/i-am-not-a-bot`;
    state.waitingVerify = { url, message: e.message };
    if (client && cfg.captcha && cfg.captcha.enabled !== false && cfg.captcha.autoSolve !== false) {
      terminal.log('Bot', 'Captcha muncul, mencoba solver otomatis...', 'yellow');
      let r = { ok: false, reason: 'error tak terduga' };
      try {
        r = await captcha.trySolve({
          client,
          cfg,
          verifyUrl: url,
          log: terminal.log,
          isRunning: () => running,
        });
      } catch (e) {
        r = { ok: false, reason: errText(e) };
      }
      if (r.ok && running) {
        state.waitingVerify = null;
        state.stats.verifications += 1;
        consecutiveErrors = 0;
        if (client.jar.size > 0) client.saveSession();
        invalidateSignedEndpoints(state);
        if (scheduler) scheduler.runNow('home');
        terminal.log(
          'Bot',
          `Captcha terpecahkan otomatis (skor ${Number(r.score).toFixed(3)}, ${r.attempts} percobaan). Melanjutkan.`,
          'green'
        );
        if (discordBridge) discordBridge.schedulePanelUpdate(true);
        terminal.renderStatusBar();
        return true;
      }
      if (!running) {
        stopWith(0, '', 'yellow');
        return false;
      }
      terminal.log('Bot', `Solver otomatis gagal: ${r.reason}. Lanjut manual.`, 'yellow');
    }
    
    terminal.notify('SimpleMMO Bot', 'Verifikasi manusia muncul. Selesaikan di browser, bot akan lanjut otomatis.');
    if (discordBridge && discordBridge.isReady()) {
      await discordBridge.notifyChallenge(e.message, url);
      discordBridge.schedulePanelUpdate(true);
    }
    terminal.log('Bot', `Muncul captcha / verifikasi manusia (${e.message}).`, 'yellow');
    terminal.log('Bot', `Buka di browser: ${url}`, 'cyan');
    if (process.stdin.isTTY) terminal.openInBrowser(url);

    let cancelled = false;
    let sleepTimer = null;
    let sleepDone = null;
    let inFlightProbe = null;
    let autoRanTask = false;

    const cancelSleep = () => {
      if (sleepTimer) {
        clearTimeout(sleepTimer);
        sleepTimer = null;
      }
      if (sleepDone) {
        const done = sleepDone;
        sleepDone = null;
        done();
      }
    };

    const waitCancellable = (ms) =>
      new Promise((resolve) => {
        if (cancelled || !running || !terminal.hasPendingVerify()) {
          resolve();
          return;
        }
        sleepDone = () => {
          sleepDone = null;
          sleepTimer = null;
          resolve();
        };
        sleepTimer = setTimeout(sleepDone, ms);
        if (typeof sleepTimer.unref === 'function') sleepTimer.unref();
      });

    const waitPromise = terminal.promptVerify(
      'Selesaikan verifikasi di browser (bot akan lanjut otomatis setelah terverifikasi, atau tekan Enter / klik tombol Discord; Ctrl+C berhenti): '
    );

    const autoLoop = (async () => {
      if (!client) return;
      const probe = await selectVerifyProbe(e, failedTask);
      if (cancelled || !running || !terminal.hasPendingVerify()) return;
      if (!probe) {
        if (!process.stdin.isTTY && !(discordBridge && discordBridge.isReady())) {
          terminal.resolvePendingVerify('no_probe');
        } else {
          terminal.log('Bot', 'Deteksi otomatis tidak tersedia untuk tantangan ini. Lanjutkan manual lewat Enter atau Discord.', 'yellow');
        }
        return;
      }

      const baseMs =
        Number(cfg && cfg.verifyPollMs) > 0
          ? Number(cfg.verifyPollMs)
          : Math.max(5000, Number(cfg && cfg.pollIntervalMs) || 5000);
      let attempt = 0;
      let nextDelay = getVerifyPollDelay(probe.kind, attempt, baseMs);

      while (!cancelled && running && terminal.hasPendingVerify()) {
        await waitCancellable(nextDelay);
        if (cancelled || !running || !terminal.hasPendingVerify()) break;

        try {
          reloadCurlSession();
        } catch (err) {
          /* abaikan error baca curl.txt */
        }

        const p = probe.kind === 'travel' ? probeTravelAction() : probeGetChallenge(probe.url);
        inFlightProbe = p;
        let res;
        try {
          res = await p;
        } finally {
          if (inFlightProbe === p) inFlightProbe = null;
        }

        if (cancelled || !running || !terminal.hasPendingVerify()) break;
        if (res.status === 'clear') {
          autoRanTask = Boolean(res.ranTask);
          terminal.resolvePendingVerify('auto');
          break;
        }
        attempt += 1;
        nextDelay =
          res.status === 'ratelimit' && res.retryAfterMs
            ? res.retryAfterMs
            : getVerifyPollDelay(probe.kind, attempt, baseMs);
      }
    })().catch(() => {});

    let action;
    try {
      action = await waitPromise;
      cancelled = true;
      cancelSleep();
      if (action !== 'stop' && inFlightProbe) {
        await inFlightProbe.catch(() => {});
      }
      if (action !== 'stop') {
        await autoLoop;
      }
    } finally {
      cancelled = true;
      cancelSleep();
    }

    state.waitingVerify = null;
    if (action === 'no_probe') {
      stopWith(3, `Muncul captcha / verifikasi manusia (${e.message}). Bot dihentikan. Selesaikan sendiri di ${url}, lalu jalankan ulang.`);
      return false;
    }
    if (action === 'stop' || !running) {
      stopWith(0, '', 'yellow');
      return false;
    }
    if (action === 'pause') {
      state.paused = true;
      terminal.log('Bot', 'Bot dijeda setelah verifikasi. Kirim /start di Discord untuk melanjutkan.', 'yellow');
      if (discordBridge) discordBridge.schedulePanelUpdate(true);
      terminal.renderStatusBar();
      return false;
    }
    state.stats.verifications += 1;
    try {
      reloadCurlSession();
    } catch (err) {
      /* abaikan error baca curl.txt */
    }
    if (client && client.jar.size > 0) client.saveSession();
    if (!autoRanTask) invalidateSignedEndpoints(state);
    consecutiveErrors = 0;
    if (scheduler) scheduler.runNow('home');
    if (action === 'auto') {
      terminal.notify('SimpleMMO Bot', 'Verifikasi captcha selesai. Bot dilanjutkan otomatis.');
      terminal.log('Bot', 'Verifikasi captcha terdeteksi selesai otomatis. Melanjutkan bot...', 'green');
    } else {
      terminal.log('Bot', 'Melanjutkan bot...', 'cyan');
    }
    if (discordBridge) discordBridge.schedulePanelUpdate(true);
    terminal.renderStatusBar();
    return true;
  }

  function buildController(homeTask, bossTask) {
    return {
      getSnapshot: () => ({
        running,
        paused: state.paused,
        pauseReason: state.pauseReason,
        waitingVerify: state.waitingVerify,
        player: state.player,
        stats: state.stats,
        cfg,
        lastBossText: state.lastBossText,
        recentLogs: terminal.getRecentLogs(15),
        sessionInfo: client ? client.getSessionInfo() : { exists: false, path: '', cookieCount: 0, savedAt: null },
      }),
      savePanelMessageId(id, channelId) {
        cfg.discord.panelMessageId = id;
        saveConfigPatch(configPath, 'discord', 'panelMessageId', id);
        if (channelId && !cfg.discord.panelChannelId) {
          cfg.discord.panelChannelId = channelId;
          saveConfigPatch(configPath, 'discord', 'panelChannelId', channelId);
        }
      },
      saveLogChannelId(channelId) {
        cfg.discord.logChannelId = channelId;
        saveConfigPatch(configPath, 'discord', 'logChannelId', channelId);
      },
      setPaused(flag, source = 'Discord', reason = '') {
        if (flag && terminal.hasPendingVerify()) {
          terminal.resolvePendingVerify('pause');
          return;
        }
        state.paused = Boolean(flag);
        state.pauseReason = state.paused ? reason : '';
        if (!state.paused && terminal.hasPendingVerify()) {
          terminal.resolvePendingVerify('resume');
          return;
        }
        terminal.log('Bot', state.paused ? `Bot dijeda via ${source}.` : `Bot dilanjutkan via ${source}.`, 'yellow');
        if (discordBridge) discordBridge.schedulePanelUpdate(true);
        terminal.renderStatusBar();
      },
      resumeVerification() {
        if (terminal.hasPendingVerify()) return terminal.resolvePendingVerify('resume');
        if (state.paused) {
          state.paused = false;
          state.pauseReason = '';
          terminal.log('Bot', 'Bot dilanjutkan setelah verifikasi.', 'cyan');
          if (discordBridge) discordBridge.schedulePanelUpdate(true);
          terminal.renderStatusBar();
          return true;
        }
        return false;
      },
      toggleFeature(feature, enabled, source = 'Discord') {
        const target = FEATURE_MAP[feature];
        if (!target) throw new Error(`Fitur tidak dikenal: ${feature}`);
        const [section, key, taskName] = target;
        const nextVal = typeof enabled === 'boolean' ? enabled : !cfg[section][key];
        cfg[section][key] = nextVal;
        saveConfigPatch(configPath, section, key, nextVal);
        if (nextVal && scheduler) scheduler.runNow(taskName);
        terminal.log('Config', `${feature} -> ${nextVal ? 'AKTIF' : 'NONAKTIF'} (via ${source})`, 'cyan');
        if (discordBridge) discordBridge.schedulePanelUpdate(true);
        terminal.renderStatusBar();
        return { feature, enabled: nextVal };
      },
      async checkBoss() {
        await bossTask.run();
        return state.lastBossText;
      },
      async reload() {
        reloadAllConfig();
        await homeTask.refreshHome();
        const p = state.player;
        return `Konfigurasi & sesi dimuat ulang. ${p.username || 'Player'} Lv.${p.level} | HP ${p.healthPercent}% | Gold ${Number.isNaN(p.gold) ? '?' : p.gold.toLocaleString()}`;
      },
      async saveSessionInput(raw) {
        const parsed = parseSessionInput(raw, cfg.baseUrl);
        client.jar.clear();
        client.loadCookieMap(parsed.cookies);
        if (parsed.userAgent) cfg.userAgent = parsed.userAgent;
        if (parsed.extraHeaders && Object.keys(parsed.extraHeaders).length > 0) {
          cfg.extraHeaders = { ...(cfg.extraHeaders || {}), ...parsed.extraHeaders };
        }
        client.loadedFromSession = true;
        client.saveSession(true);
        invalidateSignedEndpoints(state);
        await homeTask.refreshHome();
        const p = state.player;
        const msg = `Sesi disimpan (${client.jar.size} cookie). ${p.username || 'Player'} Lv.${p.level}`;
        terminal.log('Session', msg, 'cyan');
        if (discordBridge) discordBridge.schedulePanelUpdate(true);
        return msg;
      },
      clearSession() {
        client.clearSession();
        terminal.log('Session', 'File session.json dihapus.', 'yellow');
        if (discordBridge) discordBridge.schedulePanelUpdate(true);
      },
      getLogs: (limit = 15) => terminal.getRecentLogs(limit),
    };
  }

  async function runTask(t, homeTask) {
    try {
      await t.run();
      consecutiveErrors = 0;
    } catch (e) {
      if (e instanceof ChallengeError) {
        const resumed = await handleChallenge(e, t);
        if (resumed) t.nextAt = Math.max(t.nextAt, Date.now() + 1500);
        return;
      }
      if (e instanceof FatalError) return stopWith(2, e.message);
      if (e instanceof RateLimitError) {
        const waitMs = e.retryAfterMs || 15000;
        terminal.log(t.name, `Kena rate limit, menunggu ${Math.round(waitMs / 1000)} detik.`, 'red');
        pauseUntil = Date.now() + waitMs;
        return;
      }
      if (e instanceof SignatureError) {
        invalidateSignedEndpoints(state);
        terminal.log(t.name, 'Signed URL kedaluwarsa, menyegarkan halaman...', 'yellow');
        t.nextAt = Date.now() + 1000;
        return;
      }
      if (e instanceof SessionError && Date.now() - lastRelogin > 300000) {
        lastRelogin = Date.now();
        terminal.log('Login', 'Sesi habis, mencoba login ulang...', 'yellow');
        try {
          await homeTask.ensureSession();
          return;
        } catch (e2) {
          if (e2 instanceof FatalError) return stopWith(2, e2.message);
          if (e2 instanceof ChallengeError) {
            const resumed = await handleChallenge(e2, t);
            if (resumed) t.nextAt = Math.max(t.nextAt, Date.now() + 1500);
            return;
          }
        }
      }
      consecutiveErrors += 1;
      terminal.log(t.name, `Gagal: ${errText(e)} (percobaan ke-${consecutiveErrors})`, 'red');
      t.nextAt = Date.now() + 10000;
      if (consecutiveErrors >= 15) stopWith(1, 'Terlalu banyak error beruntun, bot dihentikan.');
    }
  }

  async function start() {
    if (typeof fetch !== 'function') {
      console.error('Butuh Node.js 18 atau lebih baru. Di Termux: pkg upgrade && pkg install nodejs');
      return 1;
    }
    cfg = loadConfig(configPath, terminal.log);
    if (!cfg.general.masterSwitch) {
      console.log('masterSwitch dimatikan di config.json. Bot idle.');
      return 0;
    }

    client = new SimpleMMOClient(cfg, {
      configPath,
      log: terminal.log,
    });
    client.loadSessionFile();

    const ctx = {
      getConfig: () => cfg,
      client,
      state,
      terminal,
      getDiscord: () => discordBridge,
      getScheduler: () => scheduler,
      isRunning: () => running,
    };

    const homeTask = createHomeTask(ctx);
    const battleTask = createBattleTask(ctx);
    travelTask = createTravelTask(ctx);
    const questTask = createQuestTask(ctx);
    const jobTask = createJobTask(ctx);
    const marketTask = createMarketTask(ctx);
    const bossTask = createBossTask(ctx, battleTask);

    scheduler = createScheduler([
      { name: 'home', enabled: () => true, run: homeTask.run },
      { name: 'battle', enabled: () => cfg.autobattle.enabled, run: battleTask.run },
      { name: 'step', enabled: () => cfg.autostep.enabled, run: travelTask.run },
      { name: 'quest', enabled: () => cfg.autoquest.enabled, run: questTask.run },
      { name: 'job', enabled: () => cfg.autojob.enabled, run: jobTask.run },
      { name: 'market', enabled: () => cfg.marketbot.enabled, run: marketTask.run },
      { name: 'boss', enabled: () => cfg.general.worldBossTimer, run: bossTask.run },
    ]);

    controller = buildController(homeTask, bossTask);

    const onSigInt = () => handleStopSignal();
    const onSigTerm = () => handleStopSignal();
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);

    terminal.log('Bot', 'SimpleMMO Bot (Termux) mulai. Tekan [h] untuk bantuan hotkey, Ctrl+C untuk berhenti.', 'cyan');

    try {
      if (cfg.discord && cfg.discord.enabled) {
        if (!cfg.discord.token) {
          terminal.log('Discord', 'discord.enabled = true tetapi token kosong, integrasi Discord dilewati.', 'yellow');
        } else {
          const { createDiscordBridge } = require('./discord');
          discordBridge = createDiscordBridge(cfg.discord, controller, { log: terminal.log });
          await discordBridge.start();
        }
      }

      terminal.enableKeys(controller);
      terminal.renderStatusBar();

      while (running) {
        if (state.paused) {
          await sleep(500);
          continue;
        }
        try {
          await homeTask.ensureSession();
          await homeTask.refreshHome();
          break;
        } catch (e) {
          if (e instanceof ChallengeError) {
            if (!(await handleChallenge(e)) && !state.paused) return exitCode;
          } else {
            throw e;
          }
        }
      }
      if (!running) return exitCode;

      const p = state.player;
      terminal.log(
        'Status',
        `${p.username || 'Player'} Lv.${p.level} | HP ${p.healthPercent}%, energi ${p.energy}/${p.maxEnergy}, QP ${p.questPoints}/${p.maxQuestPoints}, gold ${Number.isNaN(p.gold) ? '?' : p.gold.toLocaleString()}, total langkah ${Number.isNaN(p.totalSteps) ? '?' : p.totalSteps.toLocaleString()}`,
        'cyan'
      );
      if (discordBridge && discordBridge.isReady()) await discordBridge.syncPanel(true);

      scheduler.schedule('home', cfg.pollIntervalMs);

      while (running) {
        if (state.paused) {
          await sleep(500);
          continue;
        }
        const now = Date.now();
        if (now < pauseUntil) {
          await sleep(500);
          continue;
        }
        const { active, due } = scheduler.pickDue(now);
        if (due) {
          const before = client.requests;
          await runTask(due, homeTask);
          if (running && client.requests !== before) await sleep(cfg.minRequestGapMs + randInt(0, 400));
        } else {
          await sleep(scheduler.nextWakeDelay(active, now));
        }
      }

      terminal.printStats();
      return exitCode;
    } catch (e) {
      if (discordBridge && discordBridge.isReady()) await discordBridge.notifyFatal(errText(e));
      if (e instanceof ChallengeError) {
        terminal.notify('SimpleMMO Bot', 'Captcha / verifikasi muncul. Bot berhenti.');
        terminal.log(
          'Bot',
          `Muncul captcha / verifikasi manusia (${e.message}). Bot dihentikan. Selesaikan sendiri di browser, lalu jalankan ulang.`,
          'red'
        );
        return 3;
      }
      terminal.log('FATAL', errText(e), 'red');
      return e instanceof FatalError ? 2 : 1;
    } finally {
      process.removeListener('SIGINT', onSigInt);
      process.removeListener('SIGTERM', onSigTerm);
      terminal.cleanup();
      if (discordBridge) {
        if (discordBridge.isReady()) {
          running = false;
          await discordBridge.flushLogs().catch(() => {});
          await discordBridge.syncPanel(true).catch(() => {});
        }
        discordBridge.stop();
      }
    }
  }

  function stop() {
    if (!running) return;
    running = false;
    terminal.clearStatusBar();
    terminal.disableKeys();
    terminal.resolvePendingVerify('stop');
  }

  return {
    start,
    stop,
    getController: () => controller,
  };
}

module.exports = {
  createBot,
};
