// The MCP server: three read-only tools over the site's index.
//
// Design choices, following the aiconnect-mcp-tools rules:
// - Every input is bounded (string length, integer range), so the pen test's oversized arguments are refused.
// - No tool takes an address. read_page takes a path (or the url search_site returned) that must already be in
//   the index, so the server never fetches anything a model names.
// - Results are short JSON and stay under RESULT_BYTES (UTF-8), below the 20 KB the hardening checks allow:
//   passages are at most 700 characters, a page window at most 6,000 characters, and titles and descriptions are
//   capped when the index is built.
// - Nothing is cut silently: read_page says how long the page is and where the next window starts.
// - The site's deny and withhold patterns are applied with AI Connect's own checkToolResult at three levels:
//   1. each page's title, description and path (a page that fails is left out of every tool, as if not indexed);
//   2. each passage, before the per-page cap and the result limit, so allowed passages fill the results;
//   3. the whole serialized result, and a read_page window together with the text around it, so a phrase split
//      across two passages or two windows is still caught.
//   Held-back passages are counted in `withheld`, so nothing disappears without a trace.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { checkToolResult, type GuardPolicy } from '@tensorpass/aiconnect';
import { z } from 'zod';
import type { IndexedPage, Passage, SearchEngine } from './search.js';

export const PAGE_WINDOW = 6000;
export const RESULT_BYTES = 16_000;
const CONTEXT_CHARS = 200; // text around a read_page window that is checked with it
const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

// The policy checkToolResult applies on the server. It enforces the site's deny and withhold patterns (names or
// phrases that must never reach a model, such as an internal system name). Links in an answer are enforced
// later, in the visitor's page, by AI Connect's answer guard against allowedLinkHosts, so the site's host is
// listed here too for anyone who reuses this policy in the page.
export function createPolicy(site: string, env: { DENY_PATTERNS?: string; WITHHOLD_PATTERNS?: string } = {}): GuardPolicy {
  const list = (value?: string) => (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    allowedLinkHosts: [new URL(site).hostname],
    denyPatterns: list(env.DENY_PATTERNS),
    withholdPatterns: list(env.WITHHOLD_PATTERNS),
  };
}

const bytes = (s: string) => new TextEncoder().encode(s).length;
const text = (value: string, isError = false) => ({ content: [{ type: 'text' as const, text: value }], ...(isError ? { isError } : {}) });

// The end of a window that starts at `offset`: at most PAGE_WINDOW characters and `maxBytes` of UTF-8, without
// splitting a surrogate pair.
export function windowEnd(s: string, offset: number, maxBytes: number): number {
  let end = offset;
  let size = 0;
  while (end < s.length && end - offset < PAGE_WINDOW) {
    const code = s.codePointAt(end)!;
    const width = code > 0xffff ? 2 : 1;
    if (end - offset + width > PAGE_WINDOW) break;
    const encoded = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    // JSON escapes quotes, backslashes and control characters, so they count double.
    const cost = code === 0x22 || code === 0x5c || code < 0x20 ? 2 : encoded;
    if (size + cost > maxBytes) break;
    size += cost;
    end += width;
  }
  return end;
}

