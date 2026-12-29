import {
  ALWAYS_REVEALED,
  COMMON_REVEALED,
  intersects,
  keysFor,
  letterCount,
  normalizeWord,
  parseGuess,
  shownByList,
  tokenize,
} from './words.js';

/**
 * The immutable, analysed form of a puzzle: every word token of the title and
 * the text, whether it starts redacted, whether it is a "title word", and which
 * other tokens it matches. Built once per puzzle and cached.
 */
export class PuzzleModel {
  constructor({ title, text, overrides = {} }) {
    this.titleText = title;
    const forceRedact = (overrides.forceRedact || []).filter(Boolean).map(keysFor);
    const forceReveal = (overrides.forceReveal || []).filter(Boolean).map(keysFor);
    const anyOf = (list, keys) => list.some((k) => intersects(k, keys));

    this.tokens = [];
    const add = (src, piece) => {
      if (piece.sep !== undefined) {
        this.tokens.push({ id: this.tokens.length, src, sep: piece.sep });
        return;
      }
      if (piece.tag !== undefined) {
        this.tokens.push({ id: this.tokens.length, src, tag: piece.tag });
        return;
      }
      const word = piece.word;
      this.tokens.push({
        id: this.tokens.length,
        src,
        word,
        norm: normalizeWord(word),
        keys: keysFor(word),
        letters: letterCount(word),
      });
    };
    for (const p of tokenize(title)) add('title', p);
    this.titleEnd = this.tokens.length;
    for (const p of tokenize(text)) add('text', p);

    const defaultShown = (t, inTitle) => {
      if (anyOf(forceReveal, t.keys)) return true;
      if (anyOf(forceRedact, t.keys)) return false;
      const listed = shownByList(t); // the show-words trial list, when it is switched on
      if (listed !== null) return listed;
      if (ALWAYS_REVEALED.has(t.norm)) return true;
      if (!inTitle && COMMON_REVEALED.has(t.norm)) return true;
      return false;
    };

    const titleKeys = new Set();
    for (const t of this.tokens) {
      if (t.src !== 'title' || !t.word) continue;
      t.redactable = !defaultShown(t, true);
      t.isTitle = t.redactable;
      if (t.redactable) for (const k of t.keys) titleKeys.add(k);
    }
    for (const t of this.tokens) {
      if (t.src !== 'text' || !t.word) continue;
      t.isTitle = intersects(t.keys, titleKeys);
      t.redactable = !defaultShown(t, t.isTitle);
      if (!t.redactable) t.isTitle = false;
    }

    // "Important words": non-title words that would give a title word away, so
    // they can only be revealed by guessing. An explicit list in the overrides
    // (even an empty one) replaces the automatic detection.
    const titleNorms = this.tokens.filter((t) => t.src === 'title' && t.isTitle).map((t) => t.norm);
    const candidates = this.tokens.filter((t) => t.src === 'text' && t.redactable && !t.isTitle);
    this.autoImportant = [...new Set(candidates.filter((t) => givesAway(t.norm, titleNorms)).map((t) => t.norm))];
    const important = Array.isArray(overrides.important)
      ? overrides.important.filter(Boolean).map(keysFor)
      : this.autoImportant.map(keysFor);
    for (const t of candidates) t.isImportant = anyOf(important, t.keys);
    this.importantWords = [...new Set(candidates.filter((t) => t.isImportant).map((t) => t.norm))];

    this.redactable = this.tokens.filter((t) => t.redactable);
    this.titleTokens = this.redactable.filter((t) => t.src === 'title');
    // Words that may be revealed by clicking: neither title nor important words.
    this.nonTitle = this.redactable.filter((t) => !t.isTitle && !t.isImportant);
    this.totalLetters = this.nonTitle.reduce((n, t) => n + t.letters, 0);

    // Tokens revealed together when a word is clicked: same lemma, never a title word.
    for (const t of this.nonTitle) {
      t.matches = this.nonTitle.filter((o) => intersects(o.keys, t.keys)).map((o) => o.id);
    }
  }

  token(id) {
    return this.tokens[id];
  }
}

/**
 * Whether a word would give away one of the title words: one contains the
 * other (coffee / coffeehouse), or they share a long stem (Mexico / Mexican).
 */
export function givesAway(word, titleNorms) {
  if (!word || /^\d/.test(word)) return false;
  return titleNorms.some((tw) => {
    if (!tw || /^\d/.test(tw) || tw === word) return false;
    const [short, long] = word.length <= tw.length ? [word, tw] : [tw, word];
    if (short.length >= 4 && long.includes(short)) return true;
    let p = 0;
    while (p < short.length && short[p] === long[p]) p++;
    return p >= 5 && p >= 0.75 * short.length;
  });
}

