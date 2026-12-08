// session.test.mjs — js/session.js as the engine client drives it: the AI's
// turns on the client's timers (runtime fixed steps), the match clock
// advanced by the client (advanceClock), pause holding both, a journey
// match played to its results with progress, achievements and the local board.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('../js/rules.js');
const C = require('../js/content.js');
const { Session } = require('../js/session.js');
const P = require('../js/progress.js');

function harness() {
  const queue = [];
  let seq = 0;
  const timers = {
    setTimeout(fn, ms) { const id = ++seq; queue.push({ id, ms, fn }); return id; },
    clearTimeout(id) { const i = queue.findIndex((t) => t.id === id); if (i >= 0) queue.splice(i, 1); },
  };
  let saves = 0;
  const doc = P.normalize({});
  const store = { doc, progress: doc.progress, profile: doc.profile, settings: { timingAssist: false, reducedMotion: false }, saveNow() { saves++; }, now: () => 1 };
  const events = [];
  const s = new Session({ store, audio: null, timers, externalClock: true });
  s.onEvent = (name, payload) => events.push({ name, payload });
  const run = () => { while (queue.length) queue.shift().fn(); };
  return { s, queue, run, events, store, saves: () => saves };
}

test('AI turns wait on the client timers; pause drops them, resume brings them back', () => {
  const h = harness();
  const ch = C.CHALLENGES[0];
  h.s.startMatch('challenge', ch, C.challengeToConfig(ch, 'Guest'), { undo: false, hints: false, ranked: true, timeLimitSec: 0 });
  // Play until an AI turn is pending.
  for (let i = 0; i < 50 && !h.queue.length; i++) {
    const acts = R.legalActions(h.s.state, h.s.state.turn);
    h.s.act(acts.find((a) => a.type === 'play') || acts[0], 'x' + i);
  }
  assert.ok(h.queue.length >= 1, 'an AI turn is scheduled');
  assert.ok(h.queue[0].ms >= 550 && h.queue[0].ms <= 1150, 'the browser build\'s thinking delay');
  h.s.pause();
  assert.equal(h.queue.length, 0);
  h.s.resume();
  assert.equal(h.queue.length, 1);
  const turn = h.s.state.turn;
  h.run();
  assert.notEqual(h.s.state.turn, turn);
});

test('the match clock is the client\'s: a speed challenge ends when its time runs out', () => {
  const h = harness();
  const ch = C.CHALLENGES.find((c) => c.timeLimitSec);
  h.s.startMatch('challenge', ch, C.challengeToConfig(ch, 'Guest'), { undo: false, hints: false, ranked: true, timeLimitSec: ch.timeLimitSec });
  h.s.advanceClock(1000);
  assert.equal(h.events.at(-1).name, 'clock');
  assert.equal(h.events.at(-1).payload.remainingMs, ch.timeLimitSec * 1000 - 1000);
  h.s.pause();
  h.s.advanceClock(1e9);
  assert.equal(h.s.state.phase, 'active', 'no time passes while paused');
  h.s.resume();
  h.s.advanceClock(ch.timeLimitSec * 1000);
  assert.equal(h.s.state.phase, 'match-over');
  const res = h.events.find((e) => e.name === 'results');
  assert.equal(res.payload.terminal.reason, 'time-expired');
});

test('a journey match to its results: stars, stats, achievements, the local board', () => {
  const h = harness();
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  try {
    const stage = C.JOURNEY[0];
    h.s.startMatch('journey', stage, C.stageToConfig(stage, 'Guest'), { undo: true, hints: true, ranked: false, timeLimitSec: 0 });
    for (let i = 0; i < 2000 && h.s.state.phase !== 'match-over'; i++) {
      h.run();
      const st = h.s.state;
      if (st.phase === 'round-over') { h.s.continueNextRound(); continue; }
      if (st.phase !== 'active' || st.players[st.turn].kind !== 'human') continue;
      const acts = R.legalActions(st, st.turn);
      h.s.act(acts.find((a) => a.type === 'play') || acts[0], 'm' + i);
    }
    const res = h.events.find((e) => e.name === 'results').payload;
    assert.equal(res.won, true);
    assert.ok(res.stars >= 1);
    assert.equal(h.store.progress.journey[stage.id].stars, res.stars);
    assert.equal(h.store.progress.stats.matches, 1);
    assert.deepEqual(P.rulesetStats(h.store.progress, 'draw'), { games: 1, wins: 1, winRate: 100, bestScore: res.entry.score });
    assert.equal(P.rulesetStats(h.store.progress, 'block').games, 0);
    assert.ok(h.store.progress.achievements.first_win);
    assert.equal(P.localBoard().length, 1);
    assert.equal(P.localBoard('draw')[0].score, res.entry.score);
    assert.ok(h.saves() > 0);
  } finally { delete globalThis.localStorage; }
});

test('replaying a ranked All Fives daily keeps its first recorded result', () => {
  const { s, store, events } = harness();
  const mem = new Map();
  globalThis.localStorage = { getItem: key => mem.get(key) ?? null, setItem: (key, value) => mem.set(key, value) };
  const daily = C.dailyForDate(new Date('2026-12-04T12:00:00Z'));
  try {
    for (const score of [15, 20]) {
      s.startMatch('daily', daily, C.dailyToConfig(daily, 'Guest'), { ranked: true, timeLimitSec: 1 });
      s.state.players[0].score = score;
      s.advanceClock(1000);
    }
    const results = events.filter(event => event.name === 'results').map(event => event.payload);
    assert.deepEqual(results.map(result => result.submitScore), [true, false]);
    assert.deepEqual(store.progress.daily[daily.dateKey], { won: true, score: 15 });
    assert.deepEqual(P.localBoard('all-fives').map(entry => entry.score), [15]);
  } finally { delete globalThis.localStorage; }
});

