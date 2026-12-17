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
// The visitor's address goes into cf-connecting-ip, the one header the handler reads: the socket address, or, behind
// a proxy, the value of `proxyAddressHeader` (a header that proxy overwrites, never one a client controls).
export function toNodeHandler(handle: (request: Request) => Promise<Response>, proxyAddressHeader?: string) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    // Cancel the work if the client goes away at any point, not only after the answer has started.
    const abort = new AbortController();
    // res 'close' fires when the connection drops, or after the answer is finished (then the abort is harmless).
    // (req 'close' is not used: it also fires once the request body has simply been read.)
    res.on('close', () => abort.abort());
    try {
      const url = `http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`;
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
        else if (value !== undefined) headers.set(key, value);
      }
      const proxied = proxyAddressHeader ? headers.get(proxyAddressHeader)?.split(',').pop()?.trim() : undefined;
      headers.delete('x-forwarded-for');
      headers.set('cf-connecting-ip', proxied || req.socket.remoteAddress || 'unknown');
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
      const request = new Request(url, {
        method: req.method,
        headers,
        body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
        // @ts-expect-error duplex is required by Node's fetch for streaming bodies but missing from the DOM types
        duplex: 'half',
        signal: abort.signal,
      });
      const response = await handle(request);
      if (res.destroyed) {
        await response.body?.cancel().catch(() => {});
        return;
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body) {
        res.end();
        return;
      }
      const reader = response.body.getReader();
      res.on('close', () => void reader.cancel().catch(() => {}));
      if (res.destroyed) await reader.cancel().catch(() => {});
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

export async function startServer(options: Omit<HandlerOptions, 'engine' | 'addressHeader'> & { index: SiteIndex; port: number; proxyAddressHeader?: string }) {
  const handle = createHandler({ ...options, engine: createSearch(options.index) });
  const server = createServer(toNodeHandler(handle, options.proxyAddressHeader));
  await new Promise<void>((resolve) => server.listen(options.port, resolve));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const index = await loadIndex();
  const port = Number(process.env.PORT ?? 8787);
  // Behind a proxy (Render, Railway, Fly, nginx), set ADDRESS_HEADER to the header that proxy writes with the
  // client's address, such as fly-client-ip, or x-forwarded-for (its right-most entry is used, the one the proxy
  // added). Without it, the socket address is the visitor.
  if (process.env.TRUST_PROXY === '1' && !process.env.ADDRESS_HEADER) {
    throw new Error('TRUST_PROXY=1 needs ADDRESS_HEADER: the one header your proxy sets with the client address.');
  }
  await startServer({ index, port, allowedOrigins: parseOrigins(process.env.ALLOWED_ORIGIN),
    policy: createPolicy(index.site, process.env), proxyAddressHeader: process.env.ADDRESS_HEADER?.toLowerCase() });
  console.log(`sitemap-mcp for ${index.site}: ${index.pages.length} pages on http://localhost:${port}/mcp`);
}
