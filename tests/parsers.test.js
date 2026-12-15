'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const parsers = require('../src/parsers');

describe('src/parsers.js', () => {
  it('classifies gathering types from skill/action labels', () => {
    assert.equal(parsers.classifyGatherType('Mining'), 'mine');
    assert.equal(parsers.classifyGatherType('Mine'), 'mine');
    assert.equal(parsers.classifyGatherType('Woodcutting'), 'chop');
    assert.equal(parsers.classifyGatherType('Chop'), 'chop');
    assert.equal(parsers.classifyGatherType('Fishing'), 'catch');
    assert.equal(parsers.classifyGatherType('Catch'), 'catch');
    assert.equal(parsers.classifyGatherType('Salvaging'), 'salvage');
    assert.equal(parsers.classifyGatherType('Salvage'), 'salvage');
    assert.equal(parsers.classifyGatherType('Treasure Hunting'), 'grab');
    assert.equal(parsers.classifyGatherType('Grab Event Loot'), 'grab');
    assert.equal(parsers.classifyGatherType('Unknown action'), null);
  });

  it('extracts gather action from buttons/links without false-matching inline JS or CSS classes', () => {
    assert.equal(parsers.extractGatherActionFromHtml('<button class="btn">Mine</button>'), 'mine');
    assert.equal(parsers.extractGatherActionFromHtml('<a href="#"><span>Chop</span></a>'), 'chop');
    assert.equal(parsers.extractGatherActionFromHtml('<button>Catch</button>'), 'catch');
    assert.equal(parsers.extractGatherActionFromHtml('<button>Salvage</button>'), 'salvage');
    assert.equal(parsers.extractGatherActionFromHtml('<button>Grab</button>'), 'grab');
    assert.equal(
      parsers.extractGatherActionFromHtml(
        '<script>try{x()}catch(e){}</script><div class="catch mine">Nothing</div><button>Gather</button>'
      ),
      null
    );
  });

  it('parses travel encounters for material, NPC, item, and other', () => {
    const matMine = parsers.parseTravelEncounter(
      '<button>Mine</button><script>material_session_id: "abc_123"</script>',
      'Iron Ore'
    );
    assert.deepEqual(matMine, {
      kind: 'material',
      sessionId: 'abc_123',
      gatherType: 'mine',
      skillTooLow: false,
    });

    const matLow = parsers.parseTravelEncounter(
      "<div>Your skill level isn't high enough</div><a href='/crafting/material/gather/99'>Chop</a>",
      'Oak'
    );
    assert.deepEqual(matLow, {
      kind: 'material',
      sessionId: 99,
      gatherType: 'chop',
      skillTooLow: true,
    });

    const npc = parsers.parseTravelEncounter('<a href="/npcs/attack/42">Attack</a>', 'Goblin');
    assert.deepEqual(npc, { kind: 'npc', url: '/npcs/attack/42', enemy: 'Goblin' });

    const item = parsers.parseTravelEncounter('<span id="item-id-1">Rusty Sword</span>');
    assert.deepEqual(item, { kind: 'item', item: 'Rusty Sword' });

    const other = parsers.parseTravelEncounter('<p>You walked down the road.</p>');
    assert.deepEqual(other, { kind: 'other' });
  });

  it('detects defeat responses accurately without false positives', () => {
    assert.equal(parsers.isDefeatResponse({ type: 'error', title: 'Oh no!', result: 'You lost' }, 10), true);
    assert.equal(parsers.isDefeatResponse({ type: 'error', title: 'Battle', result: 'You have been defeated!' }, 25), true);
    assert.equal(parsers.isDefeatResponse({ type: 'info' }, 0), true);
    assert.equal(parsers.isDefeatResponse({ type: 'error', title: 'Slow down', result: 'Please wait a moment' }, 80), false);
    assert.equal(parsers.isDefeatResponse({ type: 'success', result: 'Hit!' }, 80), false);
    assert.equal(parsers.isDefeatResponse({ type: 'error', title: 'Error', result: 'Too fast' }, NaN), false);
  });

  it('picks quests and parses market listings', () => {
    const picked = parsers.pickQuest(
      [
        { id: 1, success_chance: 100, is_completed: true },
        { id: 2, success_chance: 90, is_completed: false },
        { id: 3, success_chance: 100, is_completed: false },
      ],
      { minimumPercentage: 100, onlyUncompleted: true }
    );
    assert.equal(picked.id, 3);

    const listings = parsers.parseListings(`
      <table>
        <tr id="listing-55">
          <script>itemAction = 'buy'; item.name = 'Iron\\'s Helm'; item.price = '1,000'; item.priceWithFee = '1,025';</script>
          <td>Listed by Alice</div></td>
        </tr>
      </table>
    `);
    assert.equal(listings.length, 1);
    assert.equal(listings[0].id, '55');
    assert.equal(listings[0].name, "Iron's Helm");
    assert.equal(listings[0].price, 1000);
    assert.equal(listings[0].priceWithFee, 1025);
    assert.equal(listings[0].seller, 'Alice');
  });

  it('parses player API, window.user HTML, and challenge responses', () => {
    const apiPlayer = parsers.parsePlayerApi({
      username: 'Hero',
      level: '12',
      current_hp: 90,
      max_hp: 100,
      hp_percent: 90,
      gold: '12,345',
    });
    assert.equal(apiPlayer.username, 'Hero');
    assert.equal(apiPlayer.level, 12);
    assert.equal(apiPlayer.gold, 12345);

    const htmlPlayer = parsers.parsePlayer('<script>window.user = {"name":"Mage","level":5,"gold":500};</script>');
    assert.equal(htmlPlayer.username, 'Mage');
    assert.equal(htmlPlayer.level, 5);
    assert.equal(htmlPlayer.gold, 500);

    assert.equal(parsers.looksLikeChallenge('https://web.simple-mmo.com/travel', 399, '{}', ''), true);
    assert.equal(parsers.looksLikeChallenge('https://web.simple-mmo.com/i-am-not-a-bot', 200, '<html></html>', ''), true);
    assert.equal(
      parsers.extractVerifyUrl('<a href="/i-am-not-a-bot?new_page=true">Open</a>', 'https://web.simple-mmo.com'),
      'https://web.simple-mmo.com/i-am-not-a-bot?new_page=true'
    );
  });
});
