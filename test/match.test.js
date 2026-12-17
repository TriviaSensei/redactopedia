import test from 'node:test';
import assert from 'node:assert/strict';
import { Match } from '../server/h2h/match.js';

const puzzle = {
  _id: 1,
  title: 'Frida Kahlo',
  category: 'Arts',
  text: 'Frida Kahlo was a Mexican painter known for portraits. Kahlo painted colorful works.',
};

function makeMatch(mode = 'standard', rounds = 1, turnSeconds) {
  const notices = [];
  let finished = null;
  const m = new Match(
    { id: 'x', code: 'ABCD', isPublic: true, rated: false, rounds, mode, categories: ['Arts'], turnSeconds,
      host: { identity: 'a', name: 'A', connected: true } },
    {
      allCategories: ['Arts'],
      loadPuzzle: async () => ({ ...puzzle }),
      broadcast: () => {},
      notify: (i, msg) => notices.push([i, msg]),
      finished: (mm) => { finished = mm.result; },
    },
  );
  m.addPlayer({ identity: 'b', name: 'B', connected: true });
  return { m, notices, get finished() { return finished; } };
}

test('standard: guesses, strikes, bonus cap, solve', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = makeMatch();
  await h.m.start();
  t.mock.timers.tick(3000); // intro
  const r = h.m.round;
  assert.equal(r.phase, 'turn');
  const p = r.turn;
  const q = 1 - p;
  h.m.handle(q, 'guess', { word: 'painter' });
  assert.match(h.notices.at(-1)[1], /not your turn/);
  // two non-title bonuses, then the third correct guess does not reset the clock
  h.m.handle(p, 'guess', { word: 'Mexican' });
  h.m.handle(p, 'guess', { word: 'painter' });
  assert.equal(r.bonuses, 2);
  t.mock.timers.tick(5000);
  h.m.handle(p, 'guess', { word: 'portraits' });
  assert.equal(r.turn, p);
  assert.ok(r.deadline - Date.now() <= 15000, 'clock not reset after cap');
  h.m.handle(p, 'pass');
  assert.equal(r.turn, q);
  // three wrong guesses / timeouts give a strike penalty reveal
  h.m.handle(q, 'guess', { word: 'zzz' });
  assert.equal(h.m.players[q].strikes, 1);
  t.mock.timers.tick(20000); // p times out
  assert.equal(h.m.players[p].strikes, 1);
  h.m.handle(q, 'guess', { word: 'yyy' });
  t.mock.timers.tick(20000);
  h.m.handle(q, 'guess', { word: 'xxx' });
  assert.equal(h.m.players[q].strikes, 0);
  assert.equal(r.phase, 'strikeReveal');
  assert.equal(r.turn, p);
  h.m.handle(p, 'strikeReveal', { id: null });
  assert.equal(r.phase, 'turn');
  h.m.handle(p, 'guess', { word: 'Frida' });
  assert.equal(r.turn, p, 'title word earns another action');
  h.m.handle(p, 'guess', { word: 'Kahlo' });
  assert.equal(r.phase, 'over');
  assert.equal(r.winner, p);
  assert.ok(h.m.players[p].score >= 100);
  t.mock.timers.tick(9000);
  assert.deepEqual(h.finished, { winner: p });
});

test('standard: endgame gives two more turns each, then unsolved', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = makeMatch();
  await h.m.start();
  t.mock.timers.tick(3000);
  const r = h.m.round;
  // reveal every non-title word by clicking
  while (r.state.nonTitleRemaining() > 0) {
    const id = r.state.model.nonTitle.find((tk) => !r.state.revealed.has(tk.id)).id;
    h.m.handle(r.turn, 'reveal', { id });
  }
  assert.deepEqual(r.finalTurns.reduce((a, b) => a + b, 0) <= 4, true);
  for (let i = 0; i < 6 && r.phase !== 'over'; i++) t.mock.timers.tick(20000);
  assert.equal(r.phase, 'over');
  assert.equal(r.winner, null);
  t.mock.timers.tick(9000);
  await new Promise((res) => setImmediate(res));
  // 0-0 tie -> blitz tiebreak
  assert.ok(h.m.round.tiebreak);
  assert.equal(h.m.round.kind, 'blitz');
});

