'use strict';

const { SessionError } = require('../errors');
const { EP } = require('../config');
const { extractGameData, fmtDuration, needsLogin } = require('../parsers');

function createJobTask(ctx) {
  const { getConfig, client, state, terminal, getScheduler } = ctx;

  async function run() {
    const cfg = getConfig();
    const scheduler = getScheduler();
    const c = cfg.autojob;
    const p = state.player;
    if (c.jobAmount === 0) {
      terminal.log('Job', 'jobAmount = 0, Autojob dimatikan.', 'yellow');
      c.enabled = false;
      return;
    }
    if (c.onlyWhenFinished) {
      const busy =
        (cfg.autobattle.enabled && cfg.autobattle.autoBattleArena && p.energy > 0) ||
        (cfg.autoquest.enabled && p.questPoints > 0);
      if (busy) {
        scheduler.schedule('job', 5000);
        return;
      }
    }

    const page = await client.get(EP.profession, { referer: EP.home });
    if (needsLogin(page)) throw new SessionError('Sesi berakhir saat membuka /profession');
    const gd = extractGameData(page.text);
    const remaining = Number(gd['profession.work.remaining_time']) || 0;
    if (remaining > 0) {
      state.working = true;
      state.workEndsAt = Date.now() + remaining;
      terminal.log('Job', `Profesi sedang berjalan, sisa ${fmtDuration(remaining)}.`, 'cyan');
      scheduler.schedule('job', Math.min(remaining + 5000, 300000));
      return;
    }
    state.working = false;

    const curEnergy = Number(gd['profession.current_energy']) || 0;
    const energyCost = Math.max(1, Number(gd['profession.energy_cost']) || 1);
    const unitMin = Math.max(1, Number(gd['profession.duration.wait_length_in_minutes']) || 10);
    const maxAmount = Number(gd['profession.duration.max_amount']) || 0;
    const maxMinutes = Math.min(maxAmount, Math.floor(curEnergy / energyCost) * unitMin);
    if (maxMinutes < 1) {
      terminal.log('Job', `Energi profesi habis (${curEnergy}/${gd['profession.max_energy'] || '?'}).`, 'yellow');
      scheduler.schedule('job', 60000);
      return;
    }

    const minutes = c.jobAmount === -1 ? maxMinutes : Math.min(c.jobAmount, maxMinutes);
    const res = await client.request('POST', EP.professionStart, {
      form: { _token: client.token, minutes: String(minutes) },
      referer: EP.profession,
    });
    if (res.status !== 200) throw new Error(`Autojob gagal: HTTP ${res.status}`);

    state.stats.jobs += 1;
    if (c.jobAmount > 0) {
      c.jobAmount = Math.max(0, c.jobAmount - minutes);
      if (c.jobAmount === 0) c.enabled = false;
    }
    state.working = true;
    state.workEndsAt = Date.now() + minutes * 60000;
    terminal.log('Job', `Memulai profesi selama ${minutes} menit.`);
    scheduler.runNow('home');
    scheduler.schedule('job', Math.min(minutes * 60000 + 5000, 300000));
  }

  return { run };
}

module.exports = {
  createJobTask,
};
