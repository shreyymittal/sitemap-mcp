// The search index: passages cut from each page under its headings, ranked with BM25.
//
// The index file stores only pages and passages (small, readable JSON). Term statistics are computed in
// memory when the index is loaded, so the file stays easy to diff and to rebuild.
//
// Tokens:
// - Questions arrive as whole sentences ("what time do you open on sunday?"), so common English words are dropped
//   and simple plurals and verb endings are folded.
// - Accents are folded only on Latin, Greek and Cyrillic letters (café = cafe). Indic scripts keep their vowel
//   signs, virama and nukta, which change the word (दिन, दान and दून are three words), and Japanese keeps its
//   voicing marks (バス bus is not パス pass).
// - Chinese, Japanese and Korean are written without spaces, so runs of those scripts are indexed as overlapping
//   pairs of characters (営業時間 → 営業 業時 時間), which lets a query match inside a longer run.

import type { ExtractedPage } from './extract.js';
import { cut } from './extract.js';
import { canonicalPath } from './paths.js';

export const PASSAGE_CHARS = 700;

export interface IndexedPage {
  path: string;
  title: string;
  description: string;
}

export interface Passage {
  page: number; // index into pages
  heading: string;
  text: string;
}

export interface SiteIndex {
  version: 1;
  site: string; // origin, such as https://www.example.com
  builtAt: string; // ISO date
  pages: IndexedPage[];
  passages: Passage[];
}

const STOPWORDS = new Set(`a about above after again all am an and any are as at be because been before being
below between both but by can could did do does doing down during each few for from further had has have having he
her here hers herself him himself his how i if in into is it its itself just me more most my myself no nor not now
of off on once only or other our ours ourselves out over own same she should so some such than that the their theirs
them themselves then there these they this those through to too under until up very was we were what when where
which while who whom why will with would you your yours yourself yourselves tell know please get got want need
like let us also may might must shall`.split(/\s+/));

// Words the plural and suffix rules would damage.
const KEEP = new Set(['news', 'series', 'species', 'bus', 'gas', 'yes', 'this', 'his', 'plus', 'status', 'campus',
  'virus', 'bonus', 'focus', 'canvas', 'alias', 'atlas', 'chaos', 'thus', 'always', 'perhaps', 'during', 'nothing',
  'something', 'anything', 'everything', 'morning', 'evening', 'spring', 'string', 'ring', 'king', 'thing', 'wing',
  'need', 'speed', 'feed', 'seed', 'bed', 'red', 'shed', 'hundred']);

// Words visitors use for the same thing, folded to one token on both sides (pages and questions), plus irregular
// plurals the stemmer cannot know. Kept short on purpose: each entry must mean the same thing on any small-business
// site. Indian English "timings" means opening hours.
const SAME: Record<string, string> = Object.fromEntries(Object.entries({
  child: ['kid', 'kids', 'child', 'children', 'childrens'],
  price: ['price', 'prices', 'pricing', 'cost', 'costs', 'fee', 'fees', 'charge', 'charges'],
  hour: ['hour', 'hours', 'timing', 'timings'],
  cancel: ['cancel', 'cancels', 'cancelled', 'canceled', 'cancelling', 'cancellation', 'cancellations'],
  person: ['person', 'people', 'persons'],
  man: ['man', 'men'],
  woman: ['woman', 'women'],
}).flatMap(([to, words]) => words.map((w) => [w, to])));

const FOLDABLE = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]/gu;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]/u;
const CJK_RUNS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]+|[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]+/gu;
const VOWEL = /[aeiouy]/;

