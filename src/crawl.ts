// Reads a site's public pages the way a polite crawler does: from its sitemap, within robots.txt, with a time
// limit and a size limit on every request, and only on the site's own host.
//
// Limits that the AI Connect rag-chatbot template leaves open, and why they matter for a hosted server:
// - A sitemap index can point at itself or nest without end, so nesting stops at MAX_SITEMAP_DEPTH and each
//   sitemap is read once.
// - A slow or huge page cannot stall the build: every fetch has a timeout and a byte cap.
// - A sitemap may list another host's pages. Those are skipped, so the index only holds the site's own words.

import { extractPage, type ExtractedPage } from './extract.js';

export const USER_AGENT = 'sitemap-mcp/0.1 (+https://github.com/topics/sitemap-mcp)';
const MAX_SITEMAP_DEPTH = 3;

export interface CrawlOptions {
  site: string; // https://www.example.com
  sitemap?: string; // defaults to robots.txt Sitemap lines, then /sitemap.xml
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

interface Robots {
  allow: string[];
  disallow: string[];
  sitemaps: string[];
}

export function parseRobots(text: string, agent = 'sitemap-mcp'): Robots {
  const groups: { agents: string[]; allow: string[]; disallow: string[] }[] = [];
  const sitemaps: string[] = [];
  let current: (typeof groups)[number] | null = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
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
  const mine = groups.find((g) => g.agents.includes(agent)) ?? groups.find((g) => g.agents.includes('*'));
  return { allow: mine?.allow ?? [], disallow: mine?.disallow ?? [], sitemaps };
}

// Longest matching rule wins, Allow wins a tie, as in RFC 9309. `*` and `$` are supported.
export function robotsAllows(robots: Robots, path: string): boolean {
  const match = (rule: string) => {
    const pattern = rule.replace(/[.+?^{}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${pattern.endsWith('\\$') ? pattern.slice(0, -2) + '$' : pattern}`).test(path);
  };
  let best = { length: -1, allow: true };
  for (const rule of robots.disallow) if (match(rule) && rule.length > best.length) best = { length: rule.length, allow: false };
  for (const rule of robots.allow) if (match(rule) && rule.length >= best.length) best = { length: rule.length, allow: true };
  return best.allow;
}

async function fetchText(url: string, o: Required<Pick<CrawlOptions, 'timeoutMs' | 'maxBytes'>> & { fetchImpl: typeof fetch }) {
  const response = await o.fetchImpl(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xml;q=0.9,*/*;q=0.5' },
    redirect: 'follow',
    signal: AbortSignal.timeout(o.timeoutMs),
  });
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > o.maxBytes) {
    await response.body?.cancel();
    throw new Error(`larger than ${o.maxBytes} bytes`);
  }
  // Read at most maxBytes even when the length is not declared.
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > o.maxBytes) {
        await reader.cancel();
        throw new Error(`larger than ${o.maxBytes} bytes`);
      }
      chunks.push(value);
    }
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const body = new TextDecoder().decode(all); // no Buffer, so this also runs on Cloudflare Workers
  return { response, body };
}

const LOC = /<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)\s*(?:\]\]>)?\s*<\/loc>/gi;
const decodeXml = (s: string) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'");

export async function crawlSite(options: CrawlOptions): Promise<CrawlResult> {
  const site = new URL(options.site);
  const o = {
    maxPages: options.maxPages ?? 500,
    concurrency: options.concurrency ?? 4,
    timeoutMs: options.timeoutMs ?? 10_000,
    maxBytes: options.maxBytes ?? 2_000_000,
    exclude: options.exclude ?? [],
    fetchImpl: options.fetchImpl ?? fetch,
    log: options.log ?? (() => {}),
  };
  const skipped: CrawlResult['skipped'] = [];

  let robots: Robots = { allow: [], disallow: [], sitemaps: [] };
  try {
    const { response, body } = await fetchText(new URL('/robots.txt', site).href, o);
    if (response.ok) robots = parseRobots(body);
  } catch {
    // No robots.txt: everything is allowed.
  }

  const roots = options.sitemap ? [options.sitemap] : robots.sitemaps.length ? robots.sitemaps : [new URL('/sitemap.xml', site).href];
  const seenSitemaps = new Set<string>();
  const pageUrls = new Set<string>();

  async function readSitemap(url: string, depth: number): Promise<void> {
    if (seenSitemaps.has(url) || depth > MAX_SITEMAP_DEPTH || pageUrls.size >= o.maxPages) return;
    seenSitemaps.add(url);
    let xml: string;
    try {
      const { response, body } = await fetchText(url, o);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      xml = body;
    } catch (error) {
      skipped.push({ url, reason: `sitemap: ${(error as Error).message}` });
      return;
    }
    const locations = [...xml.matchAll(LOC)].map((m) => decodeXml(m[1]!));
    if (/<sitemapindex\b/i.test(xml)) {
      for (const loc of locations) await readSitemap(loc, depth + 1);
      return;
    }
    for (const loc of locations) {
      if (pageUrls.size >= o.maxPages) break;
      pageUrls.add(loc);
    }
  }
  for (const root of roots) await readSitemap(root, 0);
  o.log(`sitemap: ${pageUrls.size} page URLs from ${seenSitemaps.size} sitemap(s)`);

  const queue: string[] = [];
  for (const url of pageUrls) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      skipped.push({ url, reason: 'not a URL' });
      continue;
    }
    if (parsed.hostname !== site.hostname) skipped.push({ url, reason: 'another host' });
    else if (o.exclude.some((prefix) => parsed.pathname.startsWith(prefix))) skipped.push({ url, reason: 'excluded' });
    else if (!robotsAllows(robots, parsed.pathname)) skipped.push({ url, reason: 'robots.txt' });
    else queue.push(parsed.href);
  }

  const pages: CrawlResult['pages'] = [];
  const seenPaths = new Set<string>();
  async function worker() {
    for (let url = queue.shift(); url; url = queue.shift()) {
      try {
        const { response, body } = await fetchText(url, o);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const type = response.headers.get('content-type') ?? '';
        if (type && !type.includes('html')) throw new Error(`not HTML (${type})`);
        if (/noindex/i.test(response.headers.get('x-robots-tag') ?? '')) throw new Error('noindex header');
        const page = extractPage(body);
        if (page.noindex) throw new Error('noindex');
        const path = new URL(url).pathname;
        if (seenPaths.has(path)) continue;
        seenPaths.add(path);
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
