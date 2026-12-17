// The search index: passages cut from each page under its headings, ranked with BM25.
//
// The index file stores only pages and passages (small, readable JSON). Term statistics are computed in
// memory when the index is loaded, so the file stays easy to diff and to rebuild.
//
// Questions arrive as whole sentences ("what time do you open on sunday?"), so the tokenizer drops common
// words and folds simple plurals and verb endings. A query made only of common words still finds nothing,
// and the tool says so instead of returning random passages.

import type { ExtractedPage } from './extract.js';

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

export function tokenize(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
    .map(stem);
}

// A light stemmer: enough to match "hours" with "hour" and "booking" with "book", without a dictionary.
export function stem(word: string): string {
  if (/^\d+$/.test(word) || word.length <= 3) return word;
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith('ing') && word.length > 5) return word.slice(0, -3);
  if (word.endsWith('ed') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('es') && /(?:ch|sh|x|ss)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

// Split a section into passages of at most PASSAGE_CHARS, on paragraph then sentence boundaries.
export function splitPassages(text: string, max = PASSAGE_CHARS): string[] {
  const out: string[] = [];
  let current = '';
  const push = () => {
    if (current.trim()) out.push(current.trim());
    current = '';
  };
  for (const paragraph of text.split(/\n+/)) {
    const pieces = paragraph.length > max ? paragraph.split(/(?<=[.!?])\s+/) : [paragraph];
    for (let piece of pieces) {
      while (piece.length > max) {
        push();
        out.push(piece.slice(0, max));
        piece = piece.slice(max);
      }
      if (current.length + piece.length + 1 > max) push();
      current += (current ? '\n' : '') + piece;
    }
  }
  push();
  return out;
}

export function buildIndex(site: string, pages: { path: string; page: ExtractedPage }[]): SiteIndex {
  const index: SiteIndex = { version: 1, site, builtAt: new Date().toISOString(), pages: [], passages: [] };
  for (const { path, page } of pages) {
    const pageNumber = index.pages.length;
    index.pages.push({ path, title: page.title || path, description: page.description });
    for (const section of page.sections) {
      for (const text of splitPassages(section.text)) {
        index.passages.push({ page: pageNumber, heading: section.heading, text });
      }
      if (!section.text && section.heading) {
        index.passages.push({ page: pageNumber, heading: section.heading, text: '' });
      }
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

export interface SearchEngine {
  index: SiteIndex;
  search(query: string, limit: number): Hit[];
  pageByPath(path: string, keep?: (passage: Passage) => boolean): { page: IndexedPage; text: string; withheld: number } | null;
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
  const byPath = new Map(index.pages.map((p, i) => [p.path, i]));

  return {
    index,
    search(query, limit) {
      const terms = [...new Set(tokenize(query))];
      if (!terms.length) return [];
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
      for (const { i, score } of scored) {
        const p = index.passages[i]!;
        const count = perPage.get(p.page) ?? 0;
        if (count >= 2) continue;
        perPage.set(p.page, count + 1);
        const page = index.pages[p.page]!;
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
      return hits;
    },
    pageByPath(path, keep = () => true) {
      const i = byPath.get(path);
      if (i === undefined) return null;
      const page = index.pages[i]!;
      const parts: string[] = [];
      let lastHeading: string | null = null;
      let withheld = 0;
      for (const p of index.passages) {
        if (p.page !== i) continue;
        if (!keep(p)) {
          withheld += 1;
          continue;
        }
        if (p.heading && p.heading !== lastHeading) parts.push(`## ${p.heading}`);
        lastHeading = p.heading;
        if (p.text) parts.push(p.text);
      }
      return { page, text: parts.join('\n\n'), withheld };
    },
  };
}
