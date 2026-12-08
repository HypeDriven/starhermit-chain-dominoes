// StarHermit result handler for the separate Chain Dominoes ruleset boards.
//
// Flow (StarHermit.submitScores in starhermit-sdk.js): the client opens a practice
// session (POST /games/{slug}/sessions/ai), sends {type:'result', scores:{key:n}} on
// the gameplay socket, and this script range-checks each score against its board and
// returns it in `scores`, then ends the session. Runs in the platform's Jint sandbox:
// one file, no imports, no Date/Math.random.
'use strict';

// BOARDS:BEGIN — JSON, read by tools/leaderboards.mjs to create the boards.
var BOARDS = {
  "high-score": { "name": "High score", "scoreType": "integer", "sortDirection": "desc", "minScore": 0, "maxScore": 10000 },
  "draw-score": { "name": "Draw", "scoreType": "integer", "sortDirection": "desc", "minScore": 0, "maxScore": 10000 },
  "block-score": { "name": "Block", "scoreType": "integer", "sortDirection": "desc", "minScore": 0, "maxScore": 10000 },
  "all-fives-score": { "name": "All Fives", "scoreType": "integer", "sortDirection": "desc", "minScore": 0, "maxScore": 10000 }
};
// BOARDS:END

function valid(board, v) {
  if (typeof v !== 'number' || !isFinite(v)) return false;
  if (board.scoreType !== 'decimal' && Math.floor(v) !== v) return false;
  if (board.scoreType === 'time-ms' && v < 0) return false;
  if (board.minScore != null && v < board.minScore) return false;
  if (board.maxScore != null && v > board.maxScore) return false;
  return true;
}

globalThis.game = {
  tickRateHz: 0,

  createSession: function (ctx) {
    return { ok: true, sessionState: { startedAt: ctx.now, summary: { status: 'active' } } };
  },

  onPlayerMessage: function (ctx) {
    var data = ctx.message.data || {};
    var state = ctx.sessionState || {};
    if (state.summary && state.summary.status === 'finished') return { ok: false, error: 'Result already submitted' };
    if (data.type !== 'result' || !data.scores || typeof data.scores !== 'object' || Array.isArray(data.scores)) {
      return { ok: false, error: 'Unknown command' };
    }
    var from = ctx.message.from;
    var keys = Object.keys(data.scores);
    var key = keys[0], scores = {}, accepted = [];
    if (keys.length === 1 && Object.prototype.hasOwnProperty.call(BOARDS, key) && valid(BOARDS[key], data.scores[key])) {
      scores[key] = {};
      scores[key][from] = data.scores[key];
      accepted.push(key);
    }
    state.summary = { status: 'finished' };
    return {
      ok: true,
      sessionState: state,
      scores: scores,
      broadcast: [{ to: [from], data: { type: 'result-ack', accepted: accepted } }],
      result: { kind: 'finished', reason: 'result' }
    };
  },

  onTick: function () { return { ok: true }; }
};