const partnershipSeats = Array.from({ length: 4 }, (_, index) => ({
  id: 'seat-' + index, name: 'Seat ' + (index + 1), kind: 'human',
}));
const domino = (a, b) => R.tileSet(6).find(tile => tile.a === a && tile.b === b).id;
const partnership = (config = {}) => R.createCustomState({
  seed: 'partnership-setup',
  players: partnershipSeats,
  ruleset: { partnership: true, drawRule: 'none', ...config.ruleset },
  hands: config.hands || [[domino(0, 1)], [domino(0, 3)], [domino(3, 5)], [domino(0, 4)]],
  chain: config.chain || [{ id: domino(6, 6), left: 6, right: 6 }],
  turn: 0,
});

test('a blocked partnership scores combined pips even when the losing team has the lowest individual hand', () => {
  const state = partnership({ ruleset: { targetScore: 2 } });
  for (let seat = 0; seat < 4; seat++) assert.ok(R.applyCommand(state, seat, { type: 'pass' }).ok);
  assert.deepEqual(state.roundResult.teamPips, [9, 7]);
  assert.deepEqual(state.roundResult.winners, [1, 3]);
  assert.deepEqual(state.roundResult.winningTeams, [1]);
  assert.deepEqual(state.roundResult.breakdown, [{ player: 1, team: 1, fromOpponents: 9, ownRemainder: 7, points: 2 }]);
  assert.deepEqual(state.terminal.teamScores, [0, 2]);
  assert.deepEqual(state.terminal.ranking.map(row => row.player), [1, 3, 0, 2]);
  assert.equal(state.terminal.winningTeam, 1);
});

test('finishing a hand subtracts the winning partner’s remaining pips exactly once', () => {
  const state = partnership({
    hands: [[domino(1, 6)], [domino(5, 5)], [domino(0, 5)], [domino(2, 3)]],
  });
  assert.ok(R.applyCommand(state, 0, { type: 'play', tileId: domino(1, 6), end: 'left' }).ok);
  assert.deepEqual(state.roundResult.teamPips, [5, 15]);
  assert.deepEqual(state.roundResult.winners, [0, 2]);
  assert.deepEqual(R.teamScores(state), [10, 0]);
  assert.ok(R.nextRound(state).ok);
  assert.deepEqual(R.teamScores(state), [10, 0]);
});

test('partnership closes as soon as both teammates’ live fives reach the team target', () => {
  const state = partnership({
    ruleset: { scoring: 'all-fives', targetScore: 15 },
    chain: [{ id: domino(1, 2), left: 1, right: 2 }],
    hands: [[domino(1, 3), domino(0, 0)], [domino(2, 4), domino(0, 1)],
      [domino(3, 6), domino(0, 2)], [domino(2, 5)]],
  });
  assert.equal(R.applyCommand(state, 0, { type: 'play', tileId: domino(1, 3), end: 'left' }).event.fivesScore.points, 5);
  assert.ok(R.applyCommand(state, 1, { type: 'play', tileId: domino(2, 4), end: 'right' }).ok);
  assert.equal(R.applyCommand(state, 2, { type: 'play', tileId: domino(3, 6), end: 'left' }).event.fivesScore.points, 10);
  assert.deepEqual(state.terminal.scores, [5, 0, 10, 0]);
  assert.deepEqual(state.terminal.teamScores, [15, 0]);
  assert.equal(state.terminal.winningTeam, 0);
  assert.equal(state.roundResult, null);
});

test('equal partnership pips award zero and an exactly tied match stays tied', () => {
  const state = partnership({
    ruleset: { maxRounds: 1 },
    hands: [[domino(0, 1)], [domino(0, 2)], [domino(2, 3)], [domino(0, 4)]],
  });
  for (let seat = 0; seat < 4; seat++) assert.ok(R.applyCommand(state, seat, { type: 'pass' }).ok);
  assert.deepEqual(state.roundResult.winningTeams, [0, 1]);
  assert.deepEqual(state.terminal.teamScores, [0, 0]);
  assert.equal(state.terminal.tied, true);
  assert.throws(() => R.createMatch({ players: partnershipSeats.slice(0, 3), ruleset: { partnership: true } }), RangeError);
});

test('a partner is always opposite the current hotseat viewer', () => {
  const { s } = harness();
  s.startMatch('practice', null, { seed: 'hotseat-pairs', players: partnershipSeats, ruleset: { partnership: true } });
  for (let seat = 0; seat < 4; seat++) {
    s.state.turn = seat;
    const view = s.buildView();
    assert.equal(view.myName, partnershipSeats[seat].name);
    assert.equal(view.opponents[1].name, partnershipSeats[(seat + 2) % 4].name);
    assert.equal(view.opponentPositions[1].x, 0);
  }
});

test('partnership results credit a win and aggregate score to a human whose partner scored', () => {
  const { s, events } = harness();
  const players = partnershipSeats.map((seat, i) => ({ ...seat, kind: i === 0 ? 'human' : 'ai' }));
  s.startMatch('practice', null, { seed: 'team-outcome', players, ruleset: { partnership: true } }, { timeLimitSec: 1 });
  s.state.players[0].score = 5;
  s.state.players[1].score = 20;
  s.state.players[2].score = 25;
  s.advanceClock(1000);
  const result = events.find(event => event.name === 'results').payload;
  assert.equal(result.won, true);
  assert.equal(result.entry.score, 30);
  assert.deepEqual(result.terminal.teamScores, [30, 20]);
});
