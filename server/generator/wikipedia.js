import fs from 'node:fs';
import path from 'node:path';
import { ROOT, config } from '../config.js';
import { db } from '../db.js';
import { CATEGORIES } from '../game/categories.js';
import { americanize } from '../game/spelling.js';

/*
 * Builds puzzle candidates for the admin approval queue.
 *
 * Where titles come from:
 *  - Wikipedia's "Vital articles" (Level 4) lists: ~10,000 well-known, concrete
 *    subjects already grouped by topic. Section headings map onto our nine
 *    categories (server/config/generator.json); risky sections are skipped.
 *  - A hand-picked seed list (server/config/seedCandidates.json) that keeps
 *    women, people of color, LGBTQ+ people and world cultures well represented.
 * Filters: list/filmography-style titles, disambiguation pages, blocked titles,
 * sensitive terms in the text, and too few page views (too obscure).
 */

const settings = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'config', 'generator.json'), 'utf8'));
const seeds = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'config', 'seedCandidates.json'), 'utf8'));
const badTitle = settings.badTitlePatterns.map((p) => new RegExp(p, 'i'));
const blocked = new Set(settings.blockedTitles.map((t) => t.toLowerCase()));
const sensitive = settings.sensitiveTerms.map((t) => t.toLowerCase());

const API = 'https://en.wikipedia.org/w/api.php';
const HEADERS = { 'User-Agent': `Redactopedia/1.0 (puzzle candidate generator; ${config.publicUrl})` };

async function wikiQuery(params) {
  const url = `${API}?${new URLSearchParams({ format: 'json', formatversion: '2', ...params })}`;
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`Wikipedia API ${res.status}`);
  return res.json();
}

// ---------- Vital articles pool ----------

let vitalPool = null; // [{ title, category, people }]
let vitalLoadedAt = 0;

function cleanHeading(h) {
  return h
    .replace(/\{\{[^}]*\}\}/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/=+/g, '')
    .trim();
}

function categoryFor(rules, sectionPath) {
  for (const [pattern, category] of rules) {
    if (new RegExp(pattern, 'i').test(sectionPath)) return category;
  }
  return null;
}

