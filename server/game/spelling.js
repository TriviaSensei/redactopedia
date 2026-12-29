import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../config.js';

/*
 * British -> American spelling, so puzzle text reads "color", "center", "organize".
 *  - server/data/us-spellings.json lists words (colour > color, tyre > tire, ...).
 *  - Other -ise/-yse words become -ize/-yze when that form is a known English
 *    word (in the lemmatization list), e.g. "monetised" > "monetized".
 * Capitalized words are usually names ("Labour Party", "Sydney Harbour"), so they
 * are changed only at the start of a sentence and when the next word is lowercase.
 */

const DATA = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'data', 'us-spellings.json'), 'utf8'));
const WORDS = new Map(Object.entries(DATA.words));

const KNOWN = new Set();
for (const line of fs.readFileSync(path.join(ROOT, 'server', 'data', 'lemmatization-en.txt'), 'utf8').split(/\r?\n/)) {
  for (const w of line.replace(/^﻿/, '').split('\t')) if (w) KNOWN.add(w.toLowerCase());
}

const ISE = /^([a-z]{3,})(is|ys)(e|ed|es|ing|er|ers|able|ation|ations|ational|ationally)$/;
// -ise words that are also American, or whose -ize form means something else.
const KEEP_ISE = /^(advertis|surpris|compris|compromis|enterpris|franchis|merchandis|chastis|apprais|appris|pris|exercis|televis|supervis|improvis|devis|revis|advis|despis|disguis|excis|incis|circumcis|premis|promis|precis|concis|treatis|expertis|paradis)/;

/** The American spelling of a lowercase word, or null when it has none (or is already American). */
export function americanWord(word) {
  const w = word.toLowerCase();
  const listed = WORDS.get(w);
  if (listed) return listed;
  const m = w.match(ISE);
  if (m && !KEEP_ISE.test(w)) {
    const z = `${m[1]}${m[2][0]}z${m[3]}`;
    if (KNOWN.has(z)) return z;
  }
  return null;
}

const TOKEN = /[\p{L}\p{M}]+/gu;
const LOWER = /^[a-z]+$/;
const CAPITAL = /^[A-Z][a-z]+$/;

/** Text with British spellings changed to American; words in the title are left alone. */
export function americanize(text, { title = '' } = {}) {
  if (!text) return text;
  // Title words keep the title's spelling in every form ("Theatre" keeps "theatres").
  const stem = (w) => w.replace(/(?:s|ed|ing)$/, '').replace(/e$/, '');
  const titleStems = new Set((title.match(TOKEN) || []).map((t) => stem(t.toLowerCase())));
  const titleWords = { has: (w) => titleStems.has(stem(w)) };
  // Capitalized mid-sentence anywhere ("the Labour Party") means it is a name everywhere.
  const names = new Set();
  for (const m of text.matchAll(TOKEN)) if (CAPITAL.test(m[0]) && !startsSentence(text, m.index)) names.add(m[0]);
  return text.replace(TOKEN, (word, at) => {
    const lower = word.toLowerCase();
    if (titleWords.has(lower)) return word;
    if (!LOWER.test(word)) {
      if (!CAPITAL.test(word) || names.has(word) || !startsSentence(text, at) || nextIsCapital(text, at + word.length)) return word;
    }
    const us = americanWord(lower);
    if (!us || titleWords.has(us)) return word;
    return LOWER.test(word) ? us : us[0].toUpperCase() + us.slice(1);
  });
}

function startsSentence(text, at) {
  const before = text.slice(Math.max(0, at - 4), at);
  return at === 0 || /(?:^|[.!?]["'”’)]?\s+|\n\s*)$/.test(before);
}

function nextIsCapital(text, end) {
  return /^[\s-]+\p{Lu}/u.test(text.slice(end, end + 4));
}
