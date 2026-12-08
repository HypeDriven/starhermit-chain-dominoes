/* Chain Dominoes — session controller.
 * Owns one match: applies validated commands to the rules engine, schedules
 * AI turns, runs the tutorial step engine, manages undo/hints, timers,
 * the replay envelope, and results/progression. Rendering consumes
 * immutable view snapshots built here; no UI code mutates rules state.
 */
(function (root, factory) {
  const deps = typeof module === 'object' && module.exports
    ? { R: require('./rules.js'), C: require('./content.js'), AI: require('./ai.js'), P: require('./progress.js') }
    : { R: root.ChainDominoesRules, C: root.ChainDominoesContent, AI: root.ChainDominoesAI, P: root.ChainDominoesProgress };
  const api = factory(deps.R, deps.C, deps.AI, deps.P);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ChainDominoesSession = api;
})(typeof self !== 'undefined' ? self : globalThis, function (R, C, AI, P) {
  'use strict';

  const BUILD_VERSION = '1.0.0';
  /** Localized text (native/i18n.ts; identity in node tests). English source strings are the keys. */
  const tr = (key, vars) => {
    if (globalThis.CDMI18N) return globalThis.CDMI18N.T(key, vars);
    return vars ? String(key).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : key;
  };
  const N = (s) => s;
  /** Player names: built-in seats ("You", "Guide", "Player 1") are translated; real names are not. */
  const pn = (name) => tr(name);

  class Session {
    constructor(opts) {
      this.store = opts.store;
      this.audio = opts.audio || null;
      this.renderer = null;            // attached by UI when 3D is available
      // UI callbacks
      this.onView = null;              // (view) => {}
      this.onAnnounce = null;          // (text, kind) => {}
      this.onEvent = null;             // (name, payload) => {}  (round-end, results, tutorial, invalid...)
      this.state = null;
      this.mode = null;                // 'tutorial'|'journey'|'daily'|'practice'|'challenge'
      this.content = null;             // stage/challenge/daily/tutorial def
      this.config = null;
      this.options = { undo: true, hints: true, ranked: false, timeLimitSec: 0 };
      this.paused = false;
      this._aiTimer = null;
      this._actionIds = new Set();     // idempotent command dedupe
      this._undoStack = [];
      this._replay = null;
      this._tutorial = null;           // {def, stepIdx}
      this._elapsedMs = 0;
      this._tickTimer = null;
      this._startedAt = 0;
      this._aiRng = null;
      this.selectedTile = null;
      this._finished = false;
      this.hotseat = false;            // 2+ humans sharing one device (pass-and-play)
      // Timers: the engine client passes its own (runtime fixed steps, so AI
      // turns replay exactly in play scripts) and drives the clock itself
      // through advanceClock(); the defaults are the platform's.
      this._setTimeout = (opts.timers && opts.timers.setTimeout) || ((fn, ms) => setTimeout(fn, ms));
      this._clearTimeout = (opts.timers && opts.timers.clearTimeout) || ((id) => clearTimeout(id));
      this._externalClock = !!opts.externalClock;
    }

    /* ------------------------------------------------------------ start */
    startMatch(mode, content, config, options) {
      this.leave();
      this.mode = mode;
      this.content = content || null;
      this.config = config;
      this.options = Object.assign({ undo: true, hints: true, ranked: false, timeLimitSec: 0 }, options || {});
      this._finished = false;
      this._undoStack = [];
      this._actionIds = new Set();
      this._elapsedMs = 0;
      this._startedAt = Date.now();

      if (mode === 'tutorial' && content && content.setup) {
        this.state = R.createCustomState(content.setup);
        this._tutorial = { def: content, stepIdx: 0 };
      } else {
        this.state = R.createMatch(config);
      }
      this.hotseat = this.state.players.filter(p => p.kind === 'human').length > 1;
      this._aiRng = R.mulberry32(R.hashString(String(config ? config.seed : content.seed) + ':ai'));
      if (this.audio) this.audio.setSeedStream(R.makeStreams(config ? config.seed : 't').av);

      this._replay = {
        version: 1, build: BUILD_VERSION,
        contentVersion: C.CONTENT_VERSION,
        seed: String(config ? config.seed : (content && content.seed) || 'custom'),
        initialHash: R.stateHash(this.state),
        startedAt: this._startedAt,
        commands: [], hashes: [], terminal: null,
      };

      P.telemetry.event('start', { mode });
      this._announce(this._introText());
      this._emitView(true);
      this._emitTutorialStep();
      this._startClock();
      this._maybeRunAI();
      return this.state;
    }

    _introText() {
      const t = this.state.ruleset.targetScore;
      const names = this.state.players.map(p => p.name).join(', ');
      if (this.mode === 'tutorial') return tr(this._tutorial.def.intro);
      if (this.content && this.content.kind === 'daily') return C.dailyGoalText ? C.dailyGoalText(this.content, tr) : tr(this.content.goal);
      return (this.content && (this.content.goal || this.content.blurb) && tr(this.content.goal || this.content.blurb)) ||
        (t > 0 ? tr('First to {n}. Players: {names}.', { n: t, names }) : tr('First to the highest score. Players: {names}.', { names }));
    }

    /* ------------------------------------------------------------- clock */
    _startClock() {
      this._stopClock();
      if (this._externalClock) return;
      let last = Date.now();
      this._tickTimer = setInterval(() => {
        if (this.paused) { last = Date.now(); return; }
        const now = Date.now();
        this.advanceClock(now - last);
        last = now;
      }, 250);
    }
    /** The match clock advances by `ms` of unpaused play (the time limit, the clock event). */
    advanceClock(ms) {
      if (!this.state || this._finished || this.paused) return;
      this._elapsedMs += ms;
      if (this.options.timeLimitSec > 0) {
        const limit = this.options.timeLimitSec * 1000 * (this._assist() ? 1.5 : 1);
        if (this._elapsedMs >= limit) {
          this._finishByTimeout();
        } else if (this.onEvent) {
          this.onEvent('clock', { remainingMs: limit - this._elapsedMs });
        }
      }
    }
    _stopClock() { if (this._tickTimer) { clearInterval(this._tickTimer); this._tickTimer = null; } }
    _assist() { return !!(this.store && this.store.settings.timingAssist); }

    _finishByTimeout() {
      // Speed challenge: time ran out — match ends immediately, highest score wins.
      const st = this.state;
      if (st.ruleset.partnership) {
        R.finishMatch(st, 'time-expired');
        this._handleMatchOver();
        return;
      }
      st.phase = 'match-over';
      const ranking = R.rankPlayers(st);
      st.terminal = {
        reason: 'time-expired', ranking, winner: ranking[0].player,
        scores: st.players.map(p => p.score), rounds: st.round, ticks: st.tick,
        tied: false,
      };
      this._handleMatchOver();
    }

    /* -------------------------------------------------------------- acts */
    // All human input enters here. actionId makes double commits idempotent.
    act(cmd, actionId) {
      if (!this.state || this.paused || this._finished) return { ok: false, reason: 'inactive' };
      if (actionId) {
        if (this._actionIds.has(actionId)) return { ok: false, reason: 'duplicate' };
        this._actionIds.add(actionId);
      }
      const me = this._humanIndex();
      if (me < 0) return { ok: false, reason: 'no-human' };

      // Tutorial gating: only the expected action type is accepted.
      if (this._tutorial && !this._tutorialAllows(cmd)) {
        return this._reject('follow-the-lesson', cmd);
      }
      const reason = R.invalidReason(this.state, me, cmd);
      if (reason) return this._reject(reason, cmd);

      this._pushUndo();
      const res = R.applyCommand(this.state, me, cmd);
      this._afterCommand(res, cmd);
      return res;
    }

    _reject(reason, cmd) {
      if (this.audio) this.audio.invalid();
      if (this.onEvent) this.onEvent('invalid', { reason, cmd });
      this._announce(this._reasonText(reason), 'error');
      return { ok: false, reason };
    }

    _reasonText(reason) {
      const map = {
        'not-your-turn': N('It is not your turn.'),
        'tile-not-in-hand': N('That tile is not in your hand.'),
        'no-matching-end': N('That tile does not match that end.'),
        'must-play-if-able': N('You have a playable tile — you must play it.'),
        'boneyard-empty': N('The boneyard is empty. You must pass.'),
        'must-draw-first': N('Draw from the boneyard first.'),
        'draw-disabled': N('Drawing is disabled at this table.'),
        'draw-limit-one': N('Only one draw per turn at this table.'),
        'move-limit-reached': N('You have reached the move limit.'),
        'game-over': N('The match is over.'),
        'round-over': N('The round is over.'),
        'follow-the-lesson': N('Follow the highlighted lesson step.'),
        'malformed-command': N('That action is not recognized.'),
      };
      return map[reason] ? tr(map[reason]) : tr('Not allowed: {reason}', { reason });
    }

    _afterCommand(res, cmd) {
      if (!res.ok) return;
      const ev = res.event;
      this._replay.commands.push({ tick: this.state.tick, player: ev.player, cmd: { type: cmd.type, tileId: cmd.tileId, end: cmd.end } });
      this._replay.hashes.push({ tick: this.state.tick, hash: R.stateHash(this.state) });
      if (ev.fivesScore && this.onEvent) this.onEvent('fives-score', ev.fivesScore);
      if (this.audio) {
        if (ev.type === 'play') this.audio.place();
        else if (ev.type === 'draw') this.audio.draw();
        else if (ev.type === 'pass') this.audio.pass();
      }
      this.selectedTile = null;
      this._advanceTutorial(ev);
      if (this.state.phase === 'round-over') this._handleRoundOver();
      else if (this.state.phase === 'match-over') this._handleMatchOver();
      else {
        this._emitView();
        // Pass-and-play: the seat changed hands, so say whose device turn it is.
        if (this.hotseat) this._announce(tr('Pass the device. {name} to play.', { name: pn(this.state.players[this.state.turn].name) }));
      }
      this._maybeRunAI();
    }

    /* ---------------------------------------------------------- AI turns */
    // The seat the local device is currently acting for. With a single human
    // that is always the same seat; in pass-and-play the device belongs to
    // whoever is on turn, so control (and the visible hand) follows the turn.
    _humanIndex() {
      if (!this.state) return -1;
      if (this.hotseat) {
        const cur = this.state.players[this.state.turn];
        if (cur && cur.kind === 'human') return this.state.turn;
      }
      return this.state.players.findIndex(p => p.kind === 'human');
    }

    _maybeRunAI() {
      // Never stack timers: a second pending turn would let the AI move twice.
      if (this._aiTimer) { this._clearTimeout(this._aiTimer); this._aiTimer = null; }
      if (!this.state || this._finished || this.paused) return;
      if (this.state.phase !== 'active') return;
      const cur = this.state.players[this.state.turn];
      if (!cur || cur.kind !== 'ai') return;
      if (this.audio) this.audio.opponentTurn();
      const scripted = this._tutorial && cur.difficulty === 'scripted';
      const delay = scripted ? 650 : (this.mode === 'practice' ? 550 : 750) + this._aiRng.next() * 400;
      this._aiTimer = this._setTimeout(() => this._runOneAI(), delay);
    }

    _runOneAI(fast) {
      if (!this.state || this._finished || this.paused) return;
      if (this.state.phase !== 'active') return;
      const p = this.state.turn;
      const pl = this.state.players[p];
      if (!pl || pl.kind !== 'ai') return;
      const move = AI.chooseMove(this.state, p, pl.difficulty === 'scripted' ? 'easy' : pl.difficulty, this._aiRng);
      if (!move) return;
      const res = R.applyCommand(this.state, p, move);
      if (!res.ok) { // should never happen; AI uses legal-action API
        this._runOneAI(fast);
        return;
      }
      if (!fast && res.event.fivesScore && this.onEvent) this.onEvent('fives-score', res.event.fivesScore);
      if (!fast && this.onEvent) {
        const t = move.type === 'play' && typeof move.tileId === 'number' ? R.tileOf(this.state, move.tileId) : null;
        this.onEvent('ai-action', { player: p, name: pl.name, type: move.type, tile: t ? [t.a, t.b] : null });
      }
      if (this.audio && !fast) {
        const ev = res.event;
        if (ev.type === 'play') this.audio.place();
        else if (ev.type === 'draw') this.audio.draw();
        else if (ev.type === 'pass') this.audio.pass();
      }
      this._replay.commands.push({ tick: this.state.tick, player: p, cmd: { type: move.type, tileId: move.tileId, end: move.end } });
      if (this._tutorial) this._advanceTutorial(res.event);
      if (this.state.phase === 'round-over') { this._handleRoundOver(); return; }
      if (this.state.phase === 'match-over') { this._handleMatchOver(); return; }
      this._emitView();
      if (this.state.players[this.state.turn].kind === 'ai') {
        if (fast) this._runOneAI(true);
        else this._maybeRunAI();
      } else if (this.audio && !fast) {
        this.audio.turnYou();
      }
      if (this.state.players[this.state.turn].kind === 'human') {
        this._announceTurn();
      }
    }

    _announceTurn() {
      const st = this.state;
      const acts = R.legalActions(st, st.turn);
      const kinds = new Set(acts.map(a => a.type));
      let msg = tr('Your turn.') + ' ';
      if (kinds.has('play')) msg += tr('Ends are {left} and {right}.', { left: st.leftEnd, right: st.rightEnd });
      else if (kinds.has('draw')) msg += tr('No matching tile — draw from the boneyard.');
      else msg += tr('No moves — you must pass.');
      this._announce(msg);
    }

    // Finish instantly (skip/fast-forward): settle every object into the
    // exact deterministic end state.
    skipToSettled() {
      if (this._aiTimer) { this._clearTimeout(this._aiTimer); this._aiTimer = null; }
      let guard = 0;
      while (this.state && this.state.phase === 'active' &&
             this.state.players[this.state.turn].kind === 'ai' && guard++ < 500) {
        this._runOneAI(true);
      }
      if (this.renderer) this.renderer.settle();
      this._emitView(true);
    }

    /* ------------------------------------------------------ round / match */
    _handleRoundOver() {
      const rr = this.state.roundResult;
      const me = this._humanIndex();
      if (this.store) {
        this.store.progress.stats.rounds += 1;
        if (rr.reason === 'domino' && rr.breakdown.some(award => award.player === me)) this.store.progress.stats.dominos += 1;
        this.store.saveNow();
      }
      P.telemetry.event('round-end', { reason: rr.reason, points: rr.breakdown.map(b => b.points) });
      if (this.audio) {
        // A blocked table gets its own cue first; the win/lose sting follows.
        const blocked = rr.reason === 'blocked';
        if (blocked) this.audio.tableBlocked();
        const delay = blocked ? 0.7 : 0;
        if (rr.winners.includes(me)) this.audio.roundWin(delay); else this.audio.roundLose(delay);
        if (this.renderer) { this.renderer.shake(0.15); }
      }
      this._emitView();
      if (this.onEvent) this.onEvent('round-end', rr);
    }

    continueNextRound() {
      if (!this.state || this.state.phase !== 'round-over') return;
      R.nextRound(this.state);
      // Record the round advance: R.replay() understands 'next-round', and
      // without it the envelope stops replaying at the end of round one.
      this._replay.commands.push({ tick: this.state.tick, player: -1, cmd: { type: 'next-round' } });
      this._emitView(true);
      this._announce(tr('Round {n}. {name} opens.', { n: this.state.round, name: pn(this.state.players[this.state.turn].name) }));
      this._maybeRunAI();
    }

    _handleMatchOver() {
      this._finished = true;
      this._stopClock();
      const st = this.state;
      const me = this._humanIndex();
      const team = R.teamForSeat(st, me);
      const won = team === null ? st.terminal.winner === me : !st.terminal.tied && st.terminal.winningTeam === team;
      const score = team === null ? st.players[me]?.score || 0 : st.terminal.teamScores[team];
      const dateKey = this.mode === 'daily' && this.content?.dateKey;
      const dailyReplay = dateKey && this.store?.progress.daily[dateKey];
      const submitScore = (this.mode === 'daily' && !dailyReplay) || this.mode === 'challenge' || this.mode === 'journey';
      this._replay.terminal = st.terminal;

      // progression + achievements
      const unlocked = [];
      if (this.store) {
        const stats = this.store.progress.stats;
        stats.matches += 1;
        if (won) { stats.wins += 1; stats.streak += 1; stats.bestStreak = Math.max(stats.bestStreak, stats.streak); }
        else stats.streak = 0;
        // Pass-and-play rotates the visible human seat during a match. The
        // device profile always tracks its first human seat.
        if (this.mode !== 'tutorial' && me >= 0) {
          const seat = this.hotseat ? st.players.findIndex(player => player.kind === 'human') : me;
          const seatTeam = R.teamForSeat(st, seat);
          const seatWon = !st.terminal.tied && (seatTeam === null ? st.terminal.winner === seat : st.terminal.winningTeam === seatTeam);
          const seatScore = seatTeam === null ? st.players[seat].score : st.terminal.teamScores[seatTeam];
          P.recordRulesetMatch(this.store.progress, st.ruleset, seatWon, seatScore);
        }
        const u1 = won ? P.unlock(this.store, 'first_win') : null;
        if (u1) unlocked.push(u1);
        if (stats.streak >= 5) { const u = P.unlock(this.store, 'streak_5'); if (u) unlocked.push(u); }
        if (stats.matches >= 100) { const u = P.unlock(this.store, 'marathon_100'); if (u) unlocked.push(u); }

        if (this.mode === 'journey' && won && this.content) {
          const stars = this._starsFor(st, me);
          const prev = this.store.progress.journey[this.content.id] || { stars: 0, bestScore: 0 };
          const hadEntry = !!this.store.progress.journey[this.content.id];
          this.store.progress.journey[this.content.id] = {
            stars: Math.max(prev.stars, stars),
            bestScore: Math.max(prev.bestScore, st.players[me].score),
          };
          if (this.audio && hadEntry && st.players[me].score > prev.bestScore) this.audio.newRecord();
          this.store.progress.masteryXP += stars;
          if (won && this.content.mastery && this.content.number >= 32) {
            const u = P.unlock(this.store, 'milestone_hard'); if (u) unlocked.push(u);
          }
          const allWon = C.JOURNEY.every(s => (this.store.progress.journey[s.id] || {}).stars > 0);
          if (allWon) { const u = P.unlock(this.store, 'journey_complete'); if (u) unlocked.push(u); }
        }
        if (dateKey && !dailyReplay) {
          this.store.progress.daily[dateKey] = { won, score };
          const total = Object.keys(this.store.progress.daily).length;
          if (total >= 7) { const u = P.unlock(this.store, 'daily_7'); if (u) unlocked.push(u); }
        }
        this.store.saveNow();
      }

      // score submission: ruleset/content version/seed/assists/duration
      const entry = {
        score,
        won,
        ruleset: st.ruleset, contentVersion: C.CONTENT_VERSION,
        seed: this._replay.seed, mode: this.mode,
        assists: { hints: this.options.hints, undo: this.options.undo, timingAssist: this._assist() },
        durationMs: this._elapsedMs,
        ticks: st.tick,
      };
      if (submitScore) {
        // Personal bests stay on the local board and in the cloud-saved doc;
        // when signed in the UI also posts the score to the platform board
        // through score-script.js (ui._postToLeaderboard).
        P.localSubmit(Object.assign({ name: this.store ? this.store.profile.name : 'You', at: Date.now(), contentId: this.content ? this.content.id : '' }, entry));
      }

      if (this.audio) (won ? this.audio.matchWin() : this.audio.matchLose());
      this._emitView();
      if (this.onEvent) {
        this.onEvent('results', {
          terminal: st.terminal, won, me,
          roundResult: st.roundResult,
          players: st.players,
          entry, unlocked, submitScore,
          stars: this.mode === 'journey' && won ? this._starsFor(st, me) : 0,
          replay: this._replay,
          elapsedMs: this._elapsedMs,
        });
      }
      if (team !== null) {
        this._announce(st.terminal.tied ? tr('Match tied.') : tr('Team {n} wins.', { n: st.terminal.winningTeam + 1 }));
      } else {
        this._announce(won ? tr('Match won!') : tr('Match over. {name} wins.', { name: pn(st.players[st.terminal.winner].name) }));
      }
    }

    _starsFor(st, me) {
      // star 1: win; star 2: win by >= target/2 margin or in par rounds;
      // star 3: no invalid actions
      let stars = 1;
      const opp = Math.max.apply(null, st.players.filter((_, i) => i !== me).map(p => p.score));
      const par = this.content && this.content.par;
      if ((st.players[me].score - opp) >= 20 || (par && st.round <= par.rounds)) stars += 1;
      if (st.players[me].invalidActions === 0) stars += 1;
      return Math.min(3, stars);
    }

    /* -------------------------------------------------------------- undo */
    _pushUndo() {
      if (!this.options.undo) return;
      if (this.mode === 'daily' || this.mode === 'challenge') return; // ranked: no undo
      // The replay length is captured with the snapshot so undo rewinds the
      // replay envelope too — otherwise the log keeps commands that were
      // rolled back and the envelope no longer replays to the final state.
      this._undoStack.push({
        json: R.serialize(this.state),
        replayLen: this._replay.commands.length,
        hashLen: this._replay.hashes.length,
      });
      if (this._undoStack.length > 60) this._undoStack.shift();
    }
    canUndo() {
      return this.options.undo && this._undoStack.length > 0 && !this._finished &&
        this.mode !== 'daily' && this.mode !== 'challenge';
    }
    undo() {
      if (!this.canUndo()) return { ok: false };
      if (this._aiTimer) { this._clearTimeout(this._aiTimer); this._aiTimer = null; }
      // Restore to just before the human's last command (AI moves after it
      // are replayed deterministically only if the human repeats choices —
      // simplest fair rule: roll back to the human's previous decision point).
      while (this._undoStack.length) {
        const snap = this._undoStack.pop();
        this.state = R.deserialize(snap.json);
        this._replay.commands.length = Math.min(this._replay.commands.length, snap.replayLen);
        this._replay.hashes.length = Math.min(this._replay.hashes.length, snap.hashLen);
        if (this.state.phase === 'active' && this.state.players[this.state.turn].kind === 'human') break;
      }
      this.selectedTile = null;
      this._emitView(true);
      this._announce(tr('Undone. Your turn.'));
      if (this.audio) this.audio.undoMove();
      return { ok: true };
    }

    /* -------------------------------------------------------------- hint */
    hint() {
      if (!this.options.hints || !this.state || this._finished) return null;
      const me = this._humanIndex();
      if (this.state.turn !== me || this.state.phase !== 'active') return null;
      const st = this.state;
      let move = null;
      let fivesPoints = 0;
      if (st.ruleset.scoring === 'all-fives') {
        for (const candidate of R.legalActions(st, me)) {
          if (candidate.type !== 'play') continue;
          const points = R.previewPlayScore(st, candidate.tileId, candidate.end);
          if (points > fivesPoints) { move = candidate; fivesPoints = points; }
        }
      }
      move = move ? { ...move, fivesPoints } : AI.chooseMove(st, me, 'hard', null);
      if (!move) return null;
      if (this.audio) this.audio.hint();
      let text;
      if (move.type === 'play') {
        const t = R.tileOf(this.state, move.tileId);
        const tile = t.a + '|' + t.b;
        if (fivesPoints) {
          const params = { tile, points: fivesPoints };
          if (!st.chain.length) text = tr('Try {tile} on the table for {points} points.', params);
          else if (move.end === 'left') text = tr('Try {tile} on the left end for {points} points.', params);
          else text = tr('Try {tile} on the right end for {points} points.', params);
        } else {
          text = !st.chain.length ? tr('Try {tile} on the table.', { tile })
            : tr(move.end === 'left' ? 'Try {tile} on the left end.' : 'Try {tile} on the right end.', { tile });
        }
      } else text = tr(move.type === 'draw' ? 'Draw from the boneyard.' : 'Pass.');
      const hintText = tr('Hint: {text}', { text });
      this._announce(hintText);
      move = { ...move, hintText };
      if (this.onEvent) this.onEvent('hint', move);
      return move;
    }

    /* ---------------------------------------------------------- tutorial */
    _tutorialStep() { return this._tutorial ? this._tutorial.def.steps[this._tutorial.stepIdx] : null; }

    _tutorialAllows(cmd) {
      const step = this._tutorialStep();
      if (!step) return true;
      const w = step.expect;
      if (w.type === 'opponent' || w.type === 'opponent-pass') return false; // waiting on guide
      if (cmd.type !== w.type) return false;
      if (w.tileId !== undefined && cmd.tileId !== w.tileId) return false;
      if (w.end !== undefined && cmd.end !== w.end) return false;
      return true;
    }

    _advanceTutorial(ev) {
      if (!this._tutorial) return;
      const step = this._tutorialStep();
      if (!step) return;
      const w = step.expect;
      let match = false;
      if ((w.type === 'opponent' || w.type === 'opponent-pass') && ev.player !== this._humanIndex()) {
        match = w.type === 'opponent' ? ev.type === 'play' : ev.type === 'pass';
      } else if (ev.player === this._humanIndex() && ev.type === w.type) {
        match = (w.tileId === undefined || ev.tileId === w.tileId) &&
                (w.end === undefined || ev.end === w.end);
      }
      if (match) {
        this._tutorial.stepIdx += 1;
        P.telemetry.event('tutorial-step', { id: this._tutorial.def.id, step: this._tutorial.stepIdx });
        if (this._tutorial.stepIdx >= this._tutorial.def.steps.length) {
          const def = this._tutorial.def;
          this._tutorial = null;
          if (this.store && !this.store.progress.tutorials.includes(def.id)) {
            this.store.progress.tutorials.push(def.id);
            if (C.TUTORIALS.every(t => this.store.progress.tutorials.includes(t.id))) {
              const u = P.unlock(this.store, 'mechanic_mastery');
              if (u && this.onEvent) this._setTimeout(() => this.onEvent('achievement', u), 600);
            }
            this.store.saveNow();
          }
          if (this.onEvent) this.onEvent('tutorial-complete', def);
        } else {
          this._emitTutorialStep();
        }
      }
    }

    _emitTutorialStep() {
      if (!this._tutorial) return;
      const step = this._tutorialStep();
      if (step && this.onEvent) {
        this.onEvent('tutorial', {
          index: this._tutorial.stepIdx, total: this._tutorial.def.steps.length,
          text: step.text, highlight: step.highlight || null, expect: step.expect,
          lessonTitle: this._tutorial.def.title,
        });
        this._announce(tr('Lesson: {text}', { text: tr(step.text) }));
      }
    }

    /* ------------------------------------------------------- view / pause */
    pause() {
      this.paused = true;
      if (this._aiTimer) { this._clearTimeout(this._aiTimer); this._aiTimer = null; }
      if (this.renderer) this.renderer.pause();
    }
    resume() {
      this.paused = false;
      if (this.renderer) this.renderer.resume();
      this._maybeRunAI();
      this._emitView();
    }

    leave() {
      this._stopClock();
      if (this._aiTimer) { this._clearTimeout(this._aiTimer); this._aiTimer = null; }
      this._finished = true;
    }

    buildView() {
      const st = this.state;
      if (!st) return null;
      const me = Math.max(0, this._humanIndex());
      const myHand = st.hands[me] ? st.hands[me].slice() : [];
      const tileFaces = {};
      const set = R.tileSet(st.ruleset.maxPip);
      myHand.forEach(id => { tileFaces[id] = [set[id].a, set[id].b]; });
      st.chain.forEach(c => { tileFaces[c.id] = [set[c.id].a, set[c.id].b]; });

      const opponentSlots = [
        [{ x: 0, z: -20, rotY: Math.PI }],
        [{ x: -20, z: -4, rotY: Math.PI / 2 }, { x: 20, z: -4, rotY: -Math.PI / 2 }],
        [{ x: -20, z: -4, rotY: Math.PI / 2 }, { x: 0, z: -20, rotY: Math.PI }, { x: 20, z: -4, rotY: -Math.PI / 2 }],
      ];
      const seats = st.ruleset.partnership ? [1, 2, 3].map(offset => (me + offset) % 4)
        : st.players.map((_, i) => i).filter(i => i !== me);
      const opponents = seats.map(i => {
        const p = st.players[i];
        return { name: p.name, count: st.hands[i].length, score: p.score, isTurn: st.turn === i, kind: p.kind };
      });
      const oppPos = opponentSlots[Math.max(0, opponents.length - 1)];

      const myTurn = st.phase === 'active' && st.turn === me;
      const sel = this.selectedTile;
      const legalEnds = (myTurn && sel !== null && myHand.includes(sel))
        ? R.playableEnds(st, sel) : [];
      const actions = myTurn ? R.legalActions(st, me) : [];
      const canDraw = actions.some(a => a.type === 'draw');
      const canPass = actions.some(a => a.type === 'pass');
      const playableTiles = {};
      actions.forEach(a => { if (a.type === 'play') {
        playableTiles[a.tileId] = playableTiles[a.tileId] || [];
        playableTiles[a.tileId].push(a.end);
      } });

      return {
        chain: st.chain.map(c => ({ id: c.id, a: set[c.id].a, b: set[c.id].b, double: set[c.id].double, left: c.left, right: c.right })),
        leftEnd: st.leftEnd, rightEnd: st.rightEnd,
        ...(st.ruleset.scoring === 'all-fives' ? { endTotal: R.openEndTotal(st) } : {}),
        boneyardCount: st.boneyard.length,
        myHand, tileFaces,
        opponents, opponentPositions: oppPos,
        players: st.players.map((p, i) => ({
          name: p.name, score: p.score, isTurn: st.turn === i, isMe: i === me,
          handCount: st.hands[i].length, plays: p.plays,
        })),
        hotseat: this.hotseat, myName: st.players[me] ? st.players[me].name : '',
        myTurn, legalEnds, selectedPlayable: legalEnds.length > 0,
        selectedTile: sel,
        playableTiles, canDraw, canPass,
        phase: st.phase, round: st.round, tick: st.tick,
        targetScore: st.ruleset.targetScore,
        turnName: st.players[st.turn] ? st.players[st.turn].name : '',
        ruleset: st.ruleset,
        elapsedMs: this._elapsedMs,
        tutorial: this._tutorial ? {
          text: this._tutorialStep() ? this._tutorialStep().text : '',
          highlight: this._tutorialStep() ? this._tutorialStep().highlight : null,
          index: this._tutorial.stepIdx, total: this._tutorial.def.steps.length,
        } : null,
      };
    }

    _emitView(instant) {
      const view = this.buildView();
      if (this.renderer && view) {
        this.renderer.syncState(view, !!instant || (this.store && this.store.settings.reducedMotion));
        this.renderer.setSelected(view.selectedTile !== null ? String(view.selectedTile) : null);
      }
      if (this.onView) this.onView(view);
    }

    selectTile(tileId) {
      if (!this.state) return;
      const me = this._humanIndex();
      if (this.state.hands[me].indexOf(tileId) < 0) { this.selectedTile = null; }
      else this.selectedTile = (this.selectedTile === tileId) ? null : tileId;
      if (this.audio && this.selectedTile !== null) this.audio.select();
      this._emitView();
    }

    _announce(text, kind) {
      if (this.onAnnounce) this.onAnnounce(text, kind || 'status');
    }
  }

  return { Session, BUILD_VERSION };
});
