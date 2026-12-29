import test from 'node:test';
import assert from 'node:assert/strict';
import { americanize, americanWord } from '../server/game/spelling.js';
import { keysFor, intersects } from '../server/game/words.js';

test('americanize turns British spellings into American ones', () => {
  assert.equal(
    americanize('Haggis is a savoury pudding. Its colour is grey and its flavour is centred on offal.'),
    'Haggis is a savory pudding. Its color is gray and its flavor is centered on offal.',
  );
  assert.equal(
    americanize('She realised he had travelled 12 kilometres to analyse the catalogue of jewellery.'),
    'She realized he had traveled 12 kilometers to analyze the catalog of jewelry.',
  );
  assert.equal(americanize('Colour matters.'), 'Color matters.');
  assert.equal(americanize('They monetised the programme.'), 'They monetized the program.');
});

test('americanize leaves American-anyway words and names alone', () => {
  for (const s of [
    'He was surprised and advertised the exercise, the dialogue and the tonne of discs.',
    'The Labour Party won. Labour leaders met at Sydney Harbour and the Theatre Royal.',
    'Earl Grey tea is named after Charles Grey.',
  ]) assert.equal(americanize(s), s);
});

test('americanize keeps the title spelling in every form of a title word', () => {
  const s = 'Theatre Royal is one of the oldest theatres in London.';
  assert.equal(americanize(s, { title: 'Theatre Royal, Drury Lane' }), s);
});

test('British and American spellings match each other when guessing', () => {
  assert.equal(americanWord('colours'), 'colors');
  assert.equal(americanWord('color'), null);
  assert.ok(intersects(keysFor('colour'), keysFor('colors')));
  assert.ok(intersects(keysFor('organised'), keysFor('organize')));
  assert.ok(intersects(keysFor('Theatre'), keysFor('theater')));
  assert.ok(!intersects(keysFor('four'), keysFor('for')));
});
