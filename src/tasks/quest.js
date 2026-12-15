'use strict';

const { SessionError, SignatureError } = require('../errors');
const { EP } = require('../config');
const { extractGameData, isUrlExpired, needsLogin, parseJson, pickQuest, randInt, stripHtml } = require('../parsers');

function createQuestTask(ctx) {
  const { getConfig, client, state, terminal, getDiscord, getScheduler } = ctx;
  const questCtx = state.quest;

  async function loadQuestsPage() {
    const page = await client.get(EP.quests, { referer: EP.home });
    if (needsLogin(page)) throw new SessionError('Sesi berakhir saat membuka /quests');
    const gd = extractGameData(page.text);
    questCtx.performEndpoint = gd['expedition.perform_endpoint'] || null;
    questCtx.expeditions = gd['expedition.expeditions'] || [];
    questCtx.availableQuantities = gd['expedition.available_quantities'] || [1];
    questCtx.fetchedAt = Date.now();
  }

  async function run() {
    const cfg = getConfig();
    const scheduler = getScheduler();
    const c = cfg.autoquest;
    const p = state.player;
    if (!(p.questPoints > 0)) {
      terminal.log('Quest', 'Quest point habis...', 'red');
      scheduler.schedule('quest', 15000);
      return;
    }
    if (!questCtx.performEndpoint || isUrlExpired(questCtx.performEndpoint) || Date.now() - questCtx.fetchedAt > 60000) {
      await loadQuestsPage();
    }
    const q = pickQuest(questCtx.expeditions, c);
    if (!q) {
      const best = Math.max(0, ...questCtx.expeditions.map((x) => Number(x.success_chance) || 0));
      terminal.log('Quest', `Tidak ada quest >= ${c.minimumPercentage}% (peluang tertinggi saat ini ${best}%).`, 'yellow');
      scheduler.schedule('quest', 30000);
      return;
    }
    const remainingNeeded =
      c.onlyUncompleted && q.progress?.required ? Math.max(1, q.progress.required - (q.progress.current || 0)) : Infinity;
    const allowedQty = questCtx.availableQuantities.filter((n) => n <= p.questPoints && n <= remainingNeeded);
    const qty = allowedQty.length ? Math.max(...allowedQty) : 1;

    let res;
    try {
      res = parseJson(await client.postApi(questCtx.performEndpoint, { expedition_id: q.id, quantity: qty }, EP.quests), 'Autoquest', client.base);
    } catch (e) {
      if (e instanceof SignatureError) {
        await loadQuestsPage();
        res = parseJson(await client.postApi(questCtx.performEndpoint, { expedition_id: q.id, quantity: qty }, EP.quests), 'Autoquest', client.base);
      } else {
        throw e;
      }
    }
    const used = Number(res.quantity) || qty;
    state.player.questPoints = Math.max(0, p.questPoints - used);
    if (Array.isArray(res.available_quantities)) questCtx.availableQuantities = res.available_quantities;

    if (res.status === 'success') {
      state.stats.quests += used;
      if (q.progress) {
        q.progress.current = (Number(q.progress.current) || 0) + used;
        if (q.progress.required && q.progress.current >= q.progress.required) q.is_completed = true;
      }
      if (Array.isArray(res.looted_items)) {
        state.stats.items += res.looted_items.length;
        const discord = getDiscord();
        if (discord) {
          for (const li of res.looted_items) discord.notifyItem(stripHtml(li) || 'item', 'Quest');
        }
      }
      const rewardTxt = res.rewards ? ` [${stripHtml(res.rewards)}]` : '';
      terminal.log('Quest', `Quest '${q.title}' (${used}x) berhasil!${rewardTxt}`);
    } else {
      terminal.log('Quest', `Quest '${q.title}' gagal: ${stripHtml(res.message)}`, 'yellow');
    }
    scheduler.runNow('home');
    scheduler.schedule('quest', 2500 + randInt(0, 500));
  }

  return {
    loadQuestsPage,
    run,
  };
}

module.exports = {
  createQuestTask,
};
