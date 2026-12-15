'use strict';

/*
 * Integrasi Discord Bot (Components V2) untuk SimpleMMO Bot.
 * Memakai Node.js WebSocket (Gateway v10, intents: 0) dan fetch (REST API v10).
 * - Panel interaktif Container V2 di-update realtime via PATCH pada satu pesan.
 * - Channel log & notifikasi terpisah dari channel panel.
 */

const ui = require('./ui');

const {
  IS_COMPONENTS_V2,
  EPHEMERAL,
  FEATURE_ROWS,
  COMMANDS,
  renderProgressBar,
  isFeatureEnabled,
  buildContainerMessage,
  buildLogEmbedPayload,
  buildVerifyPayload,
  buildDeathPayload,
  buildPanelPayload,
} = ui;

const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

function createDiscordBridge(botConfig, controller, opts = {}) {
  const cfg = botConfig || {};
  const WebSocketImpl = opts.WebSocketImpl || globalThis.WebSocket;
  const apiBase = (opts.apiBase || 'https://discord.com/api/v10').replace(/\/+$/, '');
  const log = opts.log || ((tag, msg) => console.log(`[${tag}] ${msg}`));

  let ws = null;
  let hbTimer = null;
  let hbJitterTimer = null;
  let reconnectTimer = null;
  let panelTimer = null;
  let logTimer = null;
  let seq = null;
  let acked = true;
  let sessionId = null;
  let resumeUrl = null;
  let applicationId = null;
  let ready = false;
  let closed = false;
  let backoffMs = 2000;
  let readySettled = false;
  let resolveReady = null;
  let rejectReady = null;

  let panelDirty = false;
  let panelUpdating = false;
  let lastPanelPushAt = 0;
  let lastPanelSig = '';
  const logQueue = [];

  const getPanelChannelId = () => cfg.panelChannelId || cfg.channelId || '';
  const getLogChannelId = () => cfg.logChannelId || cfg.channelId || '';
  const panelIntervalMs = Math.max(2500, Number(cfg.panelUpdateMs) || 5000);

  function allowedOwners() {
    return String(cfg.ownerId || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function isAuthorized(interaction) {
    const userId = interaction.member?.user?.id || interaction.user?.id || '';
    const owners = allowedOwners();
    if (owners.length === 0) {
      return {
        ok: false,
        reason: `\`ownerId\` belum diisi di config.json. Tambahkan \`"ownerId": "${userId}"\` pada bagian \`discord\` lalu reload.`,
      };
    }
    if (!owners.includes(userId)) {
      return { ok: false, reason: 'Kamu tidak punya izin mengontrol bot ini.' };
    }
    return { ok: true, userId };
  }

  async function rest(method, endpoint, body, retryCount = 0) {
    const url = /^https?:/i.test(endpoint) ? endpoint : `${apiBase}${endpoint.startsWith('/') ? endpoint : '/' + endpoint}`;
    const headers = {
      Authorization: `Bot ${cfg.token}`,
      'User-Agent': 'SimpleMMO-Termux-Bot/1.0',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    if (res.status === 429 && retryCount < 2) {
      let waitMs = 1500;
      try {
        const j = JSON.parse(text);
        if (j.retry_after) waitMs = Math.ceil(Number(j.retry_after) * 1000) + 100;
      } catch (e) {
        /* pakai default */
      }
      await new Promise((r) => setTimeout(r, waitMs));
      return rest(method, endpoint, body, retryCount + 1);
    }
    if (!res.ok) {
      const err = new Error(`Discord REST ${method} ${endpoint} -> HTTP ${res.status}: ${text.slice(0, 240)}`);
      err.status = res.status;
      throw err;
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (e) {
      return text;
    }
  }

  async function sendToChannel(channelId, payload) {
    if (!channelId || !cfg.token || closed) return null;
    try {
      return await rest('POST', `/channels/${channelId}/messages`, payload);
    } catch (e) {
      log('Discord', `Gagal kirim pesan ke channel ${channelId}: ${e.message}`, 'yellow');
      return null;
    }
  }

  const sendLogChannel = (payload) => sendToChannel(getLogChannelId(), payload);

  function computeSignature(snap) {
    const c = snap.cfg || {};
    return JSON.stringify({
      r: snap.running,
      pa: snap.paused,
      wv: Boolean(snap.waitingVerify),
      p: snap.player,
      f: FEATURE_ROWS.flat().map(([k]) => isFeatureEnabled(c, k)),
    });
  }

  async function syncPanel(force = false) {
    const channelId = getPanelChannelId();
    if (!ready || closed || !channelId || panelUpdating) return false;
    const snap = controller.getSnapshot();
    const sig = computeSignature(snap);
    if (!force && sig === lastPanelSig && cfg.panelMessageId) {
      panelDirty = false;
      return false;
    }

    panelUpdating = true;
    panelDirty = false;
    const payload = buildPanelPayload(snap, false);
    try {
      let updated = false;
      if (cfg.panelMessageId) {
        try {
          await rest('PATCH', `/channels/${channelId}/messages/${cfg.panelMessageId}`, payload);
          updated = true;
        } catch (e) {
          if (e.status === 404 || e.status === 400) {
            cfg.panelMessageId = '';
          } else {
            throw e;
          }
        }
      }
      if (!updated) {
        const msg = await rest('POST', `/channels/${channelId}/messages`, payload);
        if (msg && msg.id) {
          cfg.panelMessageId = msg.id;
          if (controller.savePanelMessageId) controller.savePanelMessageId(msg.id, channelId);
        }
      }
      lastPanelSig = sig;
      lastPanelPushAt = Date.now();
      return true;
    } catch (e) {
      log('Discord', `Gagal update panel: ${e.message}`, 'yellow');
      panelDirty = true;
      return false;
    } finally {
      panelUpdating = false;
    }
  }

  function schedulePanelUpdate(immediate = false) {
    panelDirty = true;
    if (immediate && ready && !closed && Date.now() - lastPanelPushAt >= 1200) {
      syncPanel(true).catch(() => {});
    }
  }

  function pushLog(line, tag, msg, color) {
    if (tag === 'Discord' || !getLogChannelId() || closed) return;
    const raw = String(line || '').trim();
    const parsed = raw.match(/^(\S+)\s+\[([^\]]+)\]\s+([\s\S]*)$/);
    const logTag = tag || (parsed ? parsed[2] : 'Bot');
    if (logTag === 'Discord') return;
    const logMsg = msg !== undefined ? String(msg) : parsed ? parsed[3] : raw;
    const logColor = color || 'cyan';
    logQueue.push({ tag: logTag, msg: logMsg, color: logColor });
    if (logQueue.length > 50) logQueue.shift();
  }

  async function flushLogs() {
    if (!ready || closed || logQueue.length === 0 || !getLogChannelId()) return;
    const batch = logQueue.splice(0, logQueue.length);
    await sendLogChannel(buildLogEmbedPayload(batch, '📋 Log Aktivitas', false));
  }

  async function replyInteraction(interaction, data, type = 4) {
    return rest('POST', `/interactions/${interaction.id}/${interaction.token}/callback`, { type, data });
  }

  async function editOriginal(interaction, data) {
    const appId = interaction.application_id || applicationId;
    return rest('PATCH', `/webhooks/${appId}/${interaction.token}/messages/@original`, data);
  }

  function clearHeartbeats() {
    if (hbJitterTimer) clearTimeout(hbJitterTimer);
    if (hbTimer) clearInterval(hbTimer);
    hbJitterTimer = null;
    hbTimer = null;
  }

  function clearLoopTimers() {
    if (panelTimer) clearInterval(panelTimer);
    if (logTimer) clearInterval(logTimer);
    panelTimer = null;
    logTimer = null;
  }

  function startLoopTimers() {
    clearLoopTimers();
    panelTimer = setInterval(() => {
      if (panelDirty && !panelUpdating) syncPanel(false).catch(() => {});
    }, panelIntervalMs);
    logTimer = setInterval(() => {
      if (logQueue.length > 0) flushLogs().catch(() => {});
    }, 4000);
    if (typeof panelTimer.unref === 'function') panelTimer.unref();
    if (typeof logTimer.unref === 'function') logTimer.unref();
  }

  function sendGateway(op, d) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ op, d }));
  }

  function sendHeartbeat() {
    if (!acked) {
      log('Discord', 'Heartbeat tidak dibalas, menyambung ulang...', 'yellow');
      try {
        ws.close(4000);
      } catch (e) {
        /* abaikan */
      }
      return;
    }
    acked = false;
    sendGateway(1, seq);
  }

  function startHeartbeat(intervalMs) {
    clearHeartbeats();
    acked = true;
    const jitter = Math.floor(intervalMs * Math.min(0.5, Math.random() || 0.05));
    hbJitterTimer = setTimeout(() => {
      sendHeartbeat();
      hbTimer = setInterval(sendHeartbeat, intervalMs);
      if (typeof hbTimer.unref === 'function') hbTimer.unref();
    }, jitter);
    if (typeof hbJitterTimer.unref === 'function') hbJitterTimer.unref();
  }

  async function registerCommands(appId) {
    const endpoint = cfg.guildId
      ? `/applications/${appId}/guilds/${cfg.guildId}/commands`
      : `/applications/${appId}/commands`;
    await rest('PUT', endpoint, COMMANDS);
    log('Discord', `${COMMANDS.length} slash command terdaftar (${cfg.guildId ? 'guild ' + cfg.guildId : 'global'}).`, 'cyan');
  }

  function markPanelUpdated(snap) {
    lastPanelSig = computeSignature(snap);
    lastPanelPushAt = Date.now();
    panelDirty = false;
  }

  async function handleComponent(interaction) {
    const cid = interaction.data?.custom_id || '';
    const isFromPanel = Boolean(cfg.panelMessageId && interaction.message?.id === cfg.panelMessageId);

    if (cid.startsWith('mmo_tog:')) {
      const feature = cid.slice(8);
      const cur = isFeatureEnabled(controller.getSnapshot().cfg, feature);
      controller.toggleFeature(feature, !cur);
      const snap = controller.getSnapshot();
      if (isFromPanel) markPanelUpdated(snap);
      await replyInteraction(interaction, buildPanelPayload(snap, false), 7);
      if (!isFromPanel) schedulePanelUpdate(true);
      return;
    }

    if (cid === 'mmo_refresh') {
      const snap = controller.getSnapshot();
      if (isFromPanel) markPanelUpdated(snap);
      await replyInteraction(interaction, buildPanelPayload(snap, false), 7);
      if (!isFromPanel) schedulePanelUpdate(true);
      return;
    }

    if (cid === 'mmo_reload' || cid === 'mmo_boss') {
      await replyInteraction(interaction, undefined, 6);
      if (cid === 'mmo_reload') await controller.reload();
      else await controller.checkBoss();
      const snap = controller.getSnapshot();
      if (isFromPanel) markPanelUpdated(snap);
      await editOriginal(interaction, buildPanelPayload(snap, false));
      if (!isFromPanel) schedulePanelUpdate(true);
      return;
    }

    if (cid === 'mmo_resume' || cid === 'mmo_stop' || cid === 'mmo_start') {
      let msg = '';
      if (cid === 'mmo_resume') {
        const ok = await controller.resumeVerification();
        msg = ok ? 'Verifikasi ditandai selesai. Bot dilanjutkan.' : 'Bot tidak sedang menunggu verifikasi.';
      } else if (cid === 'mmo_stop') {
        controller.setPaused(true);
        msg = 'Bot dijeda. Tekan **Mulai Bot** atau kirim `/start` untuk melanjutkan.';
      } else {
        controller.setPaused(false);
        msg = 'Bot dimulai / dilanjutkan.';
      }

      if (isFromPanel) {
        const snap = controller.getSnapshot();
        markPanelUpdated(snap);
        await replyInteraction(interaction, buildPanelPayload(snap, false), 7);
      } else {
        await replyInteraction(interaction, buildContainerMessage('Kontrol Bot', msg, 0x22c55e, [], true));
        schedulePanelUpdate(true);
      }
    }
  }

  async function handleCommand(interaction) {
    const name = interaction.data?.name;
    const optsMap = Object.fromEntries((interaction.data?.options || []).map((o) => [o.name, o.value]));

    if (name === 'status') {
      const snap = controller.getSnapshot();
      await replyInteraction(interaction, buildPanelPayload(snap, true));
      return;
    }
    if (name === 'start') {
      controller.setPaused(false);
      await replyInteraction(interaction, buildContainerMessage('Bot Dimulai', 'Bot farming dilanjutkan.', 0x22c55e, [], true));
      schedulePanelUpdate(true);
      return;
    }
    if (name === 'stop') {
      controller.setPaused(true);
      await replyInteraction(interaction, buildContainerMessage('Bot Dijeda', 'Bot farming dijeda (koneksi Discord tetap aktif).', 0xf59e0b, [], true));
      schedulePanelUpdate(true);
      return;
    }
    if (name === 'resume') {
      const ok = await controller.resumeVerification();
      await replyInteraction(
        interaction,
        buildContainerMessage(
          'Resume Verifikasi',
          ok ? 'Verifikasi ditandai selesai, bot dilanjutkan.' : 'Bot tidak sedang menunggu verifikasi maupun dijeda.',
          ok ? 0x22c55e : 0xf59e0b,
          [],
          true
        )
      );
      schedulePanelUpdate(true);
      return;
    }
    if (name === 'toggle') {
      const res = controller.toggleFeature(optsMap.feature, Boolean(optsMap.enabled));
      await replyInteraction(
        interaction,
        buildContainerMessage(
          'Fitur Diubah',
          `Fitur **${optsMap.feature}** diubah menjadi **${res.enabled ? 'AKTIF' : 'NONAKTIF'}** dan disimpan ke config.json.`,
          res.enabled ? 0x22c55e : 0x64748b,
          [],
          true
        )
      );
      schedulePanelUpdate(true);
      return;
    }
    if (name === 'logs') {
      const lines = controller.getLogs(15);
      await replyInteraction(interaction, buildLogEmbedPayload(lines, '📋 Log Terbaru', true));
      return;
    }
    if (name === 'logchannel') {
      const targetCh = optsMap.channel || interaction.channel_id;
      cfg.logChannelId = targetCh;
      if (controller.saveLogChannelId) controller.saveLogChannelId(targetCh);
      const note = targetCh && targetCh === getPanelChannelId() ? '\n-# Catatan: channel ini sama dengan channel panel.' : '';
      await replyInteraction(
        interaction,
        buildContainerMessage('Channel Log Diatur', `Log aktivitas & notifikasi bot akan dikirim ke <#${targetCh}>.${note}`, 0x22c55e, [], true)
      );
      if (logQueue.length > 0) flushLogs().catch(() => {});
      return;
    }
    if (name === 'boss') {
      await replyInteraction(interaction, { flags: IS_COMPONENTS_V2 | EPHEMERAL }, 5);
      const msg = await controller.checkBoss();
      await editOriginal(interaction, buildContainerMessage('World Boss', msg || 'Jadwal World Boss belum tersedia.', 0x3b82f6));
      schedulePanelUpdate(true);
      return;
    }
    if (name === 'reload') {
      await replyInteraction(interaction, { flags: IS_COMPONENTS_V2 | EPHEMERAL }, 5);
      const summary = await controller.reload();
      await editOriginal(interaction, buildContainerMessage('Reload Selesai', summary || 'Konfigurasi dimuat ulang.', 0x22c55e));
      schedulePanelUpdate(true);
    }
  }

  async function handleInteraction(interaction) {
    const auth = isAuthorized(interaction);
    if (!auth.ok) {
      await replyInteraction(interaction, buildContainerMessage('Akses Ditolak', auth.reason, 0xef4444, [], true));
      return;
    }
    if (interaction.type === 3) {
      await handleComponent(interaction);
      return;
    }
    if (interaction.type !== 2) return;

    if (interaction.data?.name === 'panel') {
      await replyInteraction(interaction, { flags: IS_COMPONENTS_V2 | EPHEMERAL }, 5);
      const targetCh = getPanelChannelId() || interaction.channel_id;
      cfg.panelChannelId = targetCh;
      cfg.panelMessageId = '';
      const ok = await syncPanel(true);
      await editOriginal(
        interaction,
        buildContainerMessage(
          ok ? 'Panel Dibuat' : 'Gagal Membuat Panel',
          ok ? `Panel Container V2 aktif di <#${targetCh}> dan akan terupdate otomatis.` : 'Cek izin kirim pesan bot di channel panel.',
          ok ? 0x22c55e : 0xef4444
        )
      );
      return;
    }
    await handleCommand(interaction);
  }

  function settleReady(err) {
    if (readySettled) return;
    readySettled = true;
    if (err && rejectReady) rejectReady(err);
    else if (!err && resolveReady) resolveReady();
  }

  function connect(gatewayUrl) {
    if (closed) return;
    const baseWs = resumeUrl && sessionId ? resumeUrl : gatewayUrl;
    const wsUrl = baseWs.includes('v=10') ? baseWs : `${baseWs.replace(/\/+$/, '')}/?v=10&encoding=json`;
    ws = new WebSocketImpl(wsUrl);

    ws.addEventListener('message', (ev) => {
      let pkt;
      try {
        pkt = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch (e) {
        return;
      }
      if (pkt.s !== null && pkt.s !== undefined) seq = pkt.s;

      if (pkt.op === 10) {
        startHeartbeat(pkt.d.heartbeat_interval);
        if (sessionId && seq !== null) {
          sendGateway(6, { token: cfg.token, session_id: sessionId, seq });
        } else {
          sendGateway(2, {
            token: cfg.token,
            intents: 0,
            properties: { os: process.platform, browser: 'simplemmo-termux', device: 'simplemmo-termux' },
          });
        }
      } else if (pkt.op === 1) {
        sendGateway(1, seq);
      } else if (pkt.op === 11) {
        acked = true;
      } else if (pkt.op === 7) {
        log('Discord', 'Gateway meminta reconnect...', 'yellow');
        try {
          ws.close(4000);
        } catch (e) {
          /* abaikan */
        }
      } else if (pkt.op === 9) {
        if (!pkt.d) {
          sessionId = null;
          seq = null;
          resumeUrl = null;
        }
        try {
          ws.close(4000);
        } catch (e) {
          /* abaikan */
        }
      } else if (pkt.op === 0) {
        if (pkt.t === 'READY') {
          ready = true;
          backoffMs = 2000;
          sessionId = pkt.d.session_id;
          resumeUrl = pkt.d.resume_gateway_url || resumeUrl;
          applicationId = pkt.d.application?.id || applicationId;
          const tag = pkt.d.user ? pkt.d.user.username : 'Bot';
          log('Discord', `Terhubung ke Discord sebagai ${tag}.`, 'cyan');
          if (!getLogChannelId()) {
            log('Discord', 'logChannelId belum diatur. Gunakan /logchannel di channel log terpisah atau isi di config.json.', 'yellow');
          }
          startLoopTimers();
          registerCommands(applicationId)
            .catch((err) => log('Discord', `Gagal daftar slash command: ${err.message}`, 'yellow'))
            .finally(() => settleReady());
        } else if (pkt.t === 'RESUMED') {
          ready = true;
          backoffMs = 2000;
          startLoopTimers();
          log('Discord', 'Sesi Gateway Discord dilanjutkan.', 'cyan');
          settleReady();
        } else if (pkt.t === 'INTERACTION_CREATE') {
          handleInteraction(pkt.d).catch((err) => {
            log('Discord', `Error interaksi: ${err.message}`, 'red');
            replyInteraction(pkt.d, buildContainerMessage('Error', err.message, 0xef4444, [], true)).catch(() => {});
          });
        }
      }
    });

    ws.addEventListener('error', () => {
      /* ditangani saat close */
    });

    ws.addEventListener('close', (ev) => {
      clearHeartbeats();
      clearLoopTimers();
      ready = false;
      const code = ev && ev.code ? ev.code : 1006;
      if (closed) {
        settleReady();
        return;
      }
      if (FATAL_CLOSE_CODES.has(code)) {
        const err = new Error(`Koneksi Discord ditutup permanen (close code ${code}). Periksa token bot.`);
        closed = true;
        settleReady(err);
        return;
      }
      const wait = backoffMs;
      backoffMs = Math.min(30000, backoffMs * 2);
      log('Discord', `Gateway terputus (code ${code}), menyambung ulang dalam ${Math.round(wait / 1000)} detik...`, 'yellow');
      reconnectTimer = setTimeout(() => connect(gatewayUrl), wait);
    });
  }

  async function start() {
    if (!cfg.token) throw new Error('Token bot Discord kosong di config.json.');
    if (typeof WebSocketImpl !== 'function') throw new Error('WebSocket global tidak tersedia di versi Node.js ini.');
    const gw = await rest('GET', '/gateway/bot');
    const gatewayUrl = (gw && gw.url) || 'wss://gateway.discord.gg';
    const readyPromise = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const timeout = setTimeout(() => settleReady(), 10000);
    if (typeof timeout.unref === 'function') timeout.unref();
    connect(gatewayUrl);
    try {
      await readyPromise;
    } finally {
      clearTimeout(timeout);
    }
  }

  function stop() {
    closed = true;
    ready = false;
    clearHeartbeats();
    clearLoopTimers();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (ws) {
      try {
        ws.close(1000);
      } catch (e) {
        /* abaikan */
      }
    }
    settleReady();
  }

  return {
    start,
    stop,
    isReady: () => Boolean(ready && !closed),
    syncPanel,
    schedulePanelUpdate,
    pushLog,
    flushLogs,
    notifyChallenge: (message, verifyUrl) =>
      sendToChannel(getLogChannelId() || getPanelChannelId(), buildVerifyPayload(message, verifyUrl, allowedOwners())),
    notifyDeath: (enemyName, reason, paused) => sendLogChannel(buildDeathPayload(enemyName, reason, paused)),
    notifyBoss: (name, level) =>
      cfg.notifyBoss !== false
        ? sendLogChannel(buildContainerMessage('🐉 World Boss Siap Diserang!', `**${name}** (Lv.${level}) bisa diserang sekarang!`, 0x3b82f6))
        : Promise.resolve(null),
    notifyItem: (itemName, source) =>
      cfg.notifyItems !== false
        ? sendLogChannel(buildContainerMessage('🎁 Item Didapat', `**[${source}]** ${itemName}`, 0x22c55e))
        : Promise.resolve(null),
    notifyFatal: (message) =>
      sendLogChannel(buildContainerMessage('🛑 SimpleMMO Bot Berhenti', String(message || 'Terjadi kesalahan fatal.'), 0xef4444)),
  };
}

module.exports = {
  createDiscordBridge,
  COMMANDS,
  FEATURE_ROWS,
  IS_COMPONENTS_V2,
  renderProgressBar,
  isFeatureEnabled,
  buildPanelPayload,
  buildVerifyPayload,
  buildDeathPayload,
  buildContainerMessage,
  buildLogEmbedPayload,
};
