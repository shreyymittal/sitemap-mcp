// Turns one HTML page into the text a visitor actually sees, cut into sections under its headings.
//
// What stays out, and why:
// - Site chrome (nav, header, footer, aside, forms, buttons) repeats on every page and drowns the search.
// - Scripts, styles, templates, SVG, MathML and other elements a browser never displays are not content.
// - Elements hidden inline: the `hidden` attribute, aria-hidden="true", and inline styles such as display:none,
//   visibility:hidden or collapse, opacity:0, font-size:0 and content-visibility:hidden. CSS comments and escapes
//   in the style attribute are removed first, so `/*x*/display:none` and `displ\61y:none` count too.
//   Text a visitor cannot see is the easiest place to plant instructions for a model, so it never reaches the index.
// - The <title> and the meta description are read only from the document head and only once, so a <title> or
//   <meta> planted inside a hidden part of the body cannot change them.
// What cannot be caught without rendering the page: hiding through a stylesheet or a class (`.x{display:none}`),
// off-screen positioning and same-colour text. The README lists this limit.
//
// htmlparser2 does not build exactly the tree a browser builds. Two differences matter for hidden text and are
// handled here conservatively (hiding a little more than a browser would, never less):
// - An HTML element such as <div hidden/> inside <svg> or <math> breaks out of the foreign content in a browser and,
//   since `/>` means nothing on HTML elements, stays open until its parent closes. Here, a hidden element found
//   inside foreign content hides the rest of the element that contains the <svg>/<math>.
// - Without a doctype (quirks mode) a browser keeps an open <p> open across a <table>. htmlparser2 closes it, so a
//   hidden <p> would end early. In quirks mode an implied close of a hidden <p> is ignored.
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

export const TITLE_CHARS = 200;
export const DESCRIPTION_CHARS = 300;

const SKIP_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'math', 'nav', 'aside', 'form', 'button', 'iframe', 'select',
  'header', 'footer', 'dialog', 'canvas', 'object', 'video', 'audio', 'noembed', 'noframes', 'datalist', 'rp',
  'title',
]);
const FOREIGN = new Set(['svg', 'math']);
const HEAD_TAGS = new Set(['html', 'head', 'title', 'meta', 'link', 'base', 'style', 'script', 'noscript']);
const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'li', 'tr', 'br', 'dd', 'dt', 'blockquote', 'pre', 'table', 'ul', 'ol', 'figcaption',
  'td', 'th', 'hr',
]);
const HEADING = /^h([1-6])$/;
const HIDDEN_DECLARATION = new RegExp([
  String.raw`display\s*:\s*none`,
  String.raw`visibility\s*:\s*(?:hidden|collapse)`,
  String.raw`opacity\s*:\s*0*(?:\.0*)?\s*(?:!important\s*)?(?:;|$)`,
  String.raw`font-size\s*:\s*0*(?:\.0*)?(?:px|em|rem|pt|%|vw|vh)?\s*(?:!important\s*)?(?:;|$)`,
  String.raw`content-visibility\s*:\s*hidden`,
].map((d) => `(?:^|;)\\s*${d}`).join('|'), 'i');

// The style attribute as a browser reads it: comments removed and CSS escapes (\61 or \a) decoded.
export function normalizeStyle(style: string): string {
  return style
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '')
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (_, hex: string) => {
      const code = parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/\\(.)/g, '$1');
}

function isHidden(attribs: Record<string, string>): boolean {
  if ('hidden' in attribs) return true;
  if ((attribs['aria-hidden'] ?? '').trim().toLowerCase() === 'true') return true;
  return HIDDEN_DECLARATION.test(normalizeStyle(attribs.style ?? ''));
}

