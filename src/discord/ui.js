'use strict';

const IS_COMPONENTS_V2 = 1 << 15; // 32768
const EPHEMERAL = 1 << 6; // 64

const FEATURE_ROWS = [
  [
    ['autostep', 'Step'],
    ['autoGather', 'Gather'],
    ['grabEventLoot', 'Grab'],
    ['autobattle', 'Battle'],
    ['autoBattleArena', 'Arena'],
  ],
  [
    ['autoquest', 'Quest'],
    ['autojob', 'Job'],
    ['marketbot', 'Market'],
    ['worldBossTimer', 'Boss'],
    ['pauseOnDeath', 'StopMati'],
  ],
];

const COMMANDS = [
  { name: 'panel', description: 'Buat ulang & ikat panel Container V2 realtime di channel ini', type: 1 },
  { name: 'status', description: 'Tampilkan panel status Container V2 terbaru', type: 1 },
  { name: 'start', description: 'Mulai atau lanjutkan bot farming', type: 1 },
  { name: 'stop', description: 'Jeda (pause) bot farming tanpa mematikan bot Discord', type: 1 },
  { name: 'resume', description: 'Lanjutkan bot setelah verifikasi manusia selesai di browser', type: 1 },
  {
    name: 'toggle',
    description: 'Aktifkan atau matikan fitur bot',
    type: 1,
    options: [
      {
        name: 'feature',
        description: 'Fitur yang ingin diubah',
        type: 3,
        required: true,
        choices: [
          { name: 'Autostep', value: 'autostep' },
          { name: 'Auto Gather', value: 'autoGather' },
          { name: 'Grab Event Loot', value: 'grabEventLoot' },
          { name: 'Autobattle', value: 'autobattle' },
          { name: 'Battle Arena', value: 'autoBattleArena' },
          { name: 'Pause Saat Mati', value: 'pauseOnDeath' },
          { name: 'Autoquest', value: 'autoquest' },
          { name: 'Autojob (Profession)', value: 'autojob' },
          { name: 'Market Bot', value: 'marketbot' },
          { name: 'World Boss Timer', value: 'worldBossTimer' },
        ],
      },
      { name: 'enabled', description: 'Aktif (true) atau nonaktif (false)', type: 5, required: true },
    ],
  },
  { name: 'boss', description: 'Cek jadwal World Boss berikutnya', type: 1 },
  { name: 'reload', description: 'Muat ulang config.json, curl.txt, dan session.json', type: 1 },
  { name: 'logs', description: 'Tampilkan 15 log terbaru dari bot', type: 1 },
  {
    name: 'logchannel',
    description: 'Atur channel terpisah untuk log aktivitas & notifikasi bot',
    type: 1,
    options: [
      {
        name: 'channel',
        description: 'Channel tujuan log (kosongkan untuk memakai channel ini)',
        type: 7,
        required: false,
      },
    ],
  },
];

function textDisplay(content) {
  return { type: 10, content: String(content || '') };
}

function separator(divider = true, spacing = 1) {
  return { type: 14, divider: Boolean(divider), spacing };
}

function section(texts, accessory) {
  const list = Array.isArray(texts) ? texts : [texts];
  return {
    type: 9,
    components: list.map((t) => (t && typeof t === 'object' && t.type === 10 ? t : textDisplay(t))),
    accessory,
  };
}

function actionRow(components) {
  return { type: 1, components };
}

function fmtNum(v) {
  return typeof v === 'number' && !Number.isNaN(v) ? v.toLocaleString() : '?';
}

