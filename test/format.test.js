import test from 'node:test';
import assert from 'node:assert/strict';
import { PuzzleModel, PuzzleState } from '../server/game/puzzle.js';
import { tokenize } from '../server/game/words.js';

test('formatting tags are tokens of their own, not words', () => {
  assert.deepEqual(tokenize('H<sub>2</sub>O and E = mc<SUP>2</SUP>'), [
    { word: 'H' }, { tag: 'sub' }, { word: '2' }, { tag: '/sub' }, { word: 'O' },
    { sep: ' ' }, { word: 'and' }, { sep: ' ' }, { word: 'E' }, { sep: ' = ' }, { word: 'mc' },
    { tag: 'sup' }, { word: '2' }, { tag: '/sup' },
  ]);
});

test('other HTML stays plain text', () => {
  const words = tokenize('<script>x</script> <sup class="a">2</sup>').filter((t) => t.word).map((t) => t.word);
  assert.deepEqual(words, ['script', 'x', 'script', 'sup', 'class', 'a', '2'], 'a lone </sup> is still a tag, and the page ignores it');
  assert.ok(!tokenize('<script>x</script>').some((t) => t.tag));
});

test('tags reach the player view but never count as letters', () => {
  const plain = new PuzzleModel({ _id: 90, title: 'Water', text: 'Water is H2O, about 1 m3 of it.' });
  const tagged = new PuzzleModel({ _id: 91, title: 'Water', text: 'Water is H<sub>2</sub>O, about 1 m<sup>3</sup> of it.' });
  assert.equal(tagged.totalLetters, plain.totalLetters, 'H2O split into H, 2, O has the same letters');
  const view = new PuzzleState(tagged).view();
  const tags = view.text.filter((t) => t.g).map((t) => t.g);
  assert.deepEqual(tags, ['sub', '/sub', 'sup', '/sup']);
  assert.ok(view.text.every((t) => t.g === undefined || Object.keys(t).length === 1), 'tag tokens carry nothing else');
});
