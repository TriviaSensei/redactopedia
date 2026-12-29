import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../config.js';
import { americanWord } from './spelling.js';

/*
 * Word matching uses the English lemmatization list from
 * https://github.com/michmech/lemmatization-lists (Open Database License).
 * Each line is "lemma<TAB>form". Two words match when they share a lemma
 * (or one is the other's lemma), e.g. "ran" ~ "run" ~ "running".
 */
const lemmaFile = path.join(ROOT, 'server', 'data', 'lemmatization-en.txt');
const formToLemmas = new Map();

for (const line of fs.readFileSync(lemmaFile, 'utf8').replace(/^﻿/, '').split(/\r?\n/)) {
  const [lemma, form] = line.split('\t');
  if (!lemma || !form) continue;
  const f = normalizeWord(form);
  const l = normalizeWord(lemma);
  if (f === l) continue;
  if (!formToLemmas.has(f)) formToLemmas.set(f, []);
  formToLemmas.get(f).push(l);
}

const listsFile = path.join(ROOT, 'server', 'config', 'wordLists.json');
const lists = JSON.parse(fs.readFileSync(listsFile, 'utf8'));
export const ALWAYS_REVEALED = new Set(lists.alwaysRevealed.map(normalizeWord));
export const COMMON_REVEALED = new Set(lists.commonRevealed.map(normalizeWord));

// A number: 1000, 1,000, 3.14 - but not 1990s or 4th (those are ordinary words).
const NUM = String.raw`\d+(?:,\d{3})*(?:\.\d+)?(?![\p{L}\p{M}\d])`;
const WORD = String.raw`[\p{L}\p{M}\p{N}]+(?:['’.][\p{L}\p{M}\p{N}]+)*`;
const TOKEN_RE = new RegExp(`(${NUM})|(${WORD})`, 'gu');
const NUM_ONLY = new RegExp(`^${NUM}$`, 'u');

export function normalizeWord(w) {
  return w
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[’‘]/g, "'")
    .replace(/'s$/, '')
    .replace(/'$/, '');
}

export function isNumber(w) {
  return NUM_ONLY.test(w);
}

/** The set of keys a word matches on; two words match if their key sets intersect. */
export function keysFor(word) {
  if (isNumber(word)) return new Set([`#${Number(word.replace(/,/g, ''))}`]);
  const base = normalizeWord(word);
  const keys = new Set([base]);
  // A decade or plural number ("1840s", "1840's") also matches the bare number.
  const plural = base.match(/^(\d+(?:,\d{3})*(?:\.\d+)?)s?$/);
  if (plural) keys.add(`#${Number(plural[1].replace(/,/g, ''))}`);
  // British and American spellings match each other ("colour" ~ "color").
  const us = /^[a-z]+$/.test(base) ? americanWord(base) : null;
  if (us) keys.add(us);
  for (const f of us ? [base, us] : [base]) for (const l of formToLemmas.get(f) || []) keys.add(l);
  return keys;
}

export function intersects(a, b) {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const k of small) if (big.has(k)) return true;
  return false;
}

// Formatting tags an article may use; any other HTML stays plain text.
export const FORMAT_TAGS = ['sup', 'sub', 'i', 'b', 'em', 'strong'];
const TAG_RE = new RegExp(`<(/?)(${FORMAT_TAGS.join('|')})>`, 'gi');

/**
 * Splits text into word tokens, the separators between them, and formatting
 * tags ({ tag: 'sup' } opens, { tag: '/sup' } closes). Tags are not words.
 */
export function tokenize(text) {
  const out = [];
  const words = (part) => {
    let last = 0;
    for (const m of part.matchAll(TOKEN_RE)) {
      if (m.index > last) out.push({ sep: part.slice(last, m.index) });
      out.push({ word: m[0] });
      last = m.index + m[0].length;
    }
    if (last < part.length) out.push({ sep: part.slice(last) });
  };
  let last = 0;
  for (const m of text.matchAll(TAG_RE)) {
    words(text.slice(last, m.index));
    out.push({ tag: `${m[1]}${m[2].toLowerCase()}` });
    last = m.index + m[0].length;
  }
  words(text.slice(last));
  return out;
}

/** Parses a player's guess: exactly one word or number, else null. */
export function parseGuess(input) {
  const s = String(input || '')
    .trim()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  if (!s || s.length > 60) return null;
  const toks = tokenize(s);
  if (toks.length !== 1 || !toks[0].word) return null;
  return toks[0].word;
}

export function letterCount(word) {
  return (word.match(/[\p{L}\p{N}]/gu) || []).length;
}

/*
 * Trial: when wordLists.json names a "showWordsFile" (one word per line), that
 * list alone decides which words start shown, instead of alwaysRevealed and
 * commonRevealed. Each word is shown everywhere, title included, along with the
 * other forms of it (be -> is, was, were; have -> has, had). Set it to "" to go back.
 */
function loadShowWords(file) {
  if (!file) return null;
  try {
    const words = fs
      .readFileSync(path.join(ROOT, file), 'utf8')
      .split(/\r?\n/)
      .map((w) => normalizeWord(w.trim()))
      .filter(Boolean);
    const keys = new Set();
    for (const w of words) for (const k of keysFor(w)) keys.add(k);
    return { words: new Set(words), keys };
  } catch (e) {
    console.warn(`Could not read ${file} (${e.message}); using the word lists in wordLists.json.`);
    return null;
  }
}
const SHOW = loadShowWords(lists.showWordsFile);
export const SHOW_WORDS_FILE = SHOW ? lists.showWordsFile : null;

/**
 * Whether a word starts shown under the show-words list, or null when that
 * list is not in use. Other forms match only for words of two letters or more,
 * so single letters such as "d" (from "I'd") or "m" are not shown.
 */
export function shownByList(token) {
  if (!SHOW) return null;
  return SHOW.words.has(token.norm) || (token.norm.length > 1 && intersects(token.keys, SHOW.keys));
}