export function tokenize(text: string): string[] {
  const normalized = text
    .normalize('NFKC')
    .replace(FOLDABLE, (c) => c.normalize('NFD').replace(/\p{M}/gu, ''))
    .toLowerCase();
  const tokens: string[] = [];
  for (const word of normalized.split(/[^\p{L}\p{N}\p{M}]+/u)) {
    if (!word) continue;
    for (const run of word.match(CJK_RUNS) ?? []) {
      if (CJK.test(run)) {
        const chars = [...run];
        if (chars.length === 1) tokens.push(run);
        for (let i = 0; i + 1 < chars.length; i += 1) tokens.push(chars[i]! + chars[i + 1]!);
      } else if ((run.length > 1 || /\p{N}/u.test(run)) && !STOPWORDS.has(run)) {
        const stemmed = stem(run);
        tokens.push(SAME[run] ?? SAME[stemmed] ?? stemmed);
      }
    }
  }
  return tokens;
}

// A light English stemmer: enough to match "hours" with "hour", "bookings" with "book" and "evenings" with
// "evening", without a dictionary. Plurals first, then -ing/-ed, and only when a vowel is left in the stem.
export function stem(word: string): string {
  if (!/^[a-z]+$/.test(word) || word.length <= 3 || KEEP.has(word)) return word;
  let w = word;
  if (w.endsWith('ies') && w.length > 4) w = `${w.slice(0, -3)}y`;
  else if (/(?:ch|sh|x|ss|zz|us|[^aeiou]s)es$/.test(w)) w = w.slice(0, -2);
  else if (w.endsWith('s') && !/(?:ss|us|is)$/.test(w)) w = w.slice(0, -1);
  if (KEEP.has(w)) return w;
  if (w.endsWith('ie')) w = `${w.slice(0, -2)}y`; // cookie and cookies both become cooky
  for (const suffix of ['ing', 'ed']) {
    if (!w.endsWith(suffix) || w.endsWith('eed')) continue;
    const base = w.slice(0, -suffix.length);
    if (base.length < 3 || !VOWEL.test(base)) continue;
    // "running" -> "run", but not "falling" -> "fal"
    w = /([^aeiouls])\1$/.test(base) ? base.slice(0, -1) : base;
    break;
  }
  return w;
}

// Cut `text` at the last space before `max` (but past 60% of it), so words stay whole; otherwise at `max` without
// splitting a surrogate pair. Text in scripts without spaces is cut at `max`.
function cutPoint(text: string, max: number): number {
  if (text.length <= max) return text.length;
  const space = text.lastIndexOf(' ', max);
  if (space > max * 0.6) return space;
  return cut(text, max).length;
}

// Split a section into passages of at most PASSAGE_CHARS, on paragraph, then sentence, then word boundaries.
export function splitPassages(text: string, max = PASSAGE_CHARS): string[] {
  const out: string[] = [];
  let current = '';
  const push = () => {
    if (current.trim()) out.push(current.trim());
    current = '';
  };
  for (const paragraph of text.split(/\n+/)) {
    const pieces = paragraph.length > max ? paragraph.split(/(?<=[.!?])\s+|(?<=[。！？])/) : [paragraph];
    for (let piece of pieces) {
      while (piece.length > max) {
        push();
        const at = cutPoint(piece, max);
        out.push(piece.slice(0, at).trim());
        piece = piece.slice(at).trimStart();
      }
      if (current.length + piece.length + 1 > max) push();
      current += (current ? '\n' : '') + piece;
    }
  }
  push();
  return out.filter(Boolean);
}

export function buildIndex(site: string, pages: { path: string; page: ExtractedPage }[]): SiteIndex {
  const index: SiteIndex = { version: 1, site, builtAt: new Date().toISOString(), pages: [], passages: [] };
  for (const { path, page } of pages) {
    const pageNumber = index.pages.length;
    index.pages.push({ path, title: page.title || path, description: page.description });
    for (const section of page.sections) {
      const parts = splitPassages(section.text);
      for (const text of parts) index.passages.push({ page: pageNumber, heading: section.heading, text });
      if (!parts.length && section.heading) index.passages.push({ page: pageNumber, heading: section.heading, text: '' });
    }
  }
  return index;
}

export interface Hit {
  title: string;
  heading: string;
  path: string;
  url: string;
  text: string;
  score: number;
}

// Decide whether a passage (and the page it is on) may be returned. Applied before the per-page cap and the limit,
// so held-back passages never take the place of allowed ones.
export type Keep = (passage: Passage, page: IndexedPage) => boolean;

