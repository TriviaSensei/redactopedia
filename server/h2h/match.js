import { PuzzleState, modelFor } from '../game/puzzle.js';
import { wikiUrl } from '../game/daily.js';

export const TURN_MS = 20_000; // default time per move in standard rounds
export const TURN_SECONDS_CHOICES = [20, 30, 60];
export const BUZZ_MS = 15_000;
export const FINAL_WINDOW_MS = 15_000;
export const BLITZ_TICK_MS = 1_000;
export const INTRO_MS = 3_000;
export const ROUND_OVER_MS = 9_000;
export const MAX_NON_TITLE_BONUSES = 2;
export const STRIKES_PER_PENALTY = 3;
export const FINAL_TURNS = 2;

/**
 * One head-to-head game between two players. Pure game logic plus timers; it
 * talks to the outside world only through the hooks passed in:
 *   hooks.broadcast(match)            - push fresh state to both players
 *   hooks.notify(playerIdx, message)  - a private warning or error
 *   hooks.loadPuzzle(category, usedIds, players) -> puzzle (async)
 *   hooks.finished(match)             - game over; persist results
 */
export class Match {
  constructor({ id, code, isPublic, rated, rounds, mode, categories, host, turnSeconds }, hooks) {
    Object.assign(this, { id, code, isPublic, rated, rounds, mode, categories });
    // Time per move in standard rounds, chosen by the host.
    this.turnSeconds = TURN_SECONDS_CHOICES.includes(Number(turnSeconds)) ? Number(turnSeconds) : TURN_MS / 1000;
    this.turnMs = this.turnSeconds * 1000;
    this.hooks = hooks;
    this.players = [host];
    this.status = 'waiting'; // waiting | starting | playing | finished
    this.createdAt = Date.now();
    this.plan = []; // categories per round
    this.usedPuzzleIds = [];
    this.round = null;
    this.roundIndex = -1;
    this.lastLoser = null;
    this.lastStarter = null;
    this.tiebreakPlayed = false;
    this.timer = null;
    this.ticker = null;
    this.result = null;
    this.history = []; // one entry per finished round, for the end-of-game summary
  }

  // ---------- setup ----------

  addPlayer(p) {
    this.players.push(p);
  }

  async start() {
    this.status = 'starting';
    for (const p of this.players) {
      p.score = 0;
      p.strikes = 0;
    }
    this.plan = this.planCategories();
    this.status = 'playing';
    await this.startRound(0);
  }

  planCategories() {
    const pool = shuffle([...this.categories]);
    const plan = [];
    for (let i = 0; i < this.rounds; i++) plan.push(pool[i % pool.length]);
    return plan;
  }

  async startRound(index, { tiebreak = false } = {}) {
    this.clearTimers();
    const used = this.plan.slice(0, this.roundIndex + 1);
    let category = this.plan[index];
    if (tiebreak) {
      const unused = this.categories.filter((c) => !used.includes(c));
      const fallback = this.hooks.allCategories.filter((c) => !used.includes(c));
      category = pick(unused.length ? unused : fallback.length ? fallback : this.categories);
    }
    const puzzle = await this.hooks.loadPuzzle(category, this.usedPuzzleIds, this.players);
    if (this.status !== 'playing') return;
    if (!puzzle) {
      this.finish({ aborted: 'No puzzle was available for this round.' });
      return;
    }
    this.usedPuzzleIds.push(puzzle._id);
    this.roundIndex = index;
    for (const p of this.players) p.strikes = 0;

    const kind = tiebreak || this.mode === 'blitz' ? 'blitz' : 'standard';
    let starter = null;
    if (kind === 'standard') {
      if (this.lastStarter === null) starter = Math.random() < 0.5 ? 0 : 1; // coin flip
      else if (this.lastLoser !== null) starter = this.lastLoser;
      else starter = 1 - this.lastStarter;
      this.lastStarter = starter;
    }
    this.round = {
      index,
      tiebreak,
      kind,
      category: puzzle.category,
      puzzle,
      state: new PuzzleState(modelFor(puzzle)),
      phase: 'intro',
      starter,
      coinFlip: index === 0 && kind === 'standard',
      turn: starter,
      deadline: null,
      log: [],
      lastIds: [],
      // standard
      correctThisTurn: 0,
      bonuses: 0,
      pendingStrikeReveal: null,
      finalTurns: null,
      // blitz
      buzzer: null,
      lockedOut: null,
      finalUsed: [false, false],
      finalRemaining: null,
      winner: null,
      value: null,
    };
    this.setTimer(INTRO_MS, () => this.beginRound());
    this.push();
  }