const cache = new Map();
/** Returns a cached model; the key changes whenever the puzzle is edited. */
export function modelFor(puzzle) {
  const key = `${puzzle.pool || "daily"}|${puzzle._id}|${puzzle.updatedAt?.valueOf?.() ?? ''}|${puzzle.title}|${puzzle.text.length}`;
  let m = cache.get(key);
  if (!m) {
    m = new PuzzleModel(puzzle);
    if (cache.size > 500) cache.clear();
    cache.set(key, m);
  }
  return m;
}

/**
 * Mutable play state over a PuzzleModel. Letters revealed by the "reveal"
 * action (or automatically) count against the puzzle's value; words revealed
 * by correct guesses do not.
 */
export class PuzzleState {
  constructor(model) {
    this.model = model;
    this.revealed = new Set();
    this.penaltyLetters = 0;
    this.guessed = []; // { word, keys }
    this.allRevealed = false;
  }

  isRevealed(id) {
    return this.allRevealed || this.revealed.has(id);
  }

  /** Reveals a clicked non-title word and all its matches. */
  reveal(id) {
    const t = this.model.token(id);
    if (!t || !t.redactable) return { status: 'invalid', message: 'That word is not redacted.' };
    if (t.isTitle) return { status: 'invalid', message: 'Title words can only be revealed by guessing.' };
    if (t.isImportant) return { status: 'invalid', message: 'Important words can only be revealed by guessing.' };
    if (this.revealed.has(id)) return { status: 'invalid', message: 'That word is already revealed.' };
    const ids = t.matches.filter((m) => !this.revealed.has(m));
    for (const m of ids) {
      this.revealed.add(m);
      this.penaltyLetters += this.model.token(m).letters;
    }
    return { status: 'revealed', ids, word: t.word };
  }

  /** Reveals a random remaining non-title word (blitz). */
  revealRandom() {
    const left = this.model.nonTitle.filter((t) => !this.revealed.has(t.id));
    if (!left.length) return null;
    return this.reveal(left[Math.floor(Math.random() * left.length)].id);
  }

  /**
   * status: invalid | repeat | already | correct | wrong
   * titleHit: a title word was newly revealed
   */
  guess(input) {
    const word = parseGuess(input);
    if (!word) return { status: 'invalid', message: 'Enter a single word or number.' };
    const keys = keysFor(word);
    if (this.guessed.some((g) => intersects(g.keys, keys))) {
      return { status: 'repeat', word, message: `"${word}" has already been guessed.` };
    }
    const hits = this.model.tokens.filter((t) => t.word && intersects(t.keys, keys));
    if (!hits.length) {
      this.guessed.push({ word, keys });
      return { status: 'wrong', word };
    }
    const fresh = hits.filter((t) => t.redactable && !this.revealed.has(t.id));
    if (!fresh.length) {
      return { status: 'already', word, message: `"${word}" is already revealed.` };
    }
    this.guessed.push({ word, keys });
    for (const t of fresh) this.revealed.add(t.id);
    return {
      status: 'correct',
      word,
      ids: fresh.map((t) => t.id),
      count: fresh.filter((t) => t.src === 'text').length,
      titleHit: fresh.some((t) => t.isTitle),
    };
  }

  /** Every redacted word of the title has been revealed. */
  titleSolved() {
    return this.model.titleTokens.every((t) => this.revealed.has(t.id));
  }

  nonTitleRemaining() {
    return this.model.nonTitle.filter((t) => !this.revealed.has(t.id)).length;
  }

  /** Fraction of non-title letters not yet revealed by reveal actions. */
  ratio() {
    const total = this.model.totalLetters;
    return total ? (total - this.penaltyLetters) / total : 1;
  }

  revealAll() {
    this.allRevealed = true;
  }

  /**
   * Client-safe view: hidden words carry only their id, length and whether
   * they are title (t) or important (m) words; their text never leaves the server.
   */
  view(highlight = []) {
    const hi = new Set(highlight);
    const out = { title: [], text: [] };
    for (const t of this.model.tokens) {
      const list = out[t.src];
      if (t.sep !== undefined) {
        list.push({ s: t.sep });
      } else if (t.tag !== undefined) {
        list.push({ g: t.tag });
      } else if (!t.redactable) {
        list.push({ w: t.word });
      } else {
        const item = { i: t.id, n: t.word.length };
        if (t.isTitle) item.t = 1;
        if (t.isImportant) item.m = 1;
        if (this.isRevealed(t.id)) {
          item.w = t.word;
          if (!this.revealed.has(t.id)) item.x = 1; // shown only because the game ended
        }
        if (hi.has(t.id)) item.h = 1;
        list.push(item);
      }
    }
    return out;
  }
}
