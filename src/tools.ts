// The MCP server: three read-only tools over the site's index.
//
// Design choices, following the aiconnect-mcp-tools rules:
// - Every input is bounded (string length, integer range), so the pen test's oversized arguments are refused.
// - No tool takes an address. read_page takes a path that must already be in the index, so the server never
//   fetches anything a model names.
// - Results are short JSON (passages of at most 700 characters, a page window of at most 6,000), well under
//   the 20 KB the hardening checks allow, and each result counts against the visitor's plan.
// - Nothing is cut silently: read_page says how long the page is and where the next window starts.
// - Every passage is checked with AI Connect's own checkToolResult before it leaves. A passage that matches one
//   of the site's deny or withhold patterns is held back on its own and the result says how many were held,
//   instead of failing the whole search.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { checkToolResult, type GuardPolicy } from '@tensorpass/aiconnect';
import { z } from 'zod';
import type { SearchEngine } from './search.js';

export const PAGE_WINDOW = 6000;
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

const json = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
const error = (message: string) => ({ content: [{ type: 'text' as const, text: message }], isError: true });

export function createMcpServer(engine: SearchEngine, policy: GuardPolicy = createPolicy(engine.index.site)): McpServer {
  const host = new URL(engine.index.site).hostname;
  const server = new McpServer(
    { name: 'sitemap-mcp', version: '0.1.0' },
    {
      instructions: `Tools over the public pages of ${host}. Call search_site before answering, answer only from the `
        + 'passages it returns, and cite the url of each page you use. Use read_page for the full text of one page.',
    },
  );
  const passes = (text: string) => checkToolResult(text, policy).ok;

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
    const hits = engine.search(query, limit);
    const kept = hits.filter((hit) => passes(`${hit.heading}\n${hit.text}`));
    const results = kept.map(({ score: _score, ...hit }) => hit);
    // A plain array, [] when nothing matches, as the aiconnect-mcp-tools rules ask. When the site's policy held
    // passages back, the answer says how many, so nothing disappears silently.
    return json(kept.length < hits.length ? { results, withheld: hits.length - kept.length } : results);
  });

  server.registerTool('read_page', {
    title: `Read a page of ${host}`,
    description: `The text of one page of ${host}, by the path that search_site or list_pages returned, such as `
      + `/pricing. Long pages come in windows of ${PAGE_WINDOW} characters: when \`nextOffset\` is a number, call `
      + 'again with that offset for the rest.',
    inputSchema: {
      path: z.string().min(1).max(300).describe('The page path, starting with /, as search_site returned it'),
      offset: z.number().int().min(0).max(1_000_000).default(0).describe('Where to start reading, 0 if left out'),
    },
    annotations: READ_ONLY,
  }, async ({ path, offset }) => {
    // Passages that match the site's policy are left out one by one, so one held-back paragraph does not hide the
    // whole page, and the answer says how many were left out.
    const found = engine.pageByPath(path, (p) => passes(`${p.heading}\n${p.text}`));
    if (!found) return error(`No page at ${path} in the index of ${host}. Use a path from search_site or list_pages.`);
    const window = found.text.slice(offset, offset + PAGE_WINDOW);
    const end = offset + window.length;
    return json({
      title: found.page.title,
      path: found.page.path,
      url: new URL(found.page.path, engine.index.site).href,
      text: window,
      offset,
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
    const pages = engine.index.pages.slice(offset, offset + limit)
      .map((p) => ({ title: p.title, path: p.path, description: p.description.slice(0, 200) }));
    const end = offset + pages.length;
    return json({ pages, total: engine.index.pages.length, nextOffset: end < engine.index.pages.length ? end : null });
  });

  return server;
}
