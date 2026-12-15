'use strict';

const { fmtDuration } = require('../parsers');

function createBossTask(ctx, battleTask) {
  const { state, terminal, getDiscord, getScheduler } = ctx;

  async function run() {
    const scheduler = getScheduler();
    const gd = await battleTask.loadBattlePage();
    const boss = gd['battle.world_boss.next'] || (gd['battle.world_boss.upcoming'] || [])[0];
    if (!boss) {
      state.lastBossText = 'Tidak ada jadwal world boss.';
      terminal.log('Boss', state.lastBossText, 'yellow');
      scheduler.schedule('boss', 120000);
      return;
    }
    const left = Number(boss.available_in) || 0;
    if (boss.is_attackable || left <= 0) {
      state.lastBossText = `'${boss.name}' (Lv.${boss.level}) bisa diserang sekarang!`;
      terminal.log('Boss', state.lastBossText, 'cyan');
      if (state.bossAlertedId !== boss.id) {
        terminal.notify('SimpleMMO', `World boss '${boss.name}' bisa diserang!`);
        const discord = getDiscord();
        if (discord) discord.notifyBoss(boss.name, boss.level);
        state.bossAlertedId = boss.id;
      }
      scheduler.schedule('boss', 300000);
    } else {
      state.lastBossText = `Boss berikutnya '${boss.name}' (Lv.${boss.level}), siap dalam ${fmtDuration(left)}.`;
      terminal.log('Boss', state.lastBossText, 'cyan');
      scheduler.schedule('boss', Math.min(300000, Math.max(5000, left)));
    }
  }

  return { run };
}

module.exports = {
  createBossTask,
};
