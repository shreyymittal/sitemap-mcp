// Reads a site's public pages the way a polite crawler does: from its sitemap, within robots.txt, with a time
// limit and a size limit on every request, and only on the site's own origin.
//
// - Every request stays on the site's origin (scheme, host and port), including every redirect hop. Redirects are
//   followed by hand, at most five, and a hop to another origin is refused. So a page that redirects to an internal
//   address, or a sitemap entry on another host, never puts someone else's content in the index.
// - A sitemap index can point at itself or nest without end, so nesting stops at MAX_SITEMAP_DEPTH and each
//   sitemap is read once. Gzipped sitemaps (.xml.gz) are decompressed.
// - A slow or huge page cannot stall the build: every fetch has a timeout and a byte cap, counted while streaming.
// - Pages must say they are HTML. They are decoded with the charset they declare.

import { extractPage, type ExtractedPage } from './extract.js';
import { canonicalPath, pagePath } from './paths.js';

export { canonicalPath, pagePath };

export const USER_AGENT = 'sitemap-mcp/0.1 (+https://github.com/shreyymittal/sitemap-mcp)';
const MAX_SITEMAP_DEPTH = 3;
const MAX_REDIRECTS = 5;

export interface CrawlOptions {
  site: string; // https://www.example.com
  sitemap?: string; // defaults to robots.txt Sitemap lines, then /sitemap.xml (must be on the site's origin)
  maxPages?: number;
  concurrency?: number;
  timeoutMs?: number;
  maxBytes?: number;
  exclude?: string[]; // path prefixes to leave out, such as /account
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}

export interface CrawlResult {
  pages: { path: string; page: ExtractedPage }[];
  skipped: { url: string; reason: string }[];
}

export interface Robots {
  allow: string[];
  disallow: string[];
  sitemaps: string[];
  disallowAll?: boolean; // robots.txt answered 5xx: RFC 9309 says assume complete disallow
}

// RFC 9309: rules from every group that names this agent are merged; '*' groups apply only when none does.
export function parseRobots(text: string, agent = 'sitemap-mcp'): Robots {
  const groups: { agents: string[]; allow: string[]; disallow: string[] }[] = [];
  const sitemaps: string[] = [];
  let current: (typeof groups)[number] | null = null;
  let lastWasAgent = false;
  for (const raw of text.replace(/^﻿/, '').split(/\r?\n|\r/)) {
    const line = raw.replace(/#.*/, '').trim();
    const match = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const value = match[2]!.trim();
    if (key === 'sitemap') {
      if (value) sitemaps.push(value);
      continue;
    }
    if (key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], allow: [], disallow: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (key === 'allow' && value) current.allow.push(value);
    if (key === 'disallow' && value) current.disallow.push(value);
  }
  const mine = groups.filter((g) => g.agents.includes(agent));
  const chosen = mine.length ? mine : groups.filter((g) => g.agents.includes('*'));
  return {
    allow: chosen.flatMap((g) => g.allow),
    disallow: chosen.flatMap((g) => g.disallow),
    sitemaps,
  };
}

// Compare paths in one form: percent-encoding of unreserved characters decoded, other escapes in upper case.
function normalizePath(path: string): string {
  return path.replace(/%[0-9a-f]{2}/gi, (escape) => {
    const char = String.fromCharCode(parseInt(escape.slice(1), 16));
    return /[A-Za-z0-9\-._~]/.test(char) ? char : escape.toUpperCase();
  });
}

function encodeRule(rule: string): string {
  try {
    return normalizePath(encodeURI(decodeURI(rule)));
  } catch {
    return normalizePath(rule);
  }
}

// Longest matching rule wins, Allow wins a tie (RFC 9309). `*` matches anything, a trailing `$` ends the match.
// `target` is the path with its query string, as robots rules see it.
export function robotsAllows(robots: Robots, target: string): boolean {
  if (robots.disallowAll) return false;
  const path = normalizePath(target);
  const match = (rule: string) => {
    const encoded = encodeRule(rule);
    const anchored = encoded.endsWith('$');
    const body = anchored ? encoded.slice(0, -1) : encoded;
    const pattern = body.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${pattern}${anchored ? '$' : ''}`).test(path);
  };
  let best = { length: -1, allow: true };
  for (const rule of robots.disallow) if (match(rule) && rule.length > best.length) best = { length: rule.length, allow: false };
  for (const rule of robots.allow) if (match(rule) && rule.length >= best.length) best = { length: rule.length, allow: true };
  return best.allow;
}

interface FetchOptions {
  timeoutMs: number;
  maxBytes: number;
  fetchImpl: typeof fetch;
  origin: string;
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > maxBytes) {
    await response.body?.cancel();
    throw new Error(`larger than ${maxBytes} bytes`);
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error(`larger than ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  }
  const all = new Uint8Array(size); // no Buffer, so this also runs on Cloudflare Workers
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return all;
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as unknown as ArrayBuffer]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function charsetOf(type: string, bytes: Uint8Array): string {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(type)?.[1];
  if (fromHeader) return fromHeader;
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 2048));
  return /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ?? 'utf-8';
}

