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
// The page is parsed with parse5, which follows the HTML standard and builds the same tree a browser builds. So an
// element ends where a browser ends it: an HTML element inside <svg> or <math> breaks out of it, a hidden <p> stays
// open across a <table> without a doctype, and an escaped `</script>` inside a script does not end the script.
// When the page has a <main> or <article>, only that part is kept.

import { parse } from 'parse5';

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

// The parts of a parse5 node this file reads.
interface HtmlNode {
  nodeName: string;
  attrs?: { name: string; value: string }[];
  childNodes?: HtmlNode[];
  value?: string;
}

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

function attributesOf(node: HtmlNode): Record<string, string> {
  return Object.fromEntries((node.attrs ?? []).map(({ name, value }) => [name, value]));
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

function childNamed(node: HtmlNode | null | undefined, name: string): HtmlNode | null {
  return node?.childNodes?.find((child) => child.nodeName === name) ?? null;
}

function textOf(node: HtmlNode): string {
  return (node.childNodes ?? []).map((child) => child.value ?? '').join('');
}

interface Head {
  title: string;
  description: string;
  noindex: boolean;
  canonical: string | null;
}

// The title, description, robots and canonical, read from the document head only and the first of each.
function readHead(head: HtmlNode | null): Head {
  const result: Head = { title: '', description: '', noindex: false, canonical: null };
  let titleSeen = false;
  for (const node of head?.childNodes ?? []) {
    const attribs = attributesOf(node);
    if (node.nodeName === 'title' && !titleSeen) {
      result.title = textOf(node);
      titleSeen = true;
    }
    if (node.nodeName === 'meta') {
      const key = (attribs.name ?? attribs.property ?? '').toLowerCase();
      if (key === 'description' || key === 'og:description') result.description ||= attribs.content ?? '';
      if (key === 'robots' && /\b(?:noindex|none)\b/i.test(attribs.content ?? '')) result.noindex = true;
    }
    if (node.nodeName === 'link' && (attribs.rel ?? '').toLowerCase() === 'canonical') {
      result.canonical = attribs.href ?? null;
    }
  }
  return result;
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

function write(targets: Collector[], text: string): void {
  for (const c of targets) {
    if (c.headingBuffer !== null) c.headingBuffer += text;
    else c.buffer += text;
  }
}

function open(name: string, targets: Collector[]): void {
  if (HEADING.test(name)) {
    for (const c of targets) {
      flush(c);
      c.headingBuffer = '';
    }
  } else if (BLOCK_TAGS.has(name)) {
    write(targets.filter((c) => c.headingBuffer === null), '\n');
  }
}

function close(name: string, targets: Collector[], all: Collector[]): void {
  if (HEADING.test(name)) {
    for (const c of all) {
      if (c.headingBuffer !== null) {
        c.heading = cut(clean(c.headingBuffer).replace(/\n/g, ' '), TITLE_CHARS);
        c.headingBuffer = null;
      }
    }
  } else if (BLOCK_TAGS.has(name)) {
    write(targets.filter((c) => c.headingBuffer === null), '\n');
  }
}

interface Step {
  node: HtmlNode;
  closing?: boolean;
  main?: boolean;
}

// Children go on the stack last first, so they come off it in document order. A loop and not a spread, since a
// spread of a very long list of children overflows the call stack.
function pushChildren(pending: Step[], node: HtmlNode): void {
  const children = node.childNodes ?? [];
  for (let index = children.length - 1; index >= 0; index -= 1) pending.push({ node: children[index]! });
}

// Walks the body with a stack, not recursion, so a deeply nested page cannot overflow the call stack. Text goes to
// `body` everywhere outside the skipped parts, and also to `main` inside a <main> or <article>.
function readSections(bodyNode: HtmlNode | null): Section[] {
  const body = newCollector();
  const main = newCollector();
  let mainDepth = 0;
  let sawMain = false;
  const targets = (): Collector[] => (mainDepth > 0 ? [body, main] : [body]);
  const pending: Step[] = [];
  if (bodyNode) pushChildren(pending, bodyNode);
  while (pending.length > 0) {
    const step = pending.pop()!;
    const { node } = step;
    if (step.closing) {
      if (step.main) mainDepth -= 1;
      close(node.nodeName, targets(), [body, main]);
    } else if (node.nodeName === '#text') {
      write(targets(), node.value ?? '');
    } else if (node.childNodes && !node.nodeName.startsWith('#')
      && !SKIP_TAGS.has(node.nodeName) && !isHidden(attributesOf(node))) {
      const isMain = node.nodeName === 'main' || node.nodeName === 'article';
      if (isMain) {
        mainDepth += 1;
        sawMain = true;
      }
      open(node.nodeName, targets());
      pending.push({ node, closing: true, main: isMain });
      pushChildren(pending, node);
    }
  }
  flush(body);
  flush(main);
  const chosen = sawMain && main.sections.some((s) => s.text) ? main : body;
  return chosen.sections.filter((s) => s.text || s.heading);
}

export function extractPage(html: string): ExtractedPage {
  const document = parse(html) as unknown as HtmlNode;
  const root = childNamed(document, 'html');
  const head = readHead(childNamed(root, 'head'));
  const sections = readSections(childNamed(root, 'body'));
  return {
    title: cut(clean(head.title).replace(/\n/g, ' ') || sections.find((s) => s.heading)?.heading || '', TITLE_CHARS),
    description: cut(clean(head.description), DESCRIPTION_CHARS),
    noindex: head.noindex,
    canonical: head.canonical,
    sections,
  };
}