  beginRound() {
    const r = this.round;
    if (r.kind === 'standard') {
      this.startTurn(r.starter);
    } else {
      r.phase = 'running';
      this.deadlineClear();
      if (r.state.nonTitleRemaining() === 0) this.startFinalWindow();
      else this.ticker = setInterval(() => this.blitzTick(), BLITZ_TICK_MS);
      this.push();
    }
  }

  // ---------- shared helpers ----------

  value() {
    return Math.round(100 + 900 * this.round.state.ratio());
  }

  log(who, kind, word, extra) {
    this.round.log.push({ who, kind, word, ...(extra || {}), at: Date.now() });
    if (this.round.log.length > 80) this.round.log.shift();
  }

  setTimer(ms, fn) {
    clearTimeout(this.timer);
    this.round && (this.round.deadline = Date.now() + ms);
    this.timer = setTimeout(() => {
      try {
        fn();
      } catch (e) {
        console.error('match timer error', e);
      }
    }, ms);
  }

  deadlineClear() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.round) this.round.deadline = null;
  }

  clearTimers() {
    clearTimeout(this.timer);
    clearInterval(this.ticker);
    this.timer = null;
    this.ticker = null;
  }

  push() {
    this.hooks.broadcast(this);
  }

  // ---------- player actions ----------

  handle(p, type, payload = {}) {
    const r = this.round;
    if (type === 'resign') return this.resign(p);
    if (this.status !== 'playing' || !r) return this.hooks.notify(p, 'The game is not in progress.');
    if (type === 'ready') return this.ready(p);
    if (r.kind === 'standard') {
      if (type === 'reveal') return this.stdReveal(p, payload.id);
      if (type === 'guess') return this.stdGuess(p, payload.word);
      if (type === 'pass') return this.stdPass(p);
      if (type === 'strikeReveal') return this.stdStrikeReveal(p, payload.id);
    } else {
      if (type === 'buzz') return this.blitzBuzz(p);
      if (type === 'guess') return this.blitzGuess(p, payload.word);
    }
    this.hooks.notify(p, 'That action is not available right now.');
  }

  // ---------- standard rounds ----------

  isTurn(p, phase = 'turn') {
    const r = this.round;
    if (r.phase !== phase || r.turn !== p) {
      this.hooks.notify(p, "It's not your turn.");
      return false;
    }
    return true;
  }

  startTurn(p) {
    const r = this.round;
    if (r.finalTurns) {
      if (r.finalTurns[p] <= 0) {
        if (r.finalTurns[1 - p] <= 0) return this.endRound(null);
        p = 1 - p;
      }
      r.finalTurns[p] -= 1;
    }
    r.phase = 'turn';
    r.turn = p;
    r.correctThisTurn = 0;
    r.bonuses = 0;
    this.setTimer(this.turnMs, () => this.stdTimeout());
    this.push();
  }

  stdTimeout() {
    const r = this.round;
    this.log(r.turn, 'timeout');
    this.addStrike(r.turn);
    this.passTurn();
  }

  addStrike(p) {
    const r = this.round;
    const pl = this.players[p];
    pl.strikes += 1;
    if (pl.strikes >= STRIKES_PER_PENALTY) {
      pl.strikes = 0;
      if (r.state.nonTitleRemaining() > 0) r.pendingStrikeReveal = 1 - p;
      this.log(p, 'thirdStrike');
    }
  }

  passTurn() {
    const r = this.round;
    const next = 1 - r.turn;
    if (r.pendingStrikeReveal === next && r.state.nonTitleRemaining() > 0 && !r.finalTurns) {
      r.phase = 'strikeReveal';
      r.turn = next;
      this.setTimer(this.turnMs, () => {
        r.pendingStrikeReveal = null;
        this.startTurn(next);
      });
      this.push();
      return;
    }
    r.pendingStrikeReveal = null;
    this.startTurn(next);
  }

  checkEndgame() {
    const r = this.round;
    if (!r.finalTurns && r.state.nonTitleRemaining() === 0) {
      r.finalTurns = [FINAL_TURNS, FINAL_TURNS];
      this.log(null, 'endgame');
    }
  }

  stdReveal(p, id) {
    if (!this.isTurn(p)) return;
    const r = this.round;
    const res = r.state.reveal(Number(id));
    if (res.status !== 'revealed') return this.hooks.notify(p, res.message);
    r.lastIds = res.ids;
    this.log(p, 'reveal', res.word, { count: res.ids.length });
    this.checkEndgame();
    this.passTurn();
  }

  stdStrikeReveal(p, id) {
    if (!this.isTurn(p, 'strikeReveal')) return;
    const r = this.round;
    if (id !== null && id !== undefined) {
      const res = r.state.reveal(Number(id));
      if (res.status !== 'revealed') return this.hooks.notify(p, res.message);
      r.lastIds = res.ids;
      this.log(p, 'strikeReveal', res.word, { count: res.ids.length });
      this.checkEndgame();
    }
    r.pendingStrikeReveal = null;
    this.startTurn(p);
  }

  stdPass(p) {
    if (!this.isTurn(p)) return;
    if (this.round.correctThisTurn < 1) {
      return this.hooks.notify(p, 'You can pass only after a correct guess this turn.');
    }
    this.log(p, 'pass');
    this.passTurn();
  }

  stdGuess(p, word) {
    if (!this.isTurn(p)) return;
    const r = this.round;
    const res = r.state.guess(word);
    if (res.status === 'invalid' || res.status === 'repeat' || res.status === 'already') {
      return this.hooks.notify(p, res.message);
    }
    if (res.status === 'wrong') {
      r.lastIds = [];
      this.log(p, 'wrong', res.word);
      this.addStrike(p);
      return this.passTurn();
    }
    r.lastIds = res.ids;
    r.correctThisTurn += 1;
    this.log(p, res.titleHit ? 'titleCorrect' : 'correct', res.word, { count: res.ids.length });
    if (r.state.titleSolved()) return this.endRound(p);
    this.checkEndgame();
    if (res.titleHit) {
      this.setTimer(this.turnMs, () => this.stdTimeout());
    } else if (r.bonuses < MAX_NON_TITLE_BONUSES) {
      r.bonuses += 1;
      this.setTimer(this.turnMs, () => this.stdTimeout());
    }
    // Past the bonus limit the clock keeps running: guess a title word, reveal, or pass.
    this.push();
  }

  // ---------- blitz rounds ----------

  blitzTick() {
    const r = this.round;
    if (r.phase !== 'running') return;
    const res = r.state.revealRandom();
    r.lastIds = res ? res.ids : [];
    if (r.state.nonTitleRemaining() === 0) this.startFinalWindow();
    else this.push();
  }

  startFinalWindow() {
    const r = this.round;
    clearInterval(this.ticker);
    this.ticker = null;
    r.phase = 'final';
    r.lockedOut = null;
    r.finalUsed = [false, false];
    this.log(null, 'finalWindow');
    this.setTimer(FINAL_WINDOW_MS, () => this.endRound(null));
    this.push();
  }

  blitzBuzz(p) {
    const r = this.round;
    if (r.phase === 'running') {
      if (r.lockedOut === p) return this.hooks.notify(p, 'You must wait for your opponent to buzz in.');
    } else if (r.phase === 'final') {
      if (r.finalUsed[p]) return this.hooks.notify(p, 'You have used your final buzz.');
      r.finalUsed[p] = true;
      r.finalRemaining = Math.max(0, r.deadline - Date.now());
    } else {
      return this.hooks.notify(p, 'You cannot buzz in right now.');
    }
    r.phase = r.phase === 'final' ? 'finalBuzzed' : 'buzzed';
    r.buzzer = p;
    r.lastIds = [];
    this.log(p, 'buzz');
    this.setTimer(BUZZ_MS, () => this.blitzFail(p, 'timeout'));
    this.push();
  }

  blitzGuess(p, word) {
    const r = this.round;
    if ((r.phase !== 'buzzed' && r.phase !== 'finalBuzzed') || r.buzzer !== p) {
      return this.hooks.notify(p, 'Buzz in before guessing.');
    }
    const res = r.state.guess(word);
    if (res.status === 'invalid' || res.status === 'repeat' || res.status === 'already') {
      return this.hooks.notify(p, res.message);
    }
    if (res.status === 'correct' && res.titleHit) {
      r.lastIds = res.ids;
      this.log(p, 'titleCorrect', res.word, { count: res.ids.length });
      if (r.state.titleSolved()) return this.endRound(p);
      return this.push();
    }
    // A word that is not in the title ends the buzz.
    r.lastIds = res.ids || [];
    this.log(p, res.status === 'correct' ? 'notTitle' : 'wrong', res.word);
    this.blitzFail(p, 'wrong');
  }

  blitzFail(p, why) {
    const r = this.round;
    if (why === 'timeout') this.log(p, 'buzzTimeout');
    r.buzzer = null;
    if (r.phase === 'finalBuzzed') {
      if (r.finalUsed[0] && r.finalUsed[1]) return this.endRound(null);
      r.phase = 'final';
      this.setTimer(r.finalRemaining, () => this.endRound(null));
      return this.push();
    }
    r.lockedOut = p;
    r.phase = 'running';
    this.deadlineClear();
    if (r.state.nonTitleRemaining() === 0) return this.startFinalWindow();
    this.push();
  }

  // ---------- round / game end ----------

  endRound(winner) {
    const r = this.round;
    this.clearTimers();
    r.phase = 'over';
    r.buzzer = null;
    if (winner !== null) {
      r.value = this.value();
      r.winner = winner;
      this.players[winner].score += r.value;
      this.lastLoser = 1 - winner;
      this.log(winner, 'solved', r.puzzle.title, { value: r.value });
    } else {
      this.log(null, 'unsolved', r.puzzle.title);
    }
    r.state.revealAll();
    r.lastIds = [];
    this.record(r);
    // No break after the final round (or a tiebreaker): the game ends at once.
    // Only a tie after the last scheduled round leads on to another round.
    const [a, b] = this.players.map((pl) => pl.score);
    const moreToPlay = !r.tiebreak && (r.index + 1 < this.rounds || (a === b && !this.tiebreakPlayed));
    if (!moreToPlay) return this.afterRound();
    r.ready = [false, false];
    this.setTimer(ROUND_OVER_MS, () => this.afterRound());
    this.push();
  }

  /**
   * Between rounds, a player can skip the rest of the break. The next round
   * starts as soon as both players are ready (a disconnected player counts as
   * ready), or when the break runs out.
   */
  ready(p) {
    const r = this.round;
    if (r.phase !== 'over' || !r.ready) return this.hooks.notify(p, 'The round is still in progress.');
    r.ready[p] = true;
    if (r.ready.every((ok, i) => ok || !this.players[i].connected)) {
      this.clearTimers();
      return this.afterRound();
    }
    this.push();
  }

  afterRound() {
    const r = this.round;
    if (r.tiebreak) {
      return this.finish(r.winner === null ? { draw: true } : { winner: r.winner });
    }
    if (r.index + 1 < this.rounds) return void this.startRound(r.index + 1);
    const [a, b] = this.players.map((p) => p.score);
    if (a === b && !this.tiebreakPlayed) {
      this.tiebreakPlayed = true;
      return void this.startRound(r.index + 1, { tiebreak: true });
    }
    if (a === b) return this.finish({ draw: true });
    this.finish({ winner: a > b ? 0 : 1 });
  }

  resign(p) {
    if (this.status !== 'playing' && this.status !== 'starting') return;
    this.finish({ winner: 1 - p, forfeit: p });
  }

  finish(result) {
    if (this.status === 'finished') return;
    this.clearTimers();
    this.status = 'finished';
    this.result = result;
    if (this.round && this.round.phase !== 'over') {
      this.round.phase = 'over';
      this.round.state.revealAll();
      if (this.round.puzzle) this.record(this.round, { unfinished: true }); // ended by resignation or disconnection
    }
    Promise.resolve(this.hooks.finished(this))
      .catch((e) => console.error('saving match failed', e))
      .finally(() => this.push());
  }

  /** Adds a finished round to the game's history. */
  record(r, { unfinished = false } = {}) {
    this.history.push({
      index: r.index,
      tiebreak: r.tiebreak,
      kind: r.kind,
      category: r.category,
      answer: r.puzzle.title,
      wikiUrl: wikiUrl(r.puzzle.wikiTitle || r.puzzle.title),
      winner: unfinished ? null : r.winner,
      value: !unfinished && r.winner !== null ? r.value : 0,
      unfinished,
    });
  }

  // ---------- client view ----------

  viewFor(p) {
    const r = this.round;
    const v = {
      id: this.id,
      code: this.isPublic ? null : this.code,
      status: this.status,
      mode: this.mode,
      turnSeconds: this.turnSeconds,
      rated: this.rated,
      rounds: this.rounds,
      categories: this.categories,
      you: p,
      players: this.players.map((pl) => ({
        name: pl.name,
        avatar: pl.avatar,
        rating: pl.rating,
        guest: !pl.userId,
        score: pl.score ?? 0,
        strikes: pl.strikes ?? 0,
        connected: pl.connected,
      })),
      result: this.result,
      history: this.history,
      serverNow: Date.now(),
    };
    if (r) {
      const view = r.state.view(r.lastIds);
      v.round = {
        index: r.index,
        tiebreak: r.tiebreak,
        kind: r.kind,
        category: r.category,
        phase: r.phase,
        turn: r.turn,
        starter: r.starter,
        coinFlip: r.coinFlip,
        deadlineIn: r.deadline ? Math.max(0, r.deadline - Date.now()) : null,
        correctThisTurn: r.correctThisTurn,
        bonusesLeft: MAX_NON_TITLE_BONUSES - r.bonuses,
        canPass: r.kind === 'standard' && r.phase === 'turn' && r.correctThisTurn > 0,
        finalTurns: r.finalTurns,
        nonTitleLeft: r.state.nonTitleRemaining(),
        buzzer: r.buzzer,
        lockedOut: r.lockedOut,
        finalUsed: r.finalUsed,
        value: r.phase === 'over' && r.winner !== null ? r.value : this.value(),
        winner: r.winner,
        ready: r.ready || null,
        title: view.title,
        text: view.text,
        log: r.log.slice(-40),
      };
      if (r.phase === 'over') {
        v.round.answer = r.puzzle.title;
        v.round.wikiUrl = wikiUrl(r.puzzle.wikiTitle || r.puzzle.title);
      }
    }
    return v;
  }
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function pick(a) {
  return a[Math.floor(Math.random() * a.length)];
}
