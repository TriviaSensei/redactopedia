import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanExtract, italicTitles, pickText, quoteWorks, stripAcclaim, stripSubjective } from '../server/generator/wikipedia.js';

test('stripAcclaim removes "widely regarded as the greatest" claims', () => {
  const cases = [
    ['Widely regarded as one of the greatest players of all time, Messi set numerous records.', 'Messi set numerous records.'],
    ["He is widely regarded as the greatest writer in the English language and the world's pre-eminent dramatist.", ''],
    ['Considered an archetypal masterpiece of the Italian Renaissance, it has been described as "the best known, the most visited" work of art.', ''],
    ['They are regarded as the most influential band of all time and were integral to the development of 1960s counterculture.', 'They were integral to the development of 1960s counterculture.'],
    ['Pelé was a Brazilian footballer, widely regarded as one of the greatest players of all time, who played as a forward.', 'Pelé was a Brazilian footballer, who played as a forward.'],
    ['She won 23 Grand Slam singles titles and is widely considered among the greatest tennis players of all time.', 'She won 23 Grand Slam singles titles.'],
    ['Plato is considered a pivotal figure in the history of Ancient Greek philosophy.', ''],
    ['Many critics consider it the greatest film ever made.', ''],
    ['A global cultural icon, widely known by the nickname "the Greatest", he is often regarded as the greatest heavyweight boxer of all time.', ''],
    ['He is considered the father of modern physics, and won the Nobel Prize in 1921.', 'He won the Nobel Prize in 1921.'],
  ];
  for (const [input, want] of cases) assert.equal(stripAcclaim(input), want, input);
});

test('stripAcclaim leaves ordinary sentences alone', () => {
  for (const s of [
    'Kahlo is known for her many portraits and works inspired by nature.',
    'The building is regarded as a fine example of Art Deco architecture.',
    'It is called the Big Apple.',
    'Coffee is one of the most popular drinks in the world.',
  ]) assert.equal(stripAcclaim(s), s);
});

test('pickText favours the second paragraph over acclaim in the first', () => {
  const p1 = [
    'Alex Example was an American inventor and engineer.',
    'Widely regarded as one of the greatest inventors of all time, Example is considered the father of modern widgets.',
    'Example was born in Ohio and grew up on a farm near the river.',
    'Example attended school in Dayton and later studied engineering at a university in the east.',
    'Example worked for several small companies before starting a workshop of his own in 1890.',
  ].join(' ');
  const p2 = [
    'Example patented more than 300 devices during his career.',
    'His workshop employed dozens of machinists by the turn of the century.',
    'He is best known for inventing the folding widget and the self-winding spool.',
  ].join(' ');
  const out = pickText(`${p1}\n\n${p2}`, 500);
  assert.ok(!/regarded|father of/i.test(out), 'acclaim removed');
  assert.ok(out.includes('best known for inventing the folding widget'), 'known-for sentence from paragraph 2 kept');
  assert.ok(out.startsWith('Alex Example was an American inventor'), 'starts with the opening sentence');
  assert.ok(out.length <= 500 * 1.25);
});

test('stripSubjective removes opinions but keeps facts', () => {
  const cases = [
    ['An influential figure in popular culture, Swift is known for her autobiographical songwriting.', 'Swift is known for her autobiographical songwriting.'],
    ['Pelé, one of the greatest players ever, was born in Três Corações.', 'Pelé was born in Três Corações.'],
    ['She was a singer, legendary guitarist, and producer.', 'She was a singer and producer.'],
    ['Credited with shaping popular music, Beyoncé is often deemed one of the greatest entertainers of all time.', ''],
    ['In 1999, he was named in a list of the most important people of the century.', ''],
    ['Spielberg directed Schindler\'s List (1993)—which has often been listed as one of the greatest films ever made—and Saving Private Ryan (1998).', "Spielberg directed Schindler's List (1993) and Saving Private Ryan (1998)."],
  ];
  for (const [input, want] of cases) assert.equal(stripSubjective(input), want, input);
  for (const s of [
    'Thriller is the best-selling album of all time.',
    'Her debut album became one of the best-selling albums of the 21st century.',
    'Their Greatest Hits album sold 40 million copies.',
    'Tokyo is the most populous city in Japan.',
    'She is best known for her novel Beloved.',
  ]) assert.equal(stripSubjective(s), s);
});

