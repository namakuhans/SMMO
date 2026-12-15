'use strict';

const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { errText } = require('./errors');
const { formatStatsLine } = require('./state');

const COLORS = {
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m',
  off: '\x1b[0m',
};

function createTerminal(opts = {}) {
  const getConfig = opts.getConfig || (() => null);
  const getState = opts.getState || (() => null);
  const isRunning = opts.isRunning || (() => true);
  const onLog = opts.onLog || null;
  const onSignalStop = opts.onSignalStop || (() => process.emit('SIGINT'));

  const recentLogs = [];
  let statusBarVisible = false;
  let terminalKeysActive = false;
  let keypressHandler = null;
  let activeController = null;
  let activePromptRl = null;
  let pendingVerify = null;

  function clearStatusBar() {
    if (!statusBarVisible || !process.stdout.isTTY) return;
    process.stdout.write('\r\x1b[2K');
    statusBarVisible = false;
  }

  function renderStatusBar() {
    const cfg = getConfig();
    const state = getState();
    if (!process.stdout.isTTY || !cfg || cfg.liveStats === false || activePromptRl || !isRunning() || !state) return;
    const s = state.stats || {};
    const tag = state.waitingVerify ? '[VERIF]' : state.paused ? '[PAUSED]' : '[RUN]';
    const raw =
      `${tag} Step:${s.steps || 0} M:${s.mine || 0} Ch:${s.chop || 0} Ca:${s.catch || 0} Sv:${s.salvage || 0} Gr:${s.grab || 0} ` +
      `Atk:${s.attacks || 0}(W:${s.fightsWon || 0}/L:${s.fightsLost || 0}) Q:${s.quests || 0} | [p]Pause [s]Stats [h]Help`;
    const cols = process.stdout.columns || 80;
    const maxLen = Math.max(20, cols - 1);
    const line = raw.length > maxLen ? raw.slice(0, maxLen) : raw;
    process.stdout.write(`\r\x1b[2K${COLORS.dim}${line}${COLORS.off}`);
    statusBarVisible = true;
  }

  function log(tag, msg, color = 'green') {
    const t = new Date().toLocaleTimeString('id-ID', { hour12: false });
    const entry = `${t} [${tag}] ${msg}`;
    recentLogs.push(entry);
    if (recentLogs.length > 30) recentLogs.shift();
    clearStatusBar();
    console.log(`${COLORS.dim}${t}${COLORS.off} ${COLORS.cyan}[${tag}]${COLORS.off} ${COLORS[color] || ''}${msg}${COLORS.off}`);
    if (onLog) onLog(entry, tag, msg, color);
    renderStatusBar();
  }

  function printStats() {
    const state = getState();
    log('Ringkasan', formatStatsLine(state ? state.stats : {}), 'cyan');
  }

  function notify(title, content) {
    const cfg = getConfig();
    if (!cfg || !cfg.notify) return;
    try {
      const p = spawn('termux-notification', ['--title', title, '--content', content], { stdio: 'ignore' });
      p.on('error', () => {});
    } catch (e) {
      /* Termux:API tidak ada, abaikan */
    }
  }

  function openInBrowser(url) {
    try {
      const p = spawn('termux-open-url', [url], { stdio: 'ignore' });
      p.on('error', () => {});
    } catch (e) {
      /* termux-open-url tidak ada, user buka URL manual */
    }
  }

  function enableKeys(controller) {
    if (controller) activeController = controller;
    if (!activeController || terminalKeysActive) return;
    if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') return;
    readline.emitKeypressEvents(process.stdin);
    try {
      process.stdin.setRawMode(true);
    } catch (e) {
      return;
    }
    process.stdin.resume();
    keypressHandler = (str, key) => {
      if (!key) return;
      if (key.ctrl && key.name === 'c') {
        onSignalStop();
        return;
      }
      const ch = String(key.name || str || '').toLowerCase();
      const state = getState();
      if (ch === 'p') {
        activeController.setPaused(!(state && state.paused), 'Terminal');
      } else if (ch === 's') {
        printStats();
      } else if (ch === 'r') {
        activeController
          .reload()
          .then((msg) => log('Config', msg, 'cyan'))
          .catch((e) => log('Config', `Gagal reload: ${errText(e)}`, 'red'));
      } else if (ch === 'g') {
        activeController.toggleFeature('autoGather', undefined, 'Terminal');
      } else if (ch === 'e') {
        activeController.toggleFeature('grabEventLoot', undefined, 'Terminal');
      } else if (ch === 'b') {
        activeController.toggleFeature('autobattle', undefined, 'Terminal');
      } else if (ch === 'h' || str === '?') {
        log('Hotkeys', '[p] Pause/Resume  [s] Stats  [r] Reload  [g] Gather  [e] GrabEvent  [b] Battle  [Ctrl+C] Keluar', 'cyan');
      }
    };
    process.stdin.on('keypress', keypressHandler);
    terminalKeysActive = true;
  }

  function disableKeys() {
    if (!terminalKeysActive) return;
    if (keypressHandler) {
      process.stdin.removeListener('keypress', keypressHandler);
      keypressHandler = null;
    }
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
      try {
        process.stdin.setRawMode(false);
      } catch (e) {
        /* abaikan */
      }
    }
    try {
      process.stdin.pause();
    } catch (e) {
      /* abaikan */
    }
    terminalKeysActive = false;
  }

  function resolvePendingVerify(action) {
    if (!pendingVerify) return false;
    const done = pendingVerify.resolve;
    pendingVerify = null;
    const rl = activePromptRl;
    activePromptRl = null;
    if (rl) {
      rl.close();
      if (process.stdout.isTTY) process.stdout.write('\r\x1b[2K');
    }
    if (action !== 'stop' && isRunning()) {
      enableKeys();
      renderStatusBar();
    }
    done(action);
    return true;
  }

  function promptVerify(promptText) {
    clearStatusBar();
    disableKeys();
    return new Promise((resolve) => {
      pendingVerify = { resolve };
      if (!process.stdin.isTTY) {
        log('Bot', promptText || 'Menunggu verifikasi selesai...', 'cyan');
        return;
      }
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      activePromptRl = rl;
      let answered = false;
      rl.on('SIGINT', () => {
        onSignalStop();
      });
      rl.on('close', () => {
        activePromptRl = null;
        if (!answered && pendingVerify) {
          resolvePendingVerify('stop');
        }
      });
      rl.question(promptText, () => {
        answered = true;
        activePromptRl = null;
        rl.close();
        resolvePendingVerify('resume');
      });
    });
  }

  function cleanup() {
    clearStatusBar();
    disableKeys();
    if (activePromptRl) {
      try {
        activePromptRl.close();
      } catch (e) {
        /* abaikan */
      }
      activePromptRl = null;
    }
  }

  return {
    log,
    getRecentLogs: (limit = 15) => recentLogs.slice(-limit),
    printStats,
    notify,
    openInBrowser,
    clearStatusBar,
    renderStatusBar,
    enableKeys,
    disableKeys,
    promptVerify,
    resolvePendingVerify,
    hasPendingVerify: () => Boolean(pendingVerify),
    cleanup,
  };
}

module.exports = {
  createTerminal,
};
