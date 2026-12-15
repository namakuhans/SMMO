'use strict';

const { SessionError, SignatureError } = require('../errors');
const { EP } = require('../config');
const {
  classifyGatherType,
  extractGameData,
  isUrlExpired,
  needsLogin,
  parseJson,
  parseTravelEncounter,
  randInt,
  sleep,
  stripHtml,
  toInt,
} = require('../parsers');

function humanStepDelay(waitLength, encounterKind = 'other', elapsedMs = 0, randFn = randInt) {
  const cooldown = Math.max(1500, Number(waitLength) || 4000);
  const remaining = Math.max(0, cooldown - Math.max(0, elapsedMs));
  // Jumlah dua angka acak memberi jeda reaksi mirip distribusi alami manusia
  let reaction = randFn(180, 1050) + randFn(180, 1300);
  if (encounterKind && encounterKind !== 'other') {
    reaction += randFn(350, 1400);
  }
  if (randFn(1, 20) === 1) {
    reaction += randFn(4000, 11000);
  }
  return Math.max(800, remaining + reaction);
}

function createTravelTask(ctx) {
  const { getConfig, client, state, terminal, getDiscord, getScheduler, isRunning } = ctx;
  const travelCtx = state.travel;

  async function loadTravelPage() {
    const page = await client.get(EP.travel, { referer: EP.home });
    if (needsLogin(page)) throw new SessionError('Sesi berakhir saat membuka /travel');
    const ep = page.text.match(/api_end_point\s*:\s*['"]([^'"]+)['"]/);
    travelCtx.endpoint = ep ? ep[1] : EP.stepFallback;
    const gd = extractGameData(page.text);
    travelCtx.gatherInfoEndpoint = gd['gathering.information_endpoint'] || null;
    travelCtx.gatherEndpoint = gd['gathering.gather_endpoint'] || null;
  }

  async function callGatherApi(urlKey, body) {
    if (!travelCtx[urlKey] || isUrlExpired(travelCtx[urlKey])) await loadTravelPage();
    const url = travelCtx[urlKey];
    if (!url) return null;
    try {
      return parseJson(await client.postApi(url, body, EP.travel), 'Gather', client.base);
    } catch (e) {
      if (e instanceof SignatureError) {
        await loadTravelPage();
        return travelCtx[urlKey] ? parseJson(await client.postApi(travelCtx[urlKey], body, EP.travel), 'Gather', client.base) : null;
      }
      throw e;
    }
  }

  async function doGather(sessionId, initialType = null) {
    const cfg = getConfig();
    const info = await callGatherApi('gatherInfoEndpoint', { material_session_id: sessionId });
    if (!info || info.is_end || !info.material_session) return;
    const ms = info.material_session;
    const itemName = stripHtml(ms.item?.formatted_name || ms.item?.name) || 'material';
    const skillName = ms.material?.skill || 'Gathering';
    const gatherType =
      initialType ||
      classifyGatherType(ms.material?.action_name) ||
      classifyGatherType(ms.material?.skill) ||
      classifyGatherType(ms.material?.type) ||
      null;

    if (gatherType === 'grab' && !cfg.autostep.grabEventLoot) {
      terminal.log('Gather', `Melewati '${itemName}' (grabEventLoot nonaktif).`, 'cyan');
      return;
    }
    if (gatherType !== 'grab' && !cfg.autostep.autoGather) {
      terminal.log('Gather', `Melewati '${itemName}' (autoGather nonaktif).`, 'cyan');
      return;
    }

    const reqLv = Number(ms.material?.level_requirement) || 1;
    const userLv = Number(info.user_skill?.level) || 1;
    if (userLv < reqLv) {
      terminal.log('Gather', `Melewati '${itemName}' (${skillName} butuh Lv.${reqLv}, kamu Lv.${userLv}).`, 'yellow');
      return;
    }
    for (let i = 0; i < 30 && isRunning(); i++) {
      await sleep(Math.max(1000, cfg.minRequestGapMs) + randInt(200, 850));
      const g = await callGatherApi('gatherEndpoint', { id: sessionId, quantity: 1 });
      if (!g) break;
      if (g.status === 'error') {
        if (g.message) terminal.log('Gather', stripHtml(g.message), 'yellow');
        break;
      }
      state.stats.gathered += 1;
      if (gatherType && gatherType in state.stats) state.stats[gatherType] += 1;
      terminal.log('Gather', `${gatherType ? '[' + gatherType + '] ' : ''}${itemName}: ${stripHtml(g.result) || 'berhasil dikumpulkan'}`);
      if (g.is_end) break;
    }
  }

  async function run() {
    const cfg = getConfig();
    if (!travelCtx.endpoint) await loadTravelPage();
    const res = parseJson(await client.postApi(travelCtx.endpoint, { _token: client.token }, EP.travel), 'Autostep', client.base);
    const stepAt = Date.now();
    state.stats.steps += 1;
    if (res.currentGold !== undefined) {
      const g = toInt(res.currentGold);
      if (!Number.isNaN(g)) state.player.gold = g;
    }
    if (res.level !== undefined) {
      const lv = toInt(res.level);
      if (!Number.isNaN(lv)) state.player.level = lv;
    }
    if (res.exp_percentage !== undefined) {
      const ep = toInt(res.exp_percentage);
      if (!Number.isNaN(ep)) state.player.expPercent = ep;
    }

    const p = state.player;
    const enc = parseTravelEncounter(res.text, res.heading);
    if (enc.kind === 'npc' && cfg.autobattle.enabled) {
      if (p.healthPercent <= cfg.autobattle.healthPercentThreshold) {
        terminal.log('Step', `Melewati '${enc.enemy}' karena HP rendah (${p.healthPercent}%).`, 'red');
      } else {
        terminal.log('Step', `Bertemu '${enc.enemy}', masuk antrean pertarungan.`);
        state.fights.push({ url: enc.url, enemy: enc.enemy, source: 'travel' });
      }
    } else if (enc.kind === 'material') {
      if (enc.skillTooLow) {
        terminal.log('Gather', `Melewati material${enc.gatherType ? ` (${enc.gatherType})` : ''}: level skill belum cukup.`, 'yellow');
      } else if (!cfg.autostep.autoGather && !cfg.autostep.grabEventLoot) {
        terminal.log('Step', 'Menemukan material (autoGather & grabEventLoot nonaktif).', 'cyan');
      } else if (enc.gatherType === 'grab' && !cfg.autostep.grabEventLoot) {
        terminal.log('Step', 'Menemukan event loot/grab (grabEventLoot nonaktif).', 'cyan');
      } else if (enc.gatherType && enc.gatherType !== 'grab' && !cfg.autostep.autoGather) {
        terminal.log('Step', `Menemukan material (${enc.gatherType}) tetapi autoGather nonaktif.`, 'cyan');
      } else {
        await doGather(enc.sessionId, enc.gatherType);
      }
    } else if (enc.kind === 'item') {
      state.stats.items += 1;
      terminal.log('Step', `Menemukan item '${enc.item}'!`);
      const discord = getDiscord();
      if (discord) discord.notifyItem(enc.item, 'Travel');
    } else {
      const goldGain = toInt(res.gold_amount);
      const expGain = toInt(res.exp_amount);
      const rewards = [];
      if (goldGain > 0) rewards.push(`+${goldGain.toLocaleString()} gold`);
      if (expGain > 0) rewards.push(`+${expGain.toLocaleString()} EXP`);
      const desc = rewards.length ? rewards.join(', ') : stripHtml(res.heading || res.text).slice(0, 70) || 'melangkah';
      terminal.log('Step', desc);
    }

    const wait = humanStepDelay(res.wait_length, enc.kind, Date.now() - stepAt);
    getScheduler().schedule('step', wait);
  }

  return {
    loadTravelPage,
    callGatherApi,
    doGather,
    run,
  };
}

module.exports = {
  createTravelTask,
  humanStepDelay,
};
