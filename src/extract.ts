// Turns one HTML page into the text a visitor actually sees, cut into sections under its headings.
//
// What stays out, and why:
// - Site chrome (nav, header, footer, aside, forms, buttons) repeats on every page and drowns the search.
// - Scripts, styles, templates and SVG are not content.
// - Hidden elements (the `hidden` attribute, aria-hidden="true", inline display:none or visibility:hidden)
//   are invisible to a visitor. Text a visitor cannot see is also the easiest place to plant instructions
//   for a model, so it never reaches the index.
// When the page has a <main> or <article>, only that part is kept.

import { Parser } from 'htmlparser2';

export interface Section {
  heading: string;
  text: string;
}

export interface ExtractedPage {
  title: string;
  description: string;
  noindex: boolean;
  canonical: string | null;
  sections: Section[];
}

const SKIP_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'nav', 'aside', 'form', 'button', 'iframe', 'select',
  'header', 'footer', 'dialog', 'canvas', 'object', 'video', 'audio',
]);
const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'li', 'tr', 'br', 'dd', 'dt', 'blockquote', 'pre', 'table', 'ul', 'ol', 'figcaption',
  'td', 'th', 'hr',
]);
const HEADING = /^h([1-6])$/;
const HIDDEN_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)/i;

function isHidden(attribs: Record<string, string>): boolean {
  if ('hidden' in attribs) return true;
  if ((attribs['aria-hidden'] ?? '').toLowerCase() === 'true') return true;
  return HIDDEN_STYLE.test(attribs.style ?? '');
}

function clean(text: string): string {
  return text.replace(/[ \t\f\v ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{2,}/g, '\n').trim();
}

interface Collector {
  sections: Section[];
  heading: string;
  buffer: string;
  headingBuffer: string | null;
}

function newCollector(): Collector {
  return { sections: [], heading: '', buffer: '', headingBuffer: null };
}

function flush(c: Collector): void {
  const text = clean(c.buffer);
  if (text || c.heading) c.sections.push({ heading: c.heading, text });
  c.buffer = '';
}

export function extractPage(html: string): ExtractedPage {
  let title = '';
  let description = '';
  let noindex = false;
  let canonical: string | null = null;
  let inTitle = false;
  let skipDepth = 0; // > 0 while inside chrome or a hidden element
  let mainDepth = 0; // > 0 while inside <main> or <article>
  let sawMain = false;
  const tagStack: { name: string; skips: boolean; main: boolean }[] = [];
  const body = newCollector(); // everything outside chrome, used when the page has no <main>
  const main = newCollector(); // only <main>/<article>

  const targets = (): Collector[] => (mainDepth > 0 ? [body, main] : [body]);

  const parser = new Parser({
    onopentag(name, attribs) {
      if (name === 'title') inTitle = true;
      if (name === 'meta') {
        const key = (attribs.name ?? attribs.property ?? '').toLowerCase();
        if (key === 'description' || key === 'og:description') description ||= attribs.content ?? '';
        if (key === 'robots' && /noindex/i.test(attribs.content ?? '')) noindex = true;
      }
      if (name === 'link' && (attribs.rel ?? '').toLowerCase() === 'canonical') canonical = attribs.href ?? null;

      const skips = SKIP_TAGS.has(name) || isHidden(attribs);
      const isMain = (name === 'main' || name === 'article') && skipDepth === 0;
      tagStack.push({ name, skips, main: isMain });
      if (skips) skipDepth += 1;
      if (isMain) {
        mainDepth += 1;
        sawMain = true;
      }
      if (skipDepth > 0) return;
      const heading = HEADING.exec(name);
      if (heading) {
        for (const c of targets()) {
          flush(c);
          c.headingBuffer = '';
        }
      } else if (BLOCK_TAGS.has(name)) {
        for (const c of targets()) {
          if (c.headingBuffer === null) c.buffer += '\n';
        }
      }
    },
    ontext(text) {
      if (inTitle) {
        title += text;
        return;
      }
      if (skipDepth > 0) return;
      for (const c of targets()) {
        if (c.headingBuffer !== null) c.headingBuffer += text;
        else c.buffer += text;
      }
    },
    onclosetag(name) {
      if (name === 'title') inTitle = false;
      // Pop back to the matching open tag; htmlparser2 closes implied tags, so this stays balanced.
      for (let i = tagStack.length - 1; i >= 0; i -= 1) {
        const entry = tagStack[i]!;
        if (entry.name !== name) continue;
        for (const popped of tagStack.splice(i)) {
          if (popped.skips) skipDepth -= 1;
          if (popped.main) mainDepth -= 1;
        }
        break;
      }
      if (skipDepth > 0) return;
      if (HEADING.test(name)) {
        for (const c of [body, main]) {
          if (c.headingBuffer !== null) {
            c.heading = clean(c.headingBuffer).replace(/\n/g, ' ');
            c.headingBuffer = null;
          }
        }
      } else if (BLOCK_TAGS.has(name)) {
        for (const c of targets()) {
          if (c.headingBuffer === null) c.buffer += '\n';
        }
      }
    },
  }, { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true });
  parser.write(html);
  parser.end();
  flush(body);
  flush(main);

  const chosen = sawMain && main.sections.some((s) => s.text) ? main : body;
  const sections = chosen.sections.filter((s) => s.text || s.heading);
  return {
    title: clean(title).replace(/\n/g, ' ') || sections.find((s) => s.heading)?.heading || '',
    description: clean(description),
    noindex,
    canonical,
    sections,
  };
}
