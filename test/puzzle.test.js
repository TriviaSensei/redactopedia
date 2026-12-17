import test from 'node:test';
import assert from 'node:assert/strict';
import { PuzzleModel, PuzzleState } from '../server/game/puzzle.js';
import { DailyGame, shareText } from '../server/game/daily.js';
import { keysFor, intersects, parseGuess } from '../server/game/words.js';

const puzzle = {
  _id: 7,
  title: 'Frida Kahlo',
  category: 'Arts',
  text: 'Frida Kahlo (6 July 1907 – 13 July 1954) was a Mexican painter known for her many portraits. Kahlo painted 1,000 works and ran a studio while running errands.',
};

test('numbers match by value only', () => {
  assert.ok(intersects(keysFor('1,000'), keysFor('1000')));
  assert.ok(!intersects(keysFor('3'), keysFor('3.14')));
  assert.ok(intersects(keysFor('1840'), keysFor('1840s')), 'decade matches its year');
  assert.ok(intersects(keysFor('1840'), keysFor("1840's")));
  assert.ok(intersects(keysFor('1,840'), keysFor('1840s')));
  assert.ok(!intersects(keysFor('1850'), keysFor('1840s')));
  assert.ok(!intersects(keysFor('184'), keysFor('1840s')));
  assert.equal(parseGuess(' U.S. '), 'U.S');
  assert.equal(parseGuess('two words'), null);
});

test('guesses without diacritics reveal words that have them (and vice versa)', () => {
  const m = new PuzzleModel({
    _id: 50,
    title: 'Pelé',
    text: 'Pelé was a Brazilian footballer. Pelé played for Santos and later in São Paulo; Pele is often called O Rei. He liked crème brûlée and the Zürich café.',
  });
  const s = new PuzzleState(m);
  const words = (ids) => ids.map((id) => m.token(id).word);

  const g = s.guess('Pele');
  assert.equal(g.status, 'correct');
  assert.equal(g.titleHit, true);
  assert.deepEqual(words(g.ids), ['Pelé', 'Pelé', 'Pelé', 'Pele'], 'title + every spelling in the text');
  assert.ok(s.titleSolved());

  assert.deepEqual(words(s.guess('Sao').ids), ['São']);
  assert.deepEqual(words(s.guess('creme').ids), ['crème']);
  assert.deepEqual(words(s.guess('brulee').ids), ['brûlée']);
  assert.deepEqual(words(s.guess('ZURICH').ids), ['Zürich'], 'case-insensitive too');
  assert.deepEqual(words(s.guess('café').ids), ['café'], 'typing the accent still works');
  assert.equal(s.guess('cafe').status, 'repeat', 'accented and plain forms are the same guess');
});

test('lemma matching', () => {
  assert.ok(intersects(keysFor('ran'), keysFor('running')));
  assert.ok(intersects(keysFor("Kahlo's"), keysFor('kahlo')));
});

test('title words, redaction, reveal and guess', () => {
  const m = new PuzzleModel(puzzle);
  const words = m.tokens.filter((t) => t.word);
  const byWord = (w, src = 'text') => words.find((t) => t.word === w && t.src === src);
  assert.equal(byWord('was').redactable, false);
  assert.equal(byWord('the', 'text'), undefined);
  assert.equal(byWord('Kahlo').isTitle, true);
  assert.equal(byWord('painter').redactable, true);
  assert.equal(byWord('painter').isTitle, false);

  const s = new PuzzleState(m);
  const r = s.reveal(byWord('ran').id);
  assert.equal(r.ids.length, 2, 'ran + running');
  assert.equal(s.reveal(byWord('Kahlo').id).status, 'invalid');
  assert.equal(s.guess('1000').status, 'correct');
  assert.equal(s.guess('1,000').status, 'repeat');
  assert.equal(s.guess('zebra').status, 'wrong');
  assert.equal(s.guess('was').status, 'already');
  const g = s.guess('frida');
  assert.equal(g.titleHit, true);
  assert.ok(!s.titleSolved());
  s.guess('kahlo');
  assert.ok(s.titleSolved());
});

test('daily scoring and share string', () => {
  const g = DailyGame.replay(puzzle, []);
  assert.equal(g.currentScore(), 1000);
  g.apply({ type: 'guess', word: 'xyzzy' });
  assert.equal(g.currentScore(), 998);
  g.apply({ type: 'guess', word: 'Frida' });
  g.apply({ type: 'guess', word: 'Kahlo' });
  assert.ok(g.finished && g.won);
  const replayed = DailyGame.replay(puzzle, g.actions);
  assert.equal(replayed.finalScore(), 998);
  const text = shareText(7, 857);
  const row = text.split('\n')[2];
  assert.equal([...row].length, 10);
  assert.ok(row.startsWith('🟩'.repeat(8) + '🟨'));
  assert.equal(shareText(1, 0).split('\n')[2], '⬛'.repeat(10));
  assert.equal(shareText(1, 500).split('\n')[2], '🟩'.repeat(5) + '⬛'.repeat(5), 'remainder 0: no colour square');
  assert.equal(shareText(1, 1000).split('\n')[2], '🟩'.repeat(10));
  const dated = shareText(12, 640, '2026-12-10').split('\n');
  assert.deepEqual(dated.slice(0, 3), ['Redactopedia #12', 'December 10, 2026', '640 points']);
  assert.equal(dated[3], '🟩'.repeat(6) + '🟧' + '⬛'.repeat(3));
});

test('important words: auto-detected, guess-only, overridable', async () => {
  const { givesAway } = await import('../server/game/puzzle.js');
  assert.ok(givesAway('mexican', ['mexico']));
  assert.ok(givesAway('coffeehouse', ['coffee']));
  assert.ok(!givesAway('painter', ['frida', 'kahlo']));
  assert.ok(!givesAway('cafe', ['coffee']));

  const p = { _id: 8, title: 'Mexico', text: 'Mexico is a country. Mexican food and Mexican art are famous. Its capital is large.' };
  const m = new PuzzleModel(p);
  const mex = m.tokens.find((t) => t.word === 'Mexican');
  assert.equal(mex.isImportant, true);
  assert.equal(mex.isTitle, false);
  assert.deepEqual(m.importantWords, ['mexican']);
  assert.ok(!m.nonTitle.includes(mex), 'important words are not clickable');

  const s = new PuzzleState(m);
  assert.equal(s.reveal(mex.id).status, 'invalid');
  assert.equal(s.view().text.find((t) => t.i === mex.id).m, 1);
  const g = s.guess('mexican');
  assert.equal(g.status, 'correct');
  assert.equal(g.titleHit, false);
  assert.equal(g.count, 2);
  assert.equal(s.penaltyLetters, 0);

  // An explicit list replaces detection; an empty list turns it off.
  const none = new PuzzleModel({ ...p, overrides: { important: [] } });
  assert.equal(none.tokens.find((t) => t.word === 'Mexican').isImportant, false);
  const manual = new PuzzleModel({ ...p, overrides: { important: ['food'] } });
  assert.equal(manual.tokens.find((t) => t.word === 'food').isImportant, true);
  assert.equal(manual.tokens.find((t) => t.word === 'Mexican').isImportant, false);
});