function decode(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

// GET a URL on the site's origin, following redirects by hand so that every hop is checked.
async function fetchOnOrigin(url: string, o: FetchOptions) {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (new URL(current).origin !== o.origin) throw new Error(`leaves the site's origin (${new URL(current).origin})`);
    const response = await o.fetchImpl(current, {
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xml;q=0.9,*/*;q=0.5' },
      redirect: 'manual',
      signal: AbortSignal.timeout(o.timeoutMs),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) throw new Error(`HTTP ${response.status} without Location`);
      current = new URL(location, current).href;
      continue;
    }
    const bytes = await readCapped(response, o.maxBytes);
    return { response, bytes, finalUrl: current };
  }
  throw new Error(`more than ${MAX_REDIRECTS} redirects`);
}

const LOC = /<(?:[\w-]+:)?loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)\s*(?:\]\]>)?\s*<\/(?:[\w-]+:)?loc>/gi;

export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (whole, code: string) => {
    const lower = code.toLowerCase();
    if (lower.startsWith('#x')) return String.fromCodePoint(parseInt(lower.slice(2), 16));
    if (lower.startsWith('#')) return String.fromCodePoint(Number(lower.slice(1)));
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[lower] ?? whole;
  });
}

export async function crawlSite(options: CrawlOptions): Promise<CrawlResult> {
  const site = new URL(options.site);
  const o = {
    maxPages: options.maxPages ?? 500,
    concurrency: options.concurrency ?? 4,
    exclude: options.exclude ?? [],
    log: options.log ?? (() => {}),
  };
  const f: FetchOptions = {
    timeoutMs: options.timeoutMs ?? 10_000,
    maxBytes: options.maxBytes ?? 2_000_000,
    fetchImpl: options.fetchImpl ?? fetch,
    origin: site.origin,
  };
  const skipped: CrawlResult['skipped'] = [];

  let robots: Robots = { allow: [], disallow: [], sitemaps: [] };
  try {
    const { response, bytes } = await fetchOnOrigin(new URL('/robots.txt', site).href, f);
    if (response.ok) robots = parseRobots(new TextDecoder().decode(bytes));
    else if (response.status >= 500) robots = { ...robots, disallowAll: true };
  } catch {
    // Unreachable robots.txt: treat it as missing (RFC 9309 allows crawling when it cannot be fetched at all).
  }
  if (robots.disallowAll) {
    skipped.push({ url: new URL('/robots.txt', site).href, reason: 'robots.txt answered 5xx: nothing crawled' });
    return { pages: [], skipped };
  }

  const roots = options.sitemap ? [options.sitemap] : robots.sitemaps.length ? robots.sitemaps : [new URL('/sitemap.xml', site).href];
  const seenSitemaps = new Set<string>();
  const queue: string[] = [];
  const queued = new Set<string>();

  // Check a page URL and queue it, so maxPages counts pages that will really be fetched.
  const consider = (loc: string) => {
    let parsed: URL;
    try {
      parsed = new URL(loc);
    } catch {
      skipped.push({ url: loc, reason: 'not a URL' });
      return;
    }
    parsed.hash = '';
    if (parsed.origin !== site.origin) skipped.push({ url: loc, reason: 'another origin' });
    else if (o.exclude.some((prefix) => parsed.pathname.startsWith(prefix))) skipped.push({ url: loc, reason: 'excluded' });
    else if (!robotsAllows(robots, parsed.pathname + parsed.search)) skipped.push({ url: loc, reason: 'robots.txt' });
    else if (!queued.has(parsed.href)) {
      queued.add(parsed.href);
      queue.push(parsed.href);
    }
  };

  async function readSitemap(url: string, depth: number): Promise<void> {
    if (seenSitemaps.has(url) || depth > MAX_SITEMAP_DEPTH || queue.length >= o.maxPages) return;
    seenSitemaps.add(url);
    let xml: string;
    try {
      const { response, bytes } = await fetchOnOrigin(url, f);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const gzipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
      xml = new TextDecoder().decode(gzipped ? await gunzip(bytes) : bytes);
    } catch (error) {
      skipped.push({ url, reason: `sitemap: ${(error as Error).message}` });
      return;
    }
    const locations = [...xml.matchAll(LOC)].map((m) => decodeXml(m[1]!));
    if (/<(?:[\w-]+:)?sitemapindex\b/i.test(xml)) {
      for (const loc of locations) await readSitemap(loc, depth + 1);
      return;
    }
    for (const loc of locations) {
      if (queue.length >= o.maxPages) break;
      consider(loc);
    }
  }
  for (const root of roots) await readSitemap(root, 0);
  o.log(`sitemap: ${queue.length} page URLs from ${seenSitemaps.size} sitemap(s)`);

  const pages: CrawlResult['pages'] = [];
  const seenPaths = new Set<string>();
  async function worker() {
    for (let url = queue.shift(); url; url = queue.shift()) {
      try {
        const { response, bytes } = await fetchOnOrigin(url, f);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const type = response.headers.get('content-type') ?? '';
        if (!type.includes('html')) throw new Error(`not HTML (${type || 'no content-type'})`);
        if (/\b(?:noindex|none)\b/i.test(response.headers.get('x-robots-tag') ?? '')) throw new Error('noindex header');
        const page = extractPage(decode(bytes, charsetOf(type, bytes)));
        if (page.noindex) throw new Error('noindex');
        const path = pagePath(url);
        const key = canonicalPath(url);
        if (seenPaths.has(key)) {
          skipped.push({ url, reason: 'same path as another page (query strings are not indexed separately)' });
          continue;
        }
        seenPaths.add(key);
        pages.push({ path, page });
        o.log(`page: ${path} (${page.sections.length} sections)`);
      } catch (error) {
        skipped.push({ url, reason: (error as Error).message });
      }
    }
  }
  await Promise.all(Array.from({ length: o.concurrency }, worker));
  pages.sort((a, b) => a.path.localeCompare(b.path));
  return { pages, skipped };
}