test('blitz: ticking reveals, buzz lockout, solve', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = makeMatch('blitz');
  await h.m.start();
  t.mock.timers.tick(3000);
  const r = h.m.round;
  const before = r.state.nonTitleRemaining();
  t.mock.timers.tick(2000);
  assert.ok(r.state.nonTitleRemaining() < before);
  h.m.handle(0, 'buzz');
  assert.equal(r.phase, 'buzzed');
  const frozen = r.state.nonTitleRemaining();
  t.mock.timers.tick(3000);
  assert.equal(r.state.nonTitleRemaining(), frozen, 'reveals pause while buzzed');
  h.m.handle(0, 'guess', { word: 'nope' });
  assert.equal(r.phase, 'running');
  h.m.handle(0, 'buzz');
  assert.match(h.notices.at(-1)[1], /wait/);
  h.m.handle(1, 'buzz');
  h.m.handle(1, 'guess', { word: 'kahlo' });
  h.m.handle(1, 'guess', { word: 'frida' });
  assert.equal(r.winner, 1);
});

test('between rounds: both players ready skips the break; last round ends at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = makeMatch('standard', 2);
  await h.m.start();
  t.mock.timers.tick(3000);
  let r = h.m.round;
  h.m.handle(r.turn, 'guess', { word: 'Frida' });
  h.m.handle(r.turn, 'guess', { word: 'Kahlo' });
  assert.equal(r.phase, 'over');
  assert.deepEqual(h.m.viewFor(0).round.ready, [false, false]);
  h.m.handle(0, 'ready');
  assert.equal(h.m.round.index, 0, 'one player ready: still waiting');
  assert.deepEqual(h.m.viewFor(1).round.ready, [true, false]);
  h.m.handle(1, 'ready');
  await new Promise((res) => setImmediate(res));
  assert.equal(h.m.round.index, 1, 'both ready: next round started without the 9 s wait');

  // The final round (not tied) finishes the game immediately, with no break.
  t.mock.timers.tick(3000);
  r = h.m.round;
  const solver = h.m.players[0].score > 0 ? 0 : 1; // whoever solved round 1 solves again
  if (r.turn !== solver) t.mock.timers.tick(20000); // the other player times out
  h.m.handle(solver, 'guess', { word: 'Frida' });
  h.m.handle(solver, 'guess', { word: 'Kahlo' });
  assert.equal(h.m.status, 'finished');
  assert.equal(h.m.result.winner, solver);
});

test('host-chosen time per move: 60 s turns, invalid choices fall back to 20 s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = makeMatch('standard', 1, 60);
  assert.equal(h.m.turnSeconds, 60);
  await h.m.start();
  t.mock.timers.tick(3000);
  const r = h.m.round;
  const p = r.turn;
  assert.equal(h.m.viewFor(0).round.deadlineIn, 60000);
  t.mock.timers.tick(59000);
  assert.equal(r.turn, p, 'still their turn after 59 s');
  assert.equal(h.m.players[p].strikes, 0);
  t.mock.timers.tick(1000);
  assert.equal(r.turn, 1 - p, 'turn passes at 60 s');
  assert.equal(h.m.players[p].strikes, 1);
  assert.equal(makeMatch('standard', 1, 45).m.turnSeconds, 20);
  assert.equal(makeMatch('standard', 1).m.turnSeconds, 20);
});
test('the game keeps a round-by-round history for the end-of-game summary', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const h = makeMatch('standard', 2);
  await h.m.start();
  t.mock.timers.tick(3000); // intro
  const p = h.m.round.turn;
  h.m.handle(p, 'guess', { word: 'Frida' });
  h.m.handle(p, 'guess', { word: 'Kahlo' }); // solves round 1
  assert.equal(h.m.history.length, 1);
  assert.deepEqual(
    { ...h.m.history[0], wikiUrl: undefined },
    { index: 0, tiebreak: false, kind: 'standard', category: 'Arts', answer: 'Frida Kahlo', wikiUrl: undefined, winner: p, value: h.m.round.value, unfinished: false },
  );
  h.m.handle(0, 'ready');
  h.m.handle(1, 'ready');
  await Promise.resolve(); // round 2 loads its puzzle
  await Promise.resolve();
  h.m.handle(1 - p, 'resign'); // round 2 ends unfinished
  assert.equal(h.m.status, 'finished');
  assert.equal(h.m.history.length, 2);
  assert.equal(h.m.history[1].unfinished, true);
  assert.equal(h.m.history[1].value, 0);
  assert.deepEqual(h.m.viewFor(0).history, h.m.history);
});
