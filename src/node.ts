// Run the server on Node (local, a VPS, Render, Railway, Fly). Reads the index from INDEX_FILE, or crawls SITE
// once at start when no index file is given.
//
//   SITE=https://www.example.com ALLOWED_ORIGIN=https://www.example.com PORT=8787 node dist/src/node.js
//   INDEX_FILE=site-index.json ALLOWED_ORIGIN=https://www.example.com node dist/src/node.js

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { crawlSite } from './crawl.js';
import { createHandler, parseOrigins, type HandlerOptions } from './http.js';
import { buildIndex, createSearch, type SiteIndex } from './search.js';
import { createPolicy } from './tools.js';

// Bridge a Node request to a web-standard Request and the Response back, streaming both ways.
export function toNodeHandler(handle: (request: Request) => Promise<Response>, trustProxyHeader = false) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = `http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`;
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
        else if (value !== undefined) headers.set(key, value);
      }
      // The socket address is the visitor unless a trusted proxy is in front.
      if (!trustProxyHeader) {
        headers.delete('x-forwarded-for');
        headers.set('cf-connecting-ip', req.socket.remoteAddress ?? 'unknown');
      }
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
      const request = new Request(url, {
        method: req.method,
        headers,
        body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
        // @ts-expect-error duplex is required by Node's fetch for streaming bodies but missing from the DOM types
        duplex: 'half',
      });
      const response = await handle(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body) {
        res.end();
        return;
      }
      const reader = response.body.getReader();
      res.on('close', () => void reader.cancel().catch(() => {}));
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
      res.end();
    } catch (error) {
      console.error(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  };
}

export async function loadIndex(env: NodeJS.ProcessEnv = process.env): Promise<SiteIndex> {
  if (env.INDEX_FILE) return JSON.parse(await readFile(env.INDEX_FILE, 'utf8')) as SiteIndex;
  if (!env.SITE) throw new Error('Set INDEX_FILE to an index built with `npm run index`, or SITE to crawl at start.');
  const { pages, skipped } = await crawlSite({ site: env.SITE, log: (line) => console.log(line) });
  console.log(`indexed ${pages.length} pages, skipped ${skipped.length}`);
  return buildIndex(new URL(env.SITE).origin, pages);
}

export async function startServer(options: Omit<HandlerOptions, 'engine'> & { index: SiteIndex; port: number; trustProxyHeader?: boolean }) {
  const handle = createHandler({ ...options, engine: createSearch(options.index) });
  const server = createServer(toNodeHandler(handle, options.trustProxyHeader));
  await new Promise<void>((resolve) => server.listen(options.port, resolve));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const index = await loadIndex();
  const port = Number(process.env.PORT ?? 8787);
  await startServer({ index, port, allowedOrigins: parseOrigins(process.env.ALLOWED_ORIGIN),
    policy: createPolicy(index.site, process.env), trustProxyHeader: process.env.TRUST_PROXY === '1' });
  console.log(`sitemap-mcp for ${index.site}: ${index.pages.length} pages on http://localhost:${port}/mcp`);
}