async function loadVitalPool() {
  if (vitalPool && Date.now() - vitalLoadedAt < 24 * 3600 * 1000) return vitalPool;
  const pool = [];
  for (const src of settings.vitalSources) {
    let text;
    try {
      const j = await wikiQuery({ action: 'parse', page: `Wikipedia:Vital articles/Level 4/${src.page}`, prop: 'wikitext' });
      text = j.parse?.wikitext || '';
    } catch {
      continue;
    }
    const stack = [];
    for (const line of text.split('\n')) {
      const h = line.match(/^(=+)(.*?)\1\s*$/);
      if (h) {
        const level = h[1].length;
        stack.length = Math.max(0, level - 1);
        stack[level - 1] = cleanHeading(h[2]);
        continue;
      }
      if (!/^[#*]/.test(line)) continue;
      const link = line.match(/\[\[([^\]|#]+)(?:\|[^\]]*)?\]\]/);
      if (!link || /^(File|Image|Category|Wikipedia):/i.test(link[1])) continue;
      const sectionPath = stack.filter(Boolean).join(' > ');
      const category = categoryFor(src.rules, sectionPath);
      if (category) pool.push({ title: link[1].trim(), category, people: src.page === 'People' });
    }
  }
  if (pool.length) {
    vitalPool = pool;
    vitalLoadedAt = Date.now();
  }
  return vitalPool || [];
}

// ---------- Text cleanup ----------

const NON_LATIN = /[^\u0000-ɏḀ-ỿ -⁯₠-⃏–—’‘“”′″°±×÷]/u;

const SPELLING_LABEL = /(?:(?:English|US|UK|American|British|Australian|Canadian|Irish|Scottish|Welsh|American English|British English|Received Pronunciation|RP|GA|local(?:ly)?|commonly|traditionally|also|or|[A-Z][a-z]+)\s*:\s*)+/g;
const RESPELLED_WORD = /^(?=[A-Za-z-]*-)(?=[A-Za-z-]*[A-Z]{2})[A-Za-z]+(?:-[A-Za-z]+)+$|^[A-Z]{2,}$/;

/** A pronunciation respelling ("OST-in, AW-stin", "UK: frih-DAH or FREE-dah"). */
function isRespelling(part) {
  const words = part.replace(SPELLING_LABEL, '').split(/\s*(?:,|\bor\b)\s*|\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => RESPELLED_WORD.test(w)) && words.some((w) => w.includes('-'));
}

/** Drops pronunciation guides and non-English names from the opening parenthetical(s). */
function cleanParentheticals(text) {
  return text.replace(/\s*\(([^()]*)\)/g, (whole, inner, offset) => {
    if (offset > 400) return whole;
    const parts = inner
      .split(';')
      .map((p) => p.trim())
      .filter(
        (p) =>
          p &&
          !NON_LATIN.test(p) &&
          !/pronunciation|pronounced|listen|IPA|lit\.|romani[sz]ed|\[|\/|^also\b|^born\b\s*$|^or\b|^from\b/i.test(p) &&
          // Pronunciation respellings such as "OST-in, AW-stin" or "US: KAH-loh" spell the name out.
          !isRespelling(p),
      );
    return parts.length ? ` (${parts.join('; ')})` : '';
  });
}

export function cleanExtract(extract) {
  return cleanParentheticals(extract)
    .replace(/\s*\/[^/\s][^/\n]{0,60}\/(?=[\s,;)])/gu, (m) => (NON_LATIN.test(m) || /ˈ|ː|ə/.test(m) ? '' : m))
    .replace(/\r/g, '')
    .split(/\n+/)
    .map((p) => p.replace(/\s+/g, ' ').replace(/\s+([,.;:])/g, '$1').trim())
    .filter((p) => p.length > 0 && !/^=+.*=+$/.test(p))
    .join('\n\n');
}

// ---------- Acclaim ("widely regarded as the greatest ...") ----------

const AUX = String.raw`(?:is|was|are|were|has been|have been|had been|is often|was often)`;
const ADV = String.raw`(?:(?:widely|generally|often|frequently|commonly|universally|broadly|popularly|now|also|still|sometimes|increasingly|by many|by some|by critics|by historians|by scholars)\s+)*`;
const VERB = String.raw`(?:considered|regarded|cited|described|recognized|recognised|acknowledged|hailed|ranked|deemed|acclaimed|celebrated|viewed|seen|praised|labelled|labeled|lauded|touted|credited)`;
// A superlative or "big claim" somewhere in the clause.
const SUPER = /\b(greatest|best|finest|most|foremost|leading|top|premier|pre-?eminent|one of|among the|all[- ]time|of all time|ever|influential|important|iconic|definitive|seminal|pivotal|central|key|major|masterpiece|archetypal|quintessential|father of|mother of|founder of|pioneer)\b/i;
const ACCLAIM_AT = new RegExp(String.raw`\b${AUX}?\s*${ADV}${VERB}\b`, 'i');
// "He is widely regarded as the greatest X" / "It has been described as ..." / "Many critics consider him ..."
// The subject part may not contain "and" ("She won 23 titles and is regarded ..." is a tail clause).
const ACCLAIM_SENTENCE = new RegExp(String.raw`^((?:(?!\band\b)[^,;]){0,90}?)\s+${AUX}\s+${ADV}${VERB}\b`, 'i');
// "A global cultural icon, ..., he is often regarded as the greatest ...": the main clause is the claim.
const PRONOUN_CLAIM = new RegExp(String.raw`,\s*(?:he|she|it|they)\s+${AUX}\s+${ADV}${VERB}\b`, 'i');
const OPINION_SENTENCE = /^(?:many|most|some|critics|historians|scholars|experts|commentators|fans)\b[^.]{0,60}\b(?:consider|regard|rank|call|describe|hail|view)\b/i;
// "Widely regarded as one of the greatest players, Messi set ..." (a leading phrase)
const ACCLAIM_LEAD = new RegExp(String.raw`^${ADV}${VERB}\b[^,]{0,160},\s*`, 'i');
// ", widely considered one of the greatest ...," / ", and is regarded as ..." (a mid-sentence clause)
const ACCLAIM_CLAUSE = new RegExp(String.raw`,\s*(?:(?:and|who|which|but)\s+)?${AUX}?\s*${ADV}${VERB}\b[^,;.]*?(?=[,;]|[.!?]["”]?$)`, 'gi');
const ACCLAIM_TAIL = new RegExp(String.raw`(?:,\s*|\s+)and\s+${AUX}?\s*${ADV}${VERB}\b.*?(?=[.!?]["”]?$)`, 'i');

const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Removes claims that the subject is "widely regarded as" / "considered" the
 * greatest, most influential, etc. Returns the sentence without them, or '' if
 * the whole sentence was such a claim.
 */
export function stripAcclaim(sentence) {
  let s = sentence.trim();
  if (!ACCLAIM_AT.test(s) && !OPINION_SENTENCE.test(s)) return s;
  const end = (s.match(/[.!?]["”]?$/) || ['.'])[0];

  // Whole sentence is the claim: drop it, but keep a following "and <verb> ..." clause.
  const whole = s.match(ACCLAIM_SENTENCE);
  if (whole && SUPER.test(s) && /^(?:he|she|it|they|this|these|the|his|her|its|their|[A-Z][\w'’.-]*(?:\s+[A-Z][\w'’.-]*){0,4})\b/i.test(whole[1])) {
    const rest = s.slice(whole[0].length).match(/,?\s+and\s+((?:is|was|are|were|has|have|had|became|won|wrote|played|led|served|founded|remains|helped|received)\b.*)$/i);
    return rest && !SUPER.test(rest[1].split(/[,;]/)[0]) ? `${whole[1]} ${rest[1]}` : '';
  }
  if (OPINION_SENTENCE.test(s) && SUPER.test(s)) return '';
  const pron = s.match(PRONOUN_CLAIM);
  if (pron && SUPER.test(s.slice(pron.index))) return '';

  // A leading "Widely regarded as ..., " phrase.
  const lead = s.match(ACCLAIM_LEAD);
  if (lead && SUPER.test(lead[0])) return stripAcclaim(capitalize(s.slice(lead[0].length))); // the rest may be a claim too

  // Mid-sentence clauses and trailing "and is regarded as ..." clauses.
  s = s.replace(ACCLAIM_CLAUSE, (m) => (SUPER.test(m) ? '' : m));
  const tail = s.match(ACCLAIM_TAIL);
  if (tail && SUPER.test(tail[0])) s = s.slice(0, tail.index);
  s = s.replace(/\s*,\s*([.!?])$/, '$1').replace(/\s+,/g, ',').replace(/,\s*,/g, ',').trim();
  if (!/[.!?]["”]?$/.test(s)) s += end;
  return s.length > 3 ? s : '';
}

// ---------- Subjective superlatives ----------

// Opinions rather than facts: "one of the greatest", "most influential", "iconic".
// Factual superlatives stay: best-selling, best known for, most populous, largest.
// Case-sensitive, so names such as the album "Greatest Hits" are untouched.
const SUBJECTIVE = /\b(?:greatest|finest|influential|one of the best(?!-)|among the best(?!-)|best ever|most (?:influential|important|significant|acclaimed|celebrated|revered|beloved|admired|iconic|talented|gifted|brilliant|accomplished|innovative|prominent|renowned|respected|distinguished|recogni[sz]able)|iconic|legendary|masterpieces?|masterful|zenith|pinnacle|seminal|quintessential|towering|revered|unparalleled|unrivalled|unrivaled|genius)\b/;

// A clause with its own subject and verb, or the sentence's verb itself ("..., became one of ...").
const MAIN_CLAUSE = /^(?:(?:\p{Lu}[\p{L}\p{M}\p{N}'’.-]*\s+){1,4}|(?:he|she|it|they)\s+)?(?:is|was|are|were|has|had|have|remains|remained|became|becomes)\b/u;

/**
 * Removes subjective superlatives: a comma-separated clause that holds one is cut
 * ("an American singer, one of the most influential musicians" -> "an American
 * singer"); if the opinion is in the main clause, the whole sentence goes ('').
 */
export function stripSubjective(sentence) {
  if (!SUBJECTIVE.test(sentence)) return sentence;
  // Asides between dashes or in brackets go on their own: "Schindler's List (1993)—which has
  // often been listed as one of the greatest films ever made—and Saving Private Ryan".
  sentence = sentence
    .replace(/\s*[—–]\s[^—–]*\s[—–]\s*|\s*—[^—]*—\s*/g, (m) => (SUBJECTIVE.test(m) ? ' ' : m))
    .replace(/\s*\([^()]*\)/g, (m) => (SUBJECTIVE.test(m) ? '' : m))
    .replace(/\s*—[^—]*?(?=[.!?]["”]?$)/, (m) => (SUBJECTIVE.test(m) ? '' : m))
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!SUBJECTIVE.test(sentence)) return sentence;
  const end = (sentence.match(/[.!?]["”]?$/) || ['.'])[0];
  const body = sentence.slice(0, sentence.length - (sentence.match(/[.!?]["”]?$/) ? end.length : 0));
  let parts = body.split(/,\s+/);
  // A leading phrase ("An influential figure in popular culture, Swift is ...") goes, the rest stays.
  if (parts.length > 1 && SUBJECTIVE.test(parts[0]) && /^(?:An?|One|Among|Arguably|Perhaps|Often|Long)\b/.test(parts[0])) {
    parts = parts.slice(1);
    parts[0] = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
  }
  if (SUBJECTIVE.test(parts[0])) return '';
  // Rejoin, closing the gap a cut clause leaves: "X, one of the greatest players, was born"
  // -> "X was born"; "singer, legendary guitarist, and producer" -> "singer and producer".
  let out = parts[0];
  let cut = false;
  for (const part of parts.slice(1)) {
    // The opinion is the main clause ("..., Spielberg is widely regarded as ..."): nothing sensible is left.
    if (SUBJECTIVE.test(part) && MAIN_CLAUSE.test(part)) return '';
    if (SUBJECTIVE.test(part)) cut = true;
    else {
      out += (cut ? ' ' : ', ') + part;
      cut = false;
    }
  }
  out = out.replace(/,?\s+(?:and|or)$/, '').trim();
  // Too little left to be a sentence ("In 1999.") once the opinion is gone.
  return out.split(/\s+/).length >= 5 ? out + end : '';
}

// ---------- Choosing the sentences ----------

// Sentences about what the subject made or is known for (key works).
const WORKS = /\b(?:albums?|singles?|songs?|films?|movies?|novels?|books?|plays?|poems?|poetry|operas?|symphon(?:y|ies)|paintings?|sculptures?|series|sitcoms?|musicals?|records?|hits?|EPs?|mixtapes?|soundtracks?|video games?|comics?|short stories|essays?|treatises?|compositions?|concertos?|ballets?|recorded|released|published|wrote|written|authored|composed|directed|starred|co-starred|portrayed|painted|designed|invented|discovered|founded|created|debut|breakthrough)\b|["“][^"”]{2,60}["”]/i;
const WORKS_WORD = new RegExp(WORKS.source.replace(/\|\["“\]\[\^"”\]\{2,60\}\["”\]$/, ''), 'i'); // without quotations
// Objective signs of fame: the works and facts a trivia player is most likely to know.
const FAME = /\b(?:highest-grossing|best-selling|bestsell(?:er|ing)|Academy Awards?|Oscars?|Grammy|Emmy|Tony Award|Pulitzer|Nobel|Booker|Palme d'Or|Golden Globe|Ballon d'Or|World Cup|Olympic|number[- ]one|No\. 1|chart-topping|most-watched|most-streamed|sold (?:over|more than)|won)\b/;
const KNOWN_FOR = /\b(?:known for|best known|famous for|famed for|noted for|notable for|renowned for|remembered for|recognized for|recognised for|works include|is credited with|award|prize|medal|championships?|titles?|record)\b/i;
// The subject is someone whose works belong in the clue.
const CREATOR = /\b(?:singer|songwriter|rapper|musician|band|group|duo|composer|conductor|pianist|guitarist|author|novelist|writer|poet|playwright|dramatist|essayist|actor|actress|director|filmmaker|producer|screenwriter|comedian|painter|artist|sculptor|photographer|architect|illustrator|cartoonist|animator|designer|DJ|novel|album|film|series)\b/i;
// A later sentence that leans on the one before it, so it cannot stand alone.
const LEANS_BACK = /^(?:The (?:album|film|song|single|book|novel|show|series|record|band|group|track|tour|play|game|work|painting|movie|company|project|latter|former|same|two|couple|pair)|This|These|That|Those|It|Its|Such|Both|Also|However|Despite this|Although|Following this|After this|After that|In addition|Additionally|Furthermore|Moreover|Later|Subsequently|Thereafter|Afterwards?|Around (?:the same|this|that) time|At (?:the same|this|that) time|Meanwhile|Soon|Shortly|Then|Thus|Therefore|Instead|Nevertheless|Nonetheless|Even so|As a result|Because of this|For this reason|According to (?:him|her|them|this)|There|Here|During (?:this|that|his|her|their|its)|In (?:this|that) (?:year|period|role|time))\b|^[^.]{0,60}\b(?:the two|the couple|the pair|this encounter|the latter|the former)\b/;

const SKIP_SECTIONS = /^(?:see also|notes|references|further reading|external links|bibliography|sources|citations|footnotes|works cited|gallery|discography|filmography|videography|selected works|list of works|works|awards and nominations|honours|honors|tours|concert tours|track listing|personnel|charts|certifications)$/i;

// Sections about upbringing, family or death say little that identifies the subject.
const PERSONAL_SECTIONS = /\b(?:early life|early years|childhood|family|personal life|private life|death|ancestry|upbringing|education|later life|final years|relationships)\b/i;

function splitSentences(para) {
  return para
    // Not after initials ("A.I.") or an ellipsis inside a title ("I Am... Sasha Fierce").
    .split(/(?<!\b[A-Z]\.)(?<!\.\.\.|…)(?<=[.!?]["”]?)\s+(?=[A-Z0-9"“(])/)
    .map((s) => stripSubjective(stripAcclaim(s)))
    .filter(Boolean);
}

/** The prose paragraphs of a full article's body (after the introduction), section by section. */
export function bodyParagraphs(fullText) {
  const out = [];
  let section = null; // null = still in the introduction
  for (const raw of String(fullText || '').replace(/\r/g, '').split(/\n+/)) {
    const line = raw.trim();
    const heading = line.match(/^(=+)\s*(.*?)\s*\1$/);
    if (heading) {
      section = heading[2];
      continue;
    }
    if (section === null || SKIP_SECTIONS.test(section) || PERSONAL_SECTIONS.test(section)) continue;
    // Prose only: lists, tables and captions are short or do not end like a sentence.
    if (line.length < 80 || !/[.!?]["”]?$/.test(line)) continue;
    out.push(line.replace(/\s+/g, ' ').replace(/\s+([,.;:])/g, '$1'));
  }
  return out;
}

const lengthTolerance = (target) => Math.max(25, Math.round(target * 0.05));

/**
 * Cuts the article to about `target` characters (within 5%) of whole sentences
 * that describe the subject well enough for a good trivia player to name it:
 *  - the opening sentence always, then the introduction's sentences in order of
 *    importance (earlier first), with sentences naming key works (albums, films,
 *    books, songs...) or what the subject is known for moved up;
 *  - no "widely regarded as" claims or subjective superlatives (greatest, most
 *    influential, iconic...);
 *  - if the introduction is too short, or names none of a creator's works,
 *    sentences about works from the rest of the article (`body`), when they make
 *    sense on their own.
 * The chosen sentences keep their original order and paragraphs.
 */
export function pickText(text, target = settings.targetLength, { body = '', title = '' } = {}) {
  const tol = lengthTolerance(target);
  const sentences = [];
  text.split('\n\n').forEach((para, p) => {
    for (const s of splitSentences(para)) sentences.push({ s, p, from: 'intro' });
  });
  if (!sentences.length) return '';
  const nameWords = String(title)
    .split(/[\s,()]+/)
    .filter((w) => w.length >= 4 && /^[A-Z]/.test(w));
  // A sentence from the rest of the article must be about the subject and make sense on its own.
  const introText = sentences.map((x) => x.s).join(' ');
  const person = (introText.match(/\b(?:he|she|his|her|him)\b/gi) || []).length >= 2;
  const aboutSubject = (s) => {
    const opening = s.split(/\s+/).slice(0, 7).join(' '); // the subject is near the start
    return nameWords.some((w) => opening.includes(w)) || (person && /\b(?:he|she|his|her)\b/i.test(opening));
  };
  const creator = CREATOR.test(sentences[0].s);
  const bodyParas = body ? (Array.isArray(body) ? body : bodyParagraphs(body)) : [];
  bodyParas.forEach((para) => {
    for (const s of splitSentences(para)) {
      if (aboutSubject(s) && !LEANS_BACK.test(s) && !isSensitive('', s)) sentences.push({ s, p: Infinity, from: 'body' });
    }
  });

  sentences.forEach((x, i) => {
    x.i = i;
    if (i === 0) return void (x.score = Infinity);
    const fame = FAME.test(x.s) ? 40 : 0;
    if (x.from === 'intro') {
      x.score = 100 - 4 * i + fame + (WORKS.test(x.s) ? 25 : 0) + (KNOWN_FOR.test(x.s) ? 15 : 0);
    } else {
      // Later in the article: in order, with a creator's named works (a year in brackets, "titled") first.
      const namedWork = creator && WORKS_WORD.test(x.s) && /\(\d{4}\)|\b(?:titled|entitled)\b/.test(x.s);
      x.score = 60 - 0.5 * i + fame / 2 + (namedWork ? 30 : 0);
    }
  });

  const chosen = new Set();
  const render = (set = chosen) => {
    const picked = sentences.filter((x) => set.has(x));
    const paras = [];
    for (const x of picked) {
      const last = paras.at(-1);
      if (last && last.p === x.p) last.list.push(x.s);
      else paras.push({ p: x.p, list: [x.s] });
    }
    return paras.map((q) => q.list.join(' ')).join('\n\n');
  };
  const lengthWith = (x) => {
    chosen.add(x);
    const n = render().length;
    chosen.delete(x);
    return n;
  };
  // A sentence that refers back ("The album ...", "It ...") needs the one before it.
  const standsUp = (x) => x.i === 0 || !LEANS_BACK.test(x.s) || chosen.has(sentences[x.i - 1]);

  const byScore = [...sentences].sort((a, b) => b.score - a.score || a.i - b.i);
  const fill = (ok, limit) => {
    // A few passes let "leaning" sentences in once their predecessor is.
    for (let pass = 0; pass < 3; pass++) {
      for (const x of byScore) {
        if (!chosen.has(x) && ok(x) && standsUp(x) && lengthWith(x) <= limit) chosen.add(x);
      }
    }
  };
  const short = () => render().length < target - tol;
  chosen.add(sentences[0]);
  // 1. The introduction, plus a creator's named works from later on, in order of importance.
  fill((x) => x.from === 'intro' || x.score >= 75, target + tol);
  // 2. Still short: one more sentence of the introduction, even if it runs up to 10% over.
  if (short()) {
    const extra = byScore.find((x) => x.from === 'intro' && !chosen.has(x) && standsUp(x) && lengthWith(x) <= target * 1.1);
    if (extra) chosen.add(extra);
  }
  // 3. Still short: sentences from the rest of the article.
  if (short()) fill(() => true, target + tol);
  return render();
}

/** True when the cut is short of the target, or a creator's clue names none of their works. */
export function wantsBody(cut, intro, target = settings.targetLength) {
  if (cut.length < target - lengthTolerance(target)) return true;
  const firstSentence = intro.split(/(?<=[.!?])\s/)[0] || '';
  return CREATOR.test(firstSentence) && !WORKS.test(cut.split(/(?<=[.!?])\s/).slice(1).join(' '));
}

/** The plain text of a whole article (all sections), for sentences beyond the introduction. */
async function fetchFullText(title) {
  const j = await wikiQuery({ action: 'query', prop: 'extracts', explaintext: '1', redirects: '1', titles: title });
  return j.query?.pages?.[0]?.extract || '';
}

const YEAR_AFTER = /\s*\(\d{4}\b/;

/**
 * Titles of works the article shows in italics with a year after them,
 * e.g. "<i>Jaws</i> (1975)" gives "Jaws". (The plain-text extract loses italics.)
 */
export function italicTitles(html) {
  const decode = (s) =>
    s
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;|&#160;/g, ' ')
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;|&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();
  const out = new Set();
  for (const m of html.matchAll(/<i>((?:(?!<\/?i>).)+?)<\/i>(?=(?:\s|&nbsp;|&#160;)*\(\d{4}\b)/gs)) {
    const t = decode(m[1]);
    if (t.length > 1) out.add(t);
  }
  return [...out];
}

/** Puts each title in quotes where a year in parentheses follows it: Jaws (1975) > "Jaws" (1975). */
export function quoteWorks(text, titles) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Longest first, so "Jurassic Park III" is quoted whole rather than as "Jurassic Park".
  for (const t of [...titles].sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}"“'‘])${esc(t)}(?![\\p{L}\\p{N}"”'’])(?=${YEAR_AFTER.source})`, 'gu');
    text = text.replace(re, `"${t}"`);
  }
  return text;
}

/** Quotes the italic titles of works in a cut, by reading the article's formatted text. */
async function quoteTitledWorks(title, text) {
  if (!/\(\d{4}\b/.test(text)) return text;
  try {
    const j = await wikiQuery({ action: 'query', prop: 'extracts', redirects: '1', titles: title });
    return quoteWorks(text, italicTitles(j.query?.pages?.[0]?.extract || ''));
  } catch (e) {
    console.warn(`Could not read the formatting of "${title}": ${e.message}`);
    return text;
  }
}

/** Cuts an article's introduction (reading the rest of the article when the introduction is not enough), in American spelling. */
export async function cutArticle(title, intro) {
  let text = pickText(intro, settings.targetLength, { title });
  if (wantsBody(text, intro)) {
    try {
      const body = await fetchFullText(title);
      if (body) text = pickText(intro, settings.targetLength, { body, title });
    } catch (e) {
      console.warn(`Could not read the rest of "${title}": ${e.message}`);
    }
  }
  return americanize(await quoteTitledWorks(title, text), { title });
}

function genderGuess(text) {
  const she = (text.match(/\b(she|her|hers|herself)\b/gi) || []).length;
  const he = (text.match(/\b(he|him|his|himself)\b/gi) || []).length;
  if (she > he) return 'female';
  if (he > she) return 'male';
  return 'unknown';
}

function isSensitive(title, text) {
  const t = `${title}\n${text}`.toLowerCase();
  return sensitive.some((term) => t.includes(term));
}

/** Fetches extracts, page views and disambiguation flags for up to 20 titles. */
async function fetchInfo(titles) {
  const j = await wikiQuery({
    action: 'query',
    prop: 'extracts|pageviews|pageprops',
    exintro: '1',
    explaintext: '1',
    exlimit: '20',
    pvipdays: '30',
    ppprop: 'disambiguation',
    redirects: '1',
    titles: titles.join('|'),
  });
  // Map each returned page back to the title we asked for (after normalisation/redirects).
  const back = new Map();
  for (const n of j.query?.normalized || []) back.set(n.to, n.from);
  for (const r of j.query?.redirects || []) back.set(r.to, back.get(r.from) || r.from);
  return (j.query?.pages || [])
    .filter((p) => !p.missing)
    .map((p) => ({ ...p, requested: back.get(p.title) || p.title }));
}

/** Builds a candidate from one Wikipedia page, or returns null with a reason. */
async function candidateFrom(page, category) {
  const title = page.title;
  if (badTitle.some((re) => re.test(title))) return null;
  if (blocked.has(title.toLowerCase())) return null;
  if (page.pageprops && 'disambiguation' in page.pageprops) return null;
  const days = Object.values(page.pageviews || {}).filter((v) => v !== null);
  const views = days.reduce((a, b) => a + b, 0);
  const monthly = days.length ? (views * 30) / days.length : 0;
  if (monthly < settings.minMonthlyPageviews) return null;
  const cleaned = cleanExtract(page.extract || '');
  if (isSensitive(title, cleaned)) return null;
  const text = await cutArticle(title, cleaned);
  if (text.length < settings.minLength) return null;
  return {
    title,
    titleLower: title.toLowerCase(),
    wikiTitle: title, // the article's Wikipedia title, kept if the puzzle title is edited
    category,
    text,
    autoText: text, // the text as cut automatically; differs from text once edited by hand
    sourceText: cleaned,
    monthlyViews: Math.round(monthly),
    gender: genderGuess(cleaned),
    overrides: { forceRedact: [], forceReveal: [] },
    createdAt: new Date(),
  };
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function excludedTitles() {
  const since = new Date(Date.now() - 183 * 24 * 3600 * 1000);
  const [p, x, c, r] = await Promise.all([
    db.puzzles.find({}, { projection: { titleLower: 1, wikiTitle: 1 } }).toArray(),
    db.h2hPuzzles.find({}, { projection: { titleLower: 1, wikiTitle: 1 } }).toArray(),
    db.candidates.find({}, { projection: { titleLower: 1, wikiTitle: 1 } }).toArray(),
    db.rejected.find({ rejectedDate: { $gt: since } }, { projection: { titleLower: 1 } }).toArray(),
  ]);
  // Both the (possibly edited) puzzle title and the original Wikipedia title.
  return new Set([...p, ...x, ...c, ...r].flatMap((d) => [d.titleLower, d.wikiTitle?.toLowerCase()]).filter(Boolean));
}

/**
 * Adds up to `count` new candidates to the queue (never past the queue limit),
 * keeping the categories balanced.
 */
export async function fillQueue(count = 20) {
  const room = settings.queueLimit - (await db.candidates.countDocuments());
  const want = Math.max(0, Math.min(count, room));
  if (!want) return { added: 0, message: `The queue already holds ${settings.queueLimit} puzzles.` };

  const pool = await loadVitalPool();
  const exclude = await excludedTitles();
  const perCategory = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
  for (const row of await db.candidates.aggregate([{ $group: { _id: '$category', n: { $sum: 1 } } }]).toArray()) {
    if (row._id in perCategory) perCategory[row._id] = row.n;
  }
  const byCat = Object.fromEntries(CATEGORIES.map((c) => [c, { seed: [], vital: [] }]));
  for (const [cat, titles] of Object.entries(seeds)) {
    if (byCat[cat]) byCat[cat].seed = shuffle(titles.filter((t) => !exclude.has(t.toLowerCase())));
  }
  for (const v of shuffle([...pool])) {
    if (byCat[v.category] && !exclude.has(v.title.toLowerCase())) byCat[v.category].vital.push(v);
  }

  let added = 0;
  let attempts = 0;
  while (added < want && attempts < 12) {
    attempts += 1;
    // Pick titles for the least-filled categories first.
    const batch = [];
    const order = [...CATEGORIES].sort((a, b) => perCategory[a] - perCategory[b] || Math.random() - 0.5);
    for (const cat of order) {
      if (batch.length >= 20) break;
      for (let k = 0; k < 3 && batch.length < 20; k++) {
        const src = byCat[cat];
        const fromSeed = src.seed.length && (Math.random() < settings.seedShare || !src.vital.length);
        const item = fromSeed ? { title: src.seed.pop(), category: cat, people: false } : src.vital.pop();
        if (item) batch.push(item);
      }
    }
    if (!batch.length) break;
    const pages = await fetchInfo(batch.map((b) => b.title));
    const meta = new Map(batch.map((b) => [b.title, b]));
    for (const page of shuffle(pages)) {
      if (added >= want) break;
      const m = meta.get(page.requested);
      const category = m?.category || 'Lifestyle';
      if (exclude.has(page.title.toLowerCase())) continue;
      const cand = await candidateFrom(page, category);
      if (!cand) continue;
      // Over-sample women among people drawn from the Vital lists.
      if (m?.people && cand.gender === 'male' && Math.random() < settings.femaleBiasForPeople) continue;
      try {
        await db.candidates.insertOne(cand);
        exclude.add(cand.titleLower);
        perCategory[category] += 1;
        added += 1;
      } catch (e) {
        if (e.code !== 11000) throw e;
      }
    }
  }
  return { added, message: `Added ${added} candidate${added === 1 ? '' : 's'}.` };
}

/** Adds one specific Wikipedia article to the queue. */
export async function addTitle(title, category) {
  if ((await db.candidates.countDocuments()) >= settings.queueLimit) {
    throw new Error(`The queue already holds ${settings.queueLimit} puzzles.`);
  }
  const [page] = await fetchInfo([title]);
  if (!page) throw new Error('No Wikipedia article with that title.');
  const cleaned = cleanExtract(page.extract || '');
  const text = await cutArticle(page.title, cleaned);
  if (!text) throw new Error('That article has no usable introduction.');
  const lower = page.title.toLowerCase();
  if ((await excludedTitles()).has(lower)) {
    if (await db.candidates.findOne({ $or: [{ titleLower: lower }, { wikiTitle: page.title }] })) throw new Error('Already in the queue.');
    for (const coll of [db.puzzles, db.h2hPuzzles]) {
      if (await coll.findOne({ $or: [{ titleLower: lower }, { wikiTitle: page.title }] })) throw new Error('Already a puzzle.');
    }
  }
  const cand = {
    title: page.title,
    titleLower: page.title.toLowerCase(),
    wikiTitle: page.title,
    category: CATEGORIES.includes(category) ? category : 'Lifestyle',
    text,
    autoText: text,
    sourceText: cleaned,
    monthlyViews: null,
    gender: genderGuess(cleaned),
    overrides: { forceRedact: [], forceReveal: [] },
    createdAt: new Date(),
  };
  await db.candidates.insertOne(cand);
  return cand;
}

// Exposed for tests and diagnostics.
export const _internals = { loadVitalPool, fetchInfo, fetchFullText, candidateFrom };
