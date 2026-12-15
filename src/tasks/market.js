'use strict';

const { EP } = require('../config');
const { parseJson, parseListings, randInt, sleep, stripHtml } = require('../parsers');

function createMarketTask(ctx) {
  const { getConfig, client, state, terminal, getScheduler } = ctx;

  async function run() {
    const cfg = getConfig();
    const scheduler = getScheduler();
    const c = cfg.marketbot;
    if (!c.itemNameFilter) {
      terminal.log('Market', 'itemNameFilter kosong, Market Bot dimatikan.', 'yellow');
      c.enabled = false;
      return;
    }
    if (c.amount === 0) {
      terminal.log('Market', 'Jumlah target tercapai, Market Bot dimatikan.', 'yellow');
      c.enabled = false;
      return;
    }
    const params = new URLSearchParams({ item_name: c.itemNameFilter });
    if (c.minLevel > 0) params.set('min_level', String(c.minLevel));
    if (c.maxLevel !== -1) params.set('max_level', String(c.maxLevel));
    if (c.maxPrice !== -1) params.set('max_cost', String(c.maxPrice));
    const q = `${EP.market}?${params.toString()}`;
    terminal.log('Market', `Mencari ${c.amount === -1 ? '∞' : c.amount}x '${c.itemNameFilter}'...`);

    const res = await client.get(q, { referer: EP.market });
    for (const l of parseListings(res.text)) {
      if (c.amount === 0) break;
      if (c.maxPrice !== -1 && l.price > c.maxPrice) continue;
      if (!(state.player.gold >= l.priceWithFee)) {
        terminal.log('Market', `Gold tidak cukup untuk '${l.name}' (${l.priceWithFee.toLocaleString()} + fee).`, 'yellow');
        if (c.amount === -1) c.enabled = false;
        break;
      }
      const buy = parseJson(await client.postJson(EP.marketBuy(l.id), {}, q), 'Market Bot', client.base);
      if (buy.type === 'success') {
        state.stats.bought += 1;
        state.player.gold -= l.priceWithFee;
        if (c.amount > 0) c.amount -= 1;
        terminal.log('Market', `Membeli '${l.name}' seharga ${l.priceWithFee.toLocaleString()} gold dari ${l.seller}.`);
      } else if (buy.result) {
        terminal.log('Market', stripHtml(buy.result), 'yellow');
      }
      await sleep(cfg.minRequestGapMs);
    }
    scheduler.schedule('market', c.fastMode ? randInt(3000, 4000) : randInt(8000, 10000));
  }

  return { run };
}

module.exports = {
  createMarketTask,
};