export function createMcpServer(engine: SearchEngine, policy: GuardPolicy = createPolicy(engine.index.site)): McpServer {
  const host = new URL(engine.index.site).hostname;
  const server = new McpServer(
    { name: 'sitemap-mcp', version: '0.2.0' },
    {
      instructions: `Tools over the public pages of ${host}. Call search_site before answering, answer only from the `
        + 'passages it returns, and cite the url of each page you use. Use read_page for the full text of one page.',
    },
  );
  const passes = (s: string) => checkToolResult(s, policy).ok;
  const pageOk = new Map<IndexedPage, boolean>();
  const pageAllowed = (page: IndexedPage) => {
    let ok = pageOk.get(page);
    if (ok === undefined) {
      ok = passes(`${page.title}\n${page.description}\n${page.path}`);
      pageOk.set(page, ok);
    }
    return ok;
  };
  const keep = (p: Passage, page: IndexedPage) => pageAllowed(page) && passes(`${p.heading}\n${p.text}`);
  // Last line of defence: a result is only sent if its whole serialized form passes the policy.
  const json = (value: unknown) => {
    const serialized = JSON.stringify(value);
    return passes(serialized) ? text(serialized) : text('This result is not available.', true);
  };
  // The path is not echoed back: it may contain a phrase the policy holds back.
  const notFound = () => text(`No page with that path in the index of ${host}. Use a path from search_site or list_pages.`, true);

  server.registerTool('search_site', {
    title: `Search ${host}`,
    description: `Search the public pages of ${host}. Returns up to \`limit\` passages as JSON, each with the page `
      + 'title, the section heading, the page path and url, and the passage text. A whole question works, but the '
      + 'words the site would use work best. If nothing matches the answer is [] : try a shorter query or a '
      + 'synonym, or call list_pages. Cite the url of each page you use.',
    inputSchema: {
      query: z.string().min(2).max(200).describe('What to look for, such as "opening hours" or "how do refunds work"'),
      limit: z.number().int().min(1).max(8).default(5).describe('How many passages to return, 5 if left out'),
    },
    annotations: READ_ONLY,
  }, async ({ query, limit }) => {
    const { hits, withheld } = engine.search(query, limit, keep);
    const results = hits.map(({ score: _score, ...hit }) => hit);
    // Keep the whole answer within the byte budget: drop the lowest-ranked passages if needed.
    while (results.length > 1 && bytes(JSON.stringify(results)) > RESULT_BYTES - 64) results.pop();
    // A plain array, [] when nothing matches, as the aiconnect-mcp-tools rules ask. When the site's policy held
    // passages back, the answer says how many.
    return json(withheld ? { results, withheld } : results);
  });

  server.registerTool('read_page', {
    title: `Read a page of ${host}`,
    description: `The text of one page of ${host}, by the path or url that search_site or list_pages returned, such `
      + `as /pricing. Long pages come in windows of up to ${PAGE_WINDOW} characters: when \`nextOffset\` is a number, `
      + 'call again with that offset for the rest.',
    inputSchema: {
      path: z.string().min(1).max(300).describe('The page path, such as /pricing, or the url search_site returned'),
      offset: z.number().int().min(0).max(1_000_000).default(0).describe('Where to start reading, 0 if left out'),
    },
    annotations: READ_ONLY,
  }, async ({ path, offset }) => {
    const number = engine.findPage(path);
    const page = number === null ? null : engine.index.pages[number]!;
    if (number === null || !page || !pageAllowed(page)) return notFound();
    const found = engine.pageText(number, keep);
    const start = Math.min(offset, found.text.length);
    const end = windowEnd(found.text, start, RESULT_BYTES - 1500);
    // A phrase split across two passages, or across this window's edges, is checked here as a whole.
    const context = found.text.slice(Math.max(0, start - CONTEXT_CHARS), Math.min(found.text.length, end + CONTEXT_CHARS));
    if (!passes(context)) return text('This part of the page is not available.', true);
    return json({
      title: page.title,
      path: page.path,
      url: new URL(page.path, engine.index.site).href,
      text: found.text.slice(start, end),
      offset: start,
      totalChars: found.text.length,
      nextOffset: end < found.text.length ? end : null,
      ...(found.withheld ? { withheld: found.withheld } : {}),
    });
  });

  server.registerTool('list_pages', {
    title: `List the pages of ${host}`,
    description: `The pages of ${host} in the index, as JSON with each page's title, path and description. Use it `
      + 'when a search finds nothing, to see what the site covers.',
    inputSchema: {
      limit: z.number().int().min(1).max(50).default(25).describe('How many pages to return, 25 if left out'),
      offset: z.number().int().min(0).max(100_000).default(0).describe('How many pages to skip, 0 if left out'),
    },
    annotations: READ_ONLY,
  }, async ({ limit, offset }) => {
    const allowed = engine.index.pages.filter(pageAllowed);
    const pages = allowed.slice(offset, offset + limit)
      .map((p) => ({ title: p.title, path: p.path, description: p.description }));
    // Stay within the byte budget: fewer pages per call, and nextOffset continues from the last one sent.
    while (pages.length > 1 && bytes(JSON.stringify(pages)) > RESULT_BYTES - 128) pages.pop();
    const end = offset + pages.length;
    return json({ pages, total: allowed.length, nextOffset: end < allowed.length ? end : null });
  });

  return server;
}
