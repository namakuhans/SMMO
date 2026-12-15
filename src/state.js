'use strict';

function createBotState() {
  return {
    player: {},
    paused: false,
    pauseReason: '',
    waitingVerify: null,
    lastBossText: '',
    working: false,
    workEndsAt: 0,
    lastWorkLog: 0,
    fights: [],
    bossAlertedId: null,
    stats: {
      steps: 0,
      gathered: 0,
      mine: 0,
      chop: 0,
      catch: 0,
      salvage: 0,
      grab: 0,
      attacks: 0,
      fightsWon: 0,
      fightsLost: 0,
      quests: 0,
      jobs: 0,
      items: 0,
      bought: 0,
      verifications: 0,
    },
    travel: { endpoint: null, gatherInfoEndpoint: null, gatherEndpoint: null },
    battle: { generateEnemyEndpoint: null, arenaCost: 0, useBank: false },
    quest: { performEndpoint: null, expeditions: [], availableQuantities: [1], fetchedAt: 0 },
  };
}

function invalidateSignedEndpoints(state) {
  state.travel.endpoint = null;
  state.travel.gatherInfoEndpoint = null;
  state.travel.gatherEndpoint = null;
  state.battle.generateEnemyEndpoint = null;
  state.quest.performEndpoint = null;
}

function formatStatsLine(s = {}) {
  const st = s || {};
  return (
    `Steps:${st.steps || 0} | ` +
    `Mine:${st.mine || 0} Chop:${st.chop || 0} Catch:${st.catch || 0} Salvage:${st.salvage || 0} Grab:${st.grab || 0} | ` +
    `Atk:${st.attacks || 0}(W:${st.fightsWon || 0}/L:${st.fightsLost || 0}) | ` +
    `Quest:${st.quests || 0} Job:${st.jobs || 0} Item:${st.items || 0} Market:${st.bought || 0} Verif:${st.verifications || 0}`
  );
}

function createScheduler(defs) {
  const tasks = {};
  for (const d of defs) {
    tasks[d.name] = { ...d, nextAt: 0 };
  }

  function schedule(name, ms) {
    if (tasks[name]) tasks[name].nextAt = Date.now() + ms;
  }

  function runNow(name) {
    if (tasks[name]) tasks[name].nextAt = 0;
  }

  function pickDue(now = Date.now()) {
    const active = defs.map((d) => tasks[d.name]).filter((t) => t.enabled());
    let due = null;
    for (const t of active) {
      if (t.nextAt <= now && (!due || t.nextAt < due.nextAt)) due = t;
    }
    return { active, due };
  }

  function nextWakeDelay(active, now = Date.now()) {
    const next = active.length ? Math.min(...active.map((t) => t.nextAt)) : now + 1000;
    return Math.min(1000, Math.max(100, next - now));
  }

  return {
    schedule,
    runNow,
    pickDue,
    nextWakeDelay,
    getTasks: () => tasks,
  };
}

module.exports = {
  createBotState,
  invalidateSignedEndpoints,
  formatStatsLine,
  createScheduler,
};
