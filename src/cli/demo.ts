// The no-code scenario on one machine: the demo site on http://localhost:8080 (standing in for a Webflow or
// Wix site, which can paste a script tag but cannot serve /api/mcp), and this server on
// http://localhost:8787, a different origin, allowed to answer that site only.
//
//   npm run demo
// Then open http://localhost:8080 in a browser with AI Wallet and ask the chat a question.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crawlSite } from '../crawl.js';
import { startServer } from '../node.js';
import { buildIndex } from '../search.js';
import { createPolicy } from '../tools.js';

const SITE_DIR = fileURLToPath(new URL('../../../demo/site/', import.meta.url));
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.xml': 'application/xml', '.txt': 'text/plain' };

export function serveStatic(dir: string, port: number) {
  const server = createServer(async (req, res) => {
    let path: string;
    try {
      path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    } catch {
      res.writeHead(400).end('Bad request');
      return;
    }
    const file = normalize(join(dir, path.endsWith('/') ? `${path}index.html` : path));
    if (!file.startsWith(normalize(dir))) {
      res.writeHead(403).end();
      return;
    }
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(404).end('Not found');
    }
  });
  return new Promise<typeof server>((resolve) => server.listen(port, () => resolve(server)));
}

export async function startDemo({ sitePort = 8080, mcpPort = 8787, quiet = false, policyEnv = { WITHHOLD_PATTERNS: 'mats.example.net' } as Parameters<typeof createPolicy>[1] } = {}) {
  const siteServer = await serveStatic(SITE_DIR, sitePort);
  const actualPort = (siteServer.address() as { port: number }).port; // sitePort 0 picks a free port in tests
  const site = `http://localhost:${actualPort}`;
  // The demo's sitemap names port 8080. Read it from wherever the site actually runs.
  const sitemapPages = (await readFile(join(SITE_DIR, 'sitemap-pages.xml'), 'utf8')).replaceAll('http://localhost:8080', site);
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${site}/robots.txt`) return new Response('User-agent: *\nDisallow: /private/\n');
    if (url === `${site}/sitemap-pages.xml`) return new Response(sitemapPages, { headers: { 'content-type': 'application/xml' } });
    return fetch(input, init);
  };
  const log = quiet ? undefined : (l: string) => console.log(l);
  const { pages, skipped } = actualPort === 8080
    ? await crawlSite({ site, log }) // the real files: robots.txt, then the sitemap index
    : await crawlSite({ site, sitemap: `${site}/sitemap-pages.xml`, fetchImpl, log });
  const index = buildIndex(site, pages);
  const mcpServer = await startServer({ index, port: mcpPort, allowedOrigins: [site], policy: createPolicy(site, policyEnv) });
  return { siteServer, mcpServer, index, skipped };
}

if (process.argv[1] && import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, '/').replace(/^\//, '')}`).href) {
  const { index, skipped } = await startDemo();
  console.log(`\nIndexed ${index.pages.length} pages. Skipped:`);
  for (const s of skipped) console.log(`  ${s.reason}: ${s.url}`);
  console.log('\nDemo site: http://localhost:8080  (the chat is the button at the bottom right)');
  console.log('MCP server: http://localhost:8787/mcp  (allowed origin: http://localhost:8080)');
}
