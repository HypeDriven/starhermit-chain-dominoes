import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const R = require('../js/rules.js');
const AI = require('../js/ai.js');
const { Session } = require('../js/session.js');
const id = (a, b) => R.tileSet(6).find(tile => tile.a === Math.min(a, b) && tile.b === Math.max(a, b)).id;
const placed = (left, right) => ({ id: id(left, right), left, right });

function fixture({ chain = [], hands = [[id(3, 4), id(5, 5)], [id(0, 0), id(4, 4)]], ...ruleset } = {}) {
  return R.createCustomState({
    seed: 'fives',
    ruleset: { scoring: 'all-fives', ...ruleset },
    players: [{ id: 'h', kind: 'human' }, { id: 'a', kind: 'ai' }],
    chain, hands, turn: 0,
  });
}

test('the opening tile contributes its two actual faces, including a lone double', () => {
  const state = fixture({ hands: [[id(5, 5), id(6, 6)], [id(0, 0)]] });
  assert.equal(R.openEndTotal(state), 0);
  assert.equal(R.previewPlayScore(state, id(5, 5), 'right'), 10);
  assert.equal(R.previewPlayScore(state, id(6, 6), 'right'), 0);
  assert.equal(R.previewPlayScore(state, id(5, 5), 'left'), 0);
  const hit = R.applyCommand(state, 0, { type: 'play', tileId: id(5, 5), end: 'right' });
  assert.deepEqual(hit.event.fivesScore, { player: 0, points: 10, endTotal: 10 });
  assert.equal(R.openEndTotal(state), 10);
  assert.equal(state.players[0].score, 10);
  assert.equal(state.phase, 'active');
  assert.equal(state.turn, 1);
});

test('an exposed 6–6 contributes twelve pips and an interior double contributes none', () => {
  const state = fixture({ chain: [placed(6, 3)], hands: [[id(6, 6), id(4, 6)], [id(2, 6), id(4, 4)]] });
  assert.equal(R.previewPlayScore(state, id(6, 6), 'left'), 15);
  const first = R.applyCommand(state, 0, { type: 'play', tileId: id(6, 6), end: 'left' });
  assert.equal(first.event.fivesScore.points, 15);
  const second = R.applyCommand(state, 1, { type: 'play', tileId: id(2, 6), end: 'left' });
  assert.equal(second.event.fivesScore.points, 5);
  assert.equal(R.openEndTotal(state), 5);
  assert.deepEqual(state.players.map(player => player.score), [15, 5]);
});

const asymmetricEnds = [placed(3, 3), placed(3, 6), placed(6, 2), placed(2, 3)];

test('choosing a scoring side ends an All Fives match as soon as the target is reached', () => {
  const state = fixture({ chain: asymmetricEnds, targetScore: 10 });
  assert.equal(R.previewPlayScore(state, id(3, 4), 'left'), 0);
  assert.equal(R.previewPlayScore(state, id(3, 4), 'right'), 10);
  assert.deepEqual(AI.chooseMove(state, 0, 'hard', null), { type: 'play', tileId: id(3, 4), end: 'right' });
  const result = R.applyCommand(state, 0, { type: 'play', tileId: id(3, 4), end: 'right' });
  assert.equal(result.event.fivesScore.points, 10);
  assert.equal(state.hands[0].length, 1);
  assert.equal(state.roundResult, null);
  assert.equal(state.terminal.reason, 'target-reached');
});

test('a scoring hint picks the correct end and the session exposes points before settlement', () => {
  const state = fixture({ chain: asymmetricEnds });
  const session = new Session({ externalClock: true, timers: { setTimeout: () => 1, clearTimeout() {} } });
  const events = [];
  session.onEvent = (name, data) => events.push([name, data]);
  session.startMatch('practice', null, { seed: 'fives', ruleset: state.ruleset, players: state.players });
  session.state = state;
  const hint = session.hint();
  assert.equal(hint.end, 'right');
  assert.equal(hint.fivesPoints, 10);
  assert.equal(hint.hintText, 'Hint: Try 3|4 on the right end for 10 points.');
  assert.equal(session.buildView().endTotal, 9);
  assert.equal(session.act({ type: hint.type, tileId: hint.tileId, end: hint.end }).ok, true);
  assert.deepEqual(events.find(event => event[0] === 'fives-score'), ['fives-score', { player: 0, points: 10, endTotal: 10 }]);
  assert.equal(session.buildView().players[0].score, 10);
  assert.equal(session.buildView().endTotal, 10);
});

test('ordinary Draw and Block do not award open-end points', () => {
  for (const drawRule of ['until-playable', 'none']) {
    const state = fixture({ chain: asymmetricEnds, scoring: undefined, drawRule });
    assert.equal(R.previewPlayScore(state, id(3, 4), 'right'), 0);
    const result = R.applyCommand(state, 0, { type: 'play', tileId: id(3, 4), end: 'right' });
    assert.equal(result.event.fivesScore, undefined);
    assert.equal(state.players[0].score, 0);
    assert.equal(state.phase, 'active');
  }
});