export interface SearchEngine {
  index: SiteIndex;
  search(query: string, limit: number, keep?: Keep): { hits: Hit[]; withheld: number };
  findPage(path: string): number | null;
  pageText(page: number, keep?: Keep): { text: string; withheld: number };
}

const K1 = 1.2;
const B = 0.75;

// Load an index into memory: term frequencies per passage and document frequencies per term.
export function createSearch(index: SiteIndex): SearchEngine {
  const docs = index.passages.map((p) => {
    const page = index.pages[p.page]!;
    // The page title and the section heading count twice: they say what the passage is about.
    const tokens = [...tokenize(page.title), ...tokenize(page.title), ...tokenize(p.heading), ...tokenize(p.heading),
      ...tokenize(p.text)];
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { tf, length: tokens.length };
  });
  const df = new Map<string, number>();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const avgLength = docs.reduce((sum, d) => sum + d.length, 0) / Math.max(docs.length, 1);
  const n = docs.length;
  const byPath = new Map<string, number>();
  const byLowerPath = new Map<string, number>();
  index.pages.forEach((p, i) => {
    const key = canonicalPath(p.path);
    if (!byPath.has(key)) byPath.set(key, i);
    if (!byLowerPath.has(key.toLowerCase())) byLowerPath.set(key.toLowerCase(), i);
  });
  const site = new URL(index.site);

  return {
    index,
    search(query, limit, keep = () => true) {
      const terms = [...new Set(tokenize(query))];
      if (!terms.length) return { hits: [], withheld: 0 };
      const scored: { i: number; score: number }[] = [];
      docs.forEach((d, i) => {
        let score = 0;
        for (const t of terms) {
          const f = d.tf.get(t);
          if (!f) continue;
          const idf = Math.log(1 + (n - df.get(t)! + 0.5) / (df.get(t)! + 0.5));
          score += idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * d.length) / avgLength)));
        }
        if (score > 0) scored.push({ i, score });
      });
      scored.sort((a, b) => b.score - a.score);
      // At most two passages from the same page, so one long page cannot fill every slot.
      const perPage = new Map<number, number>();
      const hits: Hit[] = [];
      let withheld = 0;
      for (const { i, score } of scored) {
        const p = index.passages[i]!;
        const page = index.pages[p.page]!;
        if (!keep(p, page)) {
          withheld += 1;
          continue;
        }
        const count = perPage.get(p.page) ?? 0;
        if (count >= 2) continue;
        perPage.set(p.page, count + 1);
        hits.push({
          title: page.title,
          heading: p.heading,
          path: page.path,
          url: new URL(page.path, index.site).href,
          text: p.text,
          score: Math.round(score * 100) / 100,
        });
        if (hits.length >= limit) break;
      }
      return { hits, withheld };
    },
    // Find a page by what a model may pass back: a path, the full url search_site returned, with or without a
    // trailing slash, a query string or percent-encoding, and in another letter case if nothing else matches.
    findPage(input) {
      let url: URL;
      try {
        url = new URL(input.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(input) ? input : `/${input}`, site);
      } catch {
        return null;
      }
      if (url.origin !== site.origin) return null;
      const key = canonicalPath(url.href);
      return byPath.get(key) ?? byLowerPath.get(key.toLowerCase()) ?? null;
    },
    pageText(pageNumber, keep = () => true) {
      const page = index.pages[pageNumber]!;
      const parts: string[] = [];
      let lastHeading: string | null = null;
      let withheld = 0;
      for (const p of index.passages) {
        if (p.page !== pageNumber) continue;
        if (!keep(p, page)) {
          withheld += 1;
          lastHeading = null; // a held-back passage breaks the run, so the next heading is shown again
          continue;
        }
        if (p.heading && p.heading !== lastHeading) parts.push(`## ${p.heading}`);
        lastHeading = p.heading;
        if (p.text) parts.push(p.text);
      }
      return { text: parts.join('\n\n'), withheld };
    },
  };
}