// Collapse whitespace and drop control characters (they bloat JSON output and are never visible).
export function clean(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

// Cut to at most `max` UTF-16 units without splitting a surrogate pair.
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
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

interface Entry {
  name: string;
  skips: boolean;
  main: boolean;
}

export function extractPage(html: string): ExtractedPage {
  let title = '';
  let titleDone = false;
  let description = '';
  let noindex = false;
  let canonical: string | null = null;
  let inTitle = false;
  let bodyStarted = false; // after <body> or the first element that cannot be in <head>
  let quirks = true; // until a <!doctype html> is seen
  let skipDepth = 0; // > 0 while inside chrome or a hidden element
  let mainDepth = 0; // > 0 while inside <main> or <article>
  let sawMain = false;
  const tagStack: Entry[] = [];
  const body = newCollector(); // everything outside chrome, used when the page has no <main>
  const main = newCollector(); // only <main>/<article>

  const targets = (): Collector[] => (mainDepth > 0 ? [body, main] : [body]);
  const inForeign = () => tagStack.some((e) => FOREIGN.has(e.name));

  // Hide the rest of the element that contains the outermost <svg>/<math> (see the header comment).
  const hideForeignParent = () => {
    const outer = tagStack.findIndex((e) => FOREIGN.has(e.name));
    const parent = outer > 0 ? tagStack[outer - 1]! : null;
    if (parent && !parent.skips) {
      parent.skips = true;
      skipDepth += 1;
    } else if (!parent) {
      // No parent in view: hide everything that follows.
      tagStack.unshift({ name: '#document', skips: true, main: false });
      skipDepth += 1;
    }
  };

  const pop = (index: number) => {
    for (const popped of tagStack.splice(index)) {
      if (popped.skips) skipDepth -= 1;
      if (popped.main) mainDepth -= 1;
    }
  };

  const parser = new Parser({
    onprocessinginstruction(name, data) {
      if (name.toLowerCase() === '!doctype' && /^!doctype\s+html\b/i.test(data)) quirks = false;
    },
    onopentag(name, attribs) {
      if (name === 'body' || !HEAD_TAGS.has(name)) bodyStarted = true;
      const inHead = !bodyStarted && skipDepth === 0;
      if (name === 'title' && inHead && !titleDone) inTitle = true;
      if (name === 'meta' && inHead) {
        const key = (attribs.name ?? attribs.property ?? '').toLowerCase();
        if (key === 'description' || key === 'og:description') description ||= attribs.content ?? '';
        if (key === 'robots' && /\b(?:noindex|none)\b/i.test(attribs.content ?? '')) noindex = true;
      }
      if (name === 'link' && inHead && (attribs.rel ?? '').toLowerCase() === 'canonical') canonical = attribs.href ?? null;

      const hidden = isHidden(attribs);
      if (hidden && inForeign() && !FOREIGN.has(name)) hideForeignParent();
      const skips = SKIP_TAGS.has(name) || hidden;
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
    onclosetag(name, isImplied) {
      if (name === 'title' && inTitle) {
        inTitle = false;
        titleDone = true;
      }
      if (name === 'head') bodyStarted = true;
      // Pop back to the matching open tag; htmlparser2 closes implied tags, so this stays balanced.
      for (let i = tagStack.length - 1; i >= 0; i -= 1) {
        const entry = tagStack[i]!;
        if (entry.name !== name) continue;
        // Quirks mode: a browser keeps a <p> open across a <table>, so a hidden <p> stays hidden.
        if (isImplied && quirks && name === 'p' && entry.skips) return;
        pop(i);
        break;
      }
      if (skipDepth > 0) return;
      if (HEADING.test(name)) {
        for (const c of [body, main]) {
          if (c.headingBuffer !== null) {
            c.heading = cut(clean(c.headingBuffer).replace(/\n/g, ' '), TITLE_CHARS);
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
    title: cut(clean(title).replace(/\n/g, ' ') || sections.find((s) => s.heading)?.heading || '', TITLE_CHARS),
    description: cut(clean(description), DESCRIPTION_CHARS),
    noindex,
    canonical,
    sections,
  };
}