test('cleanExtract drops pronunciation respellings', () => {
  assert.equal(cleanExtract('Jane Austen (OST-in, AW-stin; 16 December 1775 – 18 July 1817) was an English writer.'), 'Jane Austen (16 December 1775 – 18 July 1817) was an English writer.');
  assert.equal(cleanExtract('Frida Kahlo (US: FREE-də KAH-loh; 6 July 1907 – 13 July 1954) was a painter.'), 'Frida Kahlo (6 July 1907 – 13 July 1954) was a painter.');
  assert.equal(cleanExtract('NASA (founded 1958) is an agency.'), 'NASA (founded 1958) is an agency.');
});

test('pickText lands near the target and prefers key works and fame', () => {
  const filler = (n) => `Example spent the year ${1900 + n} touring small venues and meeting local musicians in many towns.`;
  const intro = [
    'Sam Example is an American singer and songwriter.',
    ...Array.from({ length: 14 }, (_, n) => filler(n)),
    'Example released the album Blue Morning (1999), which won the Grammy Award for Album of the Year.',
  ].join(' ');
  const out = pickText(intro, 1000);
  assert.ok(out.length >= 950 && out.length <= 1050, `length ${out.length}`);
  assert.ok(out.startsWith('Sam Example is an American singer'));
  assert.ok(out.includes('Blue Morning (1999)'), 'the famous work is kept even though it comes last');
});

test('pickText reads the rest of the article only for self-contained sentences about the subject', () => {
  const intro = 'The Widget Cake is a layered dessert from Ohio. It is made with plums and cream.';
  const body = [
    'History',
    'The Widget Cake was first baked in Dayton in 1890 for a county fair, where it won first prize.',
    'She later opened a bakery of her own in the town, which is still open today on the main street.',
    'This version spread quickly to neighbouring states and became a staple of church suppers there.',
  ].map((l, i) => (i === 0 ? `== ${l} ==` : l)).join('\n');
  const out = pickText(intro, 1000, { body, title: 'Widget Cake' });
  assert.ok(out.includes('first baked in Dayton'));
  assert.ok(!out.includes('She later opened'), 'a pronoun that is not the subject');
  assert.ok(!out.includes('This version'), 'leans on the sentence before');
});

test('italic titles followed by a year are put in quotes', () => {
  const html = '<p>He directed <i>Jaws</i> (1975), <i>Jurassic Park</i> (1993) and <i>Jurassic Park III</i> (2001 film) '
    + 'and wrote <i>Tom &amp; Jerry</i>&#160;(1940). The <i>Los Angeles Times</i> praised him.</p>';
  const titles = italicTitles(html);
  assert.deepEqual(titles.sort(), ['Jaws', 'Jurassic Park', 'Jurassic Park III', 'Tom & Jerry']);
  assert.equal(
    quoteWorks('He directed Jaws (1975), Jurassic Park (1993) and Jurassic Park III (2001). Jaws made Tom & Jerry (1940) look tame.', titles),
    'He directed "Jaws" (1975), "Jurassic Park" (1993) and "Jurassic Park III" (2001). Jaws made "Tom & Jerry" (1940) look tame.',
  );
  assert.equal(quoteWorks('He directed "Jaws" (1975).', titles), 'He directed "Jaws" (1975).', 'already quoted');
  assert.equal(quoteWorks('the Los Angeles Times (1881) began', italicTitles(html)), 'the Los Angeles Times (1881) began', 'no year after it in the article');
});

test('an ellipsis inside a title does not end the sentence', () => {
  const intro = 'Her third album, I Am... Sasha Fierce (2008), sold well and produced six singles that charted in many countries around the world. ' + 'It was followed by tours. '.repeat(3);
  assert.match(pickText(intro, 400), /Her third album, I Am\.\.\. Sasha Fierce \(2008\)/);
});