function renderProgressBar(percent, width = 10) {
  if (percent === null || percent === undefined || percent === '' || typeof percent === 'boolean') {
    return '─'.repeat(width);
  }
  const n = Number(percent);
  if (!Number.isFinite(n)) return '─'.repeat(width);
  const clamped = Math.max(0, Math.min(100, n));
  const filled = Math.round((clamped / 100) * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function isFeatureEnabled(cfg, key) {
  const c = cfg || {};
  switch (key) {
    case 'autostep': return Boolean(c.autostep?.enabled);
    case 'autoGather': return Boolean(c.autostep?.autoGather);
    case 'grabEventLoot': return Boolean(c.autostep?.grabEventLoot);
    case 'autobattle': return Boolean(c.autobattle?.enabled);
    case 'autoBattleArena': return Boolean(c.autobattle?.autoBattleArena);
    case 'pauseOnDeath': return Boolean(c.autobattle?.pauseOnDeath);
    case 'autoquest': return Boolean(c.autoquest?.enabled);
    case 'autojob': return Boolean(c.autojob?.enabled);
    case 'marketbot': return Boolean(c.marketbot?.enabled);
    case 'worldBossTimer': return Boolean(c.general?.worldBossTimer);
    default: return false;
  }
}

function stripBackticks(text) {
  return String(text || '').replace(/`/g, '');
}

const LOG_META = {
  red: { accent: 0xef4444, rank: 3 },
  yellow: { accent: 0xf59e0b, rank: 2 },
  green: { accent: 0x22c55e, rank: 1 },
  cyan: { accent: 0x3b82f6, rank: 0 },
};

function parseLogEntry(raw) {
  const text = String(raw || '').trim();
  const m = text.match(/^(\S+)\s+\[([^\]]+)\]\s+([\s\S]*)$/);
  if (m) return { time: m[1], tag: m[2], msg: m[3], color: 'cyan' };
  return { time: '', tag: 'Bot', msg: text, color: 'cyan' };
}

function buildLogEmbedPayload(entries, title = '📋 Log Aktivitas', ephemeral = false) {
  const list = Array.isArray(entries) ? entries : [];
  let accent = 0x3b82f6;
  let topRank = -1;
  const lines = [];

  for (const item of list) {
    const entry = typeof item === 'string' ? parseLogEntry(item) : item || {};
    const colorKey = entry.color && LOG_META[entry.color] ? entry.color : 'cyan';
    const meta = LOG_META[colorKey];
    if (meta.rank > topRank) {
      topRank = meta.rank;
      accent = meta.accent;
    }
    const tag = stripBackticks(entry.tag || 'Bot').slice(0, 32);
    const msg = stripBackticks(entry.msg || '').slice(0, 400);
    lines.push(`**${tag}** — ${msg}`);
  }

  let description = lines.length > 0 ? lines.join('\n') : 'Belum ada aktivitas.';
  if (description.length > 3800) {
    description = '...\n' + description.slice(-3790);
  }

  const payload = {
    embeds: [
      {
        title: stripBackticks(title),
        description,
        color: accent,
        footer: { text: 'SimpleMMO Bot' },
      },
    ],
  };
  if (ephemeral) payload.flags = EPHEMERAL;
  return payload;
}

function buildContainerMessage(title, description, color = 0x3b82f6, extraComponents = [], ephemeral = false) {
  const children = [textDisplay(`### ${title}\n${description}`)];
  if (extraComponents.length > 0) {
    children.push(separator(true, 1));
    children.push(...extraComponents);
  }
  return {
    flags: ephemeral ? IS_COMPONENTS_V2 | EPHEMERAL : IS_COMPONENTS_V2,
    components: [{ type: 17, accent_color: color, components: children }],
  };
}

function normalizeUserIds(ids) {
  const list = Array.isArray(ids) ? ids : String(ids || '').split(',');
  const out = [];
  for (const raw of list) {
    const id = String(raw || '').trim();
    if (/^\d+$/.test(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

function buildVerifyPayload(message, verifyUrl, mentionUserIds = []) {
  const msg = String(message || 'Verifikasi manusia diperlukan').slice(0, 500);
  const mentionIds = normalizeUserIds(mentionUserIds);
  const mentionLine = mentionIds.length > 0 ? `${mentionIds.map((id) => `<@${id}>`).join(' ')}\n` : '';
  const children = [];
  if (verifyUrl) {
    children.push(
      section(
        `### ⚠️ Verifikasi Manusia Diperlukan\n${mentionLine}${msg}`,
        { type: 2, style: 5, label: 'Buka Verifikasi', url: verifyUrl }
      ),
      separator(true, 1),
      textDisplay('-# Selesaikan verifikasi di browser lewat **Buka Verifikasi**. Bot akan otomatis lanjut setelah terverifikasi (atau klik manual / /resume).')
    );
  } else {
    children.push(
      textDisplay(
        `### ⚠️ Verifikasi Manusia Diperlukan\n${mentionLine}${msg}\n-# Selesaikan verifikasi di browser. Bot akan otomatis lanjut setelah terverifikasi (atau klik manual / /resume).`
      ),
      separator(true, 1)
    );
  }
  children.push(
    actionRow([
      { type: 2, style: 3, custom_id: 'mmo_resume', label: 'Sudah Verifikasi -> Lanjut' },
      { type: 2, style: 4, custom_id: 'mmo_stop', label: 'Jeda Bot' },
    ])
  );
  const payload = {
    flags: IS_COMPONENTS_V2,
    components: [{ type: 17, accent_color: 0xf59e0b, components: children }],
  };
  if (mentionIds.length > 0) {
    payload.allowed_mentions = { users: mentionIds };
  }
  return payload;
}

function buildDeathPayload(enemyName, reason, paused) {
  const detail = reason ? `\n**Detail:** ${String(reason).slice(0, 300)}` : '';
  const name = enemyName || 'musuh';
  if (paused) {
    return {
      flags: IS_COMPONENTS_V2,
      components: [
        {
          type: 17,
          accent_color: 0xef4444,
          components: [
            section(
              `### 💀 Karakter Mati / Kalah!\nKalah melawan **${name}**.${detail}`,
              { type: 2, style: 3, custom_id: 'mmo_start', label: 'Sudah Heal -> Mulai' }
            ),
            separator(true, 1),
            textDisplay('-# Bot dijeda otomatis. Heal karakter kamu di game, lalu klik **Sudah Heal -> Mulai** (atau /start).'),
          ],
        },
      ],
    };
  }
  return {
    flags: IS_COMPONENTS_V2,
    components: [
      {
        type: 17,
        accent_color: 0xef4444,
        components: [
          textDisplay(
            `### 💀 Karakter Mati / Kalah!\nKalah melawan **${name}**.${detail}\n-# Segera heal karakter kamu di game agar tidak terus kalah.`
          ),
        ],
      },
    ],
  };
}

function buildPanelPayload(snap, ephemeral = false) {
  const p = snap.player || {};
  const c = snap.cfg || {};

  let accent = 0x22c55e;
  if (!snap.running) accent = 0xef4444;
  else if (snap.waitingVerify || snap.paused) accent = 0xf59e0b;

  const hpDetail = Number.isFinite(p.health) && Number.isFinite(p.maxHealth) ? ` (${fmtNum(p.health)}/${fmtNum(p.maxHealth)})` : '';
  const charLines = [
    `### 👤 Karakter — ${p.username || 'Player'} (Lv.${fmtNum(p.level)})`,
    `- **❤️ HP:** ${renderProgressBar(p.healthPercent)} **${fmtNum(p.healthPercent)}%**${hpDetail}`,
  ];
  if (Number.isFinite(p.expPercent)) {
    charLines.push(`- **✨ EXP:** ${renderProgressBar(p.expPercent, 8)} **${fmtNum(p.expPercent)}%**`);
  }
  charLines.push(
    `- **⚡ Energi:** ${fmtNum(p.energy)}/${fmtNum(p.maxEnergy)}`,
    `- **📜 Quest Points:** ${fmtNum(p.questPoints)}/${fmtNum(p.maxQuestPoints)}`,
    `- **🪙 Gold:** ${fmtNum(p.gold)}`
  );
  if (Number.isFinite(p.bank)) charLines.push(`- **🏦 Bank:** ${fmtNum(p.bank)}`);
  if (Number.isFinite(p.diamonds) && p.diamonds > 0) charLines.push(`- **💎 Diamonds:** ${fmtNum(p.diamonds)}`);
  charLines.push(`- **👣 Total Langkah:** ${fmtNum(p.totalSteps)}`);

  const children = [
    textDisplay(charLines.join('\n')),
    separator(true, 1),
  ];

  for (const row of FEATURE_ROWS) {
    children.push(
      actionRow(
        row.map(([key, label]) => {
          const on = isFeatureEnabled(c, key);
          return {
            type: 2,
            style: on ? 3 : 2,
            custom_id: `mmo_tog:${key}`,
            label: `${label}: ${on ? 'ON' : 'OFF'}`,
          };
        })
      )
    );
  }

  return {
    flags: ephemeral ? IS_COMPONENTS_V2 | EPHEMERAL : IS_COMPONENTS_V2,
    components: [{ type: 17, accent_color: accent, components: children }],
  };
}

module.exports = {
  IS_COMPONENTS_V2,
  EPHEMERAL,
  FEATURE_ROWS,
  COMMANDS,
  fmtNum,
  renderProgressBar,
  isFeatureEnabled,
  textDisplay,
  separator,
  section,
  actionRow,
  buildContainerMessage,
  buildLogEmbedPayload,
  buildVerifyPayload,
  buildDeathPayload,
  buildPanelPayload,
};
