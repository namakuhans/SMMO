'use strict';

const { SessionError, SignatureError } = require('../errors');
const { EP } = require('../config');
const {
  extractGameData,
  extractItemName,
  isDefeatResponse,
  isUrlExpired,
  needsLogin,
  parseJson,
  randInt,
  sleep,
  stripHtml,
  toInt,
} = require('../parsers');

function createBattleTask(ctx) {
  const { getConfig, client, state, terminal, getDiscord, getScheduler, isRunning } = ctx;
  const battleCtx = state.battle;

  async function loadBattlePage() {
    const page = await client.get(EP.battle, { referer: EP.home });
    if (needsLogin(page)) throw new SessionError('Sesi berakhir saat membuka /battle');
    const gd = extractGameData(page.text);
    battleCtx.generateEnemyEndpoint = gd['battle.arena.generate_enemy_endpoint'] || null;
    battleCtx.arenaCost = Number(gd['battle.arena.current_tier']?.cost) || 0;
    battleCtx.useBank = Boolean(gd['battle.arena.is_bank_used_for_payment']);
    return gd;
  }

  async function handleDeath(enemyName, reason) {
    const cfg = getConfig();
    state.stats.fightsLost += 1;
    const detail = reason || 'Karakter mati';
    terminal.log('Battle', `Kalah melawan '${enemyName}': ${detail}`, 'red');
    terminal.notify('SimpleMMO Bot - Karakter Mati!', `Kamu kalah melawan ${enemyName}. Heal karakter lalu lanjutkan bot.`);
    const willPause = Boolean(cfg.autobattle?.pauseOnDeath);
    if (willPause) {
      state.paused = true;
      state.pauseReason = `Karakter kalah/mati melawan ${enemyName}. Heal karakter di game lalu lanjutkan bot.`;
      terminal.log('Battle', 'Bot dijeda otomatis karena karakter mati. Heal lalu lanjutkan ([p] terminal atau Discord).', 'yellow');
    }
    const discord = getDiscord();
    if (discord && discord.isReady()) {
      await discord.notifyDeath(enemyName, detail, willPause).catch(() => {});
      discord.schedulePanelUpdate(true);
    }
    terminal.renderStatusBar();
  }

  async function doFight(f) {
    const cfg = getConfig();
    const page = await client.get(f.url, { referer: f.source === 'arena' ? EP.battle : EP.travel });
    if (needsLogin(page)) throw new SessionError('Sesi berakhir saat membuka halaman pertarungan');
    const gd = extractGameData(page.text);
    const npcId = gd['npc.id'];
    const attackEndpoint = gd['npc.attack_endpoint'];
    const enemyName = gd['npc.enemy']?.name || f.enemy;
    if (!npcId || !attackEndpoint) {
      terminal.log('Battle', `Pertarungan '${enemyName}' sudah tidak tersedia, dilewati.`, 'yellow');
      return false;
    }

    terminal.log('Battle', `Melawan '${enemyName}' [${f.source}]...`);
    state.stats.attacks += 1;
    let transientRetries = 0;
    const discord = getDiscord();
    for (let round = 1; round <= 60 && isRunning(); round++) {
      const res = parseJson(
        await client.postApi(attackEndpoint, { npc_id: npcId, special_attack: Boolean(cfg.autobattle.useSpecialAttack) }, f.url),
        'Battle',
        client.base
      );
      const hp = toInt(res.player_hp);
      const hpPct = toInt(res.player_hp_percentage);
      if (!Number.isNaN(hp)) state.player.health = hp;
      if (!Number.isNaN(hpPct)) state.player.healthPercent = hpPct;

      if (res.type === 'success') {
        state.stats.fightsWon += 1;
        const rewards = Array.isArray(res.rewards) ? res.rewards : [];
        for (const r of rewards) {
          if (/retrieveItem|item-id/i.test(String(r))) {
            state.stats.items += 1;
            if (discord) discord.notifyItem(extractItemName(r) || stripHtml(r), 'Battle');
          }
        }
        const rewardTxt = rewards.map(stripHtml).filter(Boolean).join(', ');
        terminal.log('Battle', `Menang melawan '${enemyName}'!${rewardTxt ? ' [' + rewardTxt + ']' : ''}`);
        return true;
      }
      if (isDefeatResponse(res, hp)) {
        await handleDeath(enemyName, stripHtml(res.result || res.message));
        return false;
      }
      if (res.type === 'error') {
        const msg = stripHtml(res.result || res.message);
        if (/too (fast|quick)|wait|moment/i.test(msg) && transientRetries < 5) {
          transientRetries += 1;
          await sleep(1200);
          continue;
        }
        terminal.log('Battle', `${res.title || 'Gagal'}: ${msg || 'pertarungan berakhir'}`, 'yellow');
        return false;
      }
      await sleep(1000 + randInt(0, 250));
    }
    terminal.log('Battle', 'Pertarungan terlalu lama (60 ronde), dihentikan.', 'red');
    return false;
  }

  async function run() {
    const cfg = getConfig();
    const scheduler = getScheduler();
    const c = cfg.autobattle;
    const p = state.player;
    if (p.healthPercent <= c.healthPercentThreshold) {
      terminal.log('Battle', `HP ${p.healthPercent}% di bawah batas ${c.healthPercentThreshold}%, istirahat dulu.`, 'red');
      scheduler.schedule('battle', 10000);
      return;
    }
    if (state.fights.length > 0) {
      const f = state.fights.shift();
      await doFight(f);
      scheduler.runNow('home');
      scheduler.schedule('battle', 2500);
      return;
    }
    if (c.autoBattleArena) {
      if (!(p.energy > 0)) {
        terminal.log('Battle', 'Energi habis...', 'red');
        scheduler.schedule('battle', 15000);
        return;
      }
      if (!battleCtx.generateEnemyEndpoint || isUrlExpired(battleCtx.generateEnemyEndpoint)) await loadBattlePage();
      if (!battleCtx.generateEnemyEndpoint) {
        terminal.log('Battle', 'Endpoint Battle Arena tidak ditemukan.', 'yellow');
        scheduler.schedule('battle', 30000);
        return;
      }
      const funds = battleCtx.useBank ? p.bank : p.gold;
      if (battleCtx.arenaCost > 0 && funds < battleCtx.arenaCost) {
        terminal.log('Battle', `Gold tidak cukup untuk Arena (butuh ${battleCtx.arenaCost.toLocaleString()}).`, 'yellow');
        scheduler.schedule('battle', 30000);
        return;
      }

      terminal.log('Battle', "Membuat musuh 'Battle Arena'...");
      let res;
      try {
        res = parseJson(await client.postApi(battleCtx.generateEnemyEndpoint, {}, EP.battle), 'Battle Arena', client.base);
      } catch (e) {
        if (e instanceof SignatureError) {
          await loadBattlePage();
          res = parseJson(await client.postApi(battleCtx.generateEnemyEndpoint, {}, EP.battle), 'Battle Arena', client.base);
        } else {
          throw e;
        }
      }
      const enemy = res.enemy || res;
      if (!enemy || !enemy.id) throw new Error('Battle Arena tidak mengembalikan ID musuh');
      state.player.energy = Math.max(0, p.energy - 1);
      state.fights.push({ url: `/npcs/attack/${enemy.id}`, enemy: enemy.name || 'musuh arena', source: 'arena' });
      scheduler.schedule('battle', 1500);
      return;
    }
    scheduler.schedule('battle', 1000);
  }

  return {
    loadBattlePage,
    handleDeath,
    doFight,
    run,
  };
}

module.exports = {
  createBattleTask,
};
