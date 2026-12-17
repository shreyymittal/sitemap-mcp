// The HTTP side of the server, written against web-standard Request and Response so the same code runs on
// Cloudflare Workers and on Node.
//
// The whole point of this project is a chat on one origin (a Webflow or Wix site) calling tools on another
// (this server). So CORS is done the way the AI Connect example and the MCP spec ask:
// - A preflight from an allowed origin gets 204, that origin, POST, the request headers the preflight names
//   echoed back (the 2026-07-28 MCP revision sends mcp-method, mcp-name and one Mcp-Param per marked
//   argument, so a fixed list would break the first call), a max age, and mcp-session-id exposed.
// - Any request whose Origin is not allowed gets 403, as the MCP spec asks servers to do against DNS rebinding.
// - GET and DELETE get 405: the server is stateless, a new server and transport per POST, answering with an
//   event stream so progress notifications could reach the client before the result.
// - Each visitor address gets 60 requests a minute and a request body of at most 16 KB.

import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { GuardPolicy } from '@tensorpass/aiconnect';
import { createRateLimit, type RateLimit } from './rateLimit.js';
import type { SearchEngine } from './search.js';
import { createMcpServer } from './tools.js';

export const MAX_BODY_BYTES = 16_384;
export const MCP_PATHS = new Set(['/mcp', '/api/mcp']);

export interface HandlerOptions {
  engine: SearchEngine;
  allowedOrigins: string[]; // exact origins such as https://www.example.com, or '*'
  rateLimit?: RateLimit;
  policy?: GuardPolicy;
  // The one header that holds the visitor's address, set by something the client cannot control: Cloudflare sets
  // cf-connecting-ip, and the Node adapter writes the socket address into it unless told to trust a proxy's header.
  // No other header (and never the client-supplied left end of X-Forwarded-For) is read.
  addressHeader?: string;
}

// Each entry as a browser sends it in Origin: scheme://host[:port], lower case, default port dropped. An entry that
// is not a URL stops the server at start, instead of silently refusing every visitor.
export function parseOrigins(value: string | undefined): string[] {
  return (value ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    if (s === '*') return s;
    let url: URL;
    try {
      url = new URL(s);
    } catch {
      throw new Error(`ALLOWED_ORIGIN: "${s}" is not an origin such as https://www.example.com`);
    }
    if (url.origin === 'null') throw new Error(`ALLOWED_ORIGIN: "${s}" has no origin`);
    return url.origin;
  });
}

// Read the request body ourselves (it is small and capped) so that JSON-RPC batches can be refused. One rate-limit
// token buys one message: a batch of 100 tools/call would otherwise cost the same as one. Batching was removed from
// MCP in the 2025-06-18 revision, so no current client sends one.
async function readBody(request: Request): Promise<{ ok: true; body: unknown } | { ok: false; status: number; message: string }> {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY_BYTES) return { ok: false, status: 413, message: 'Request body too large' };
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return { ok: false, status: 413, message: 'Request body too large' };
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
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(all));
  } catch {
    return { ok: false, status: 400, message: 'Parse error' };
  }
  if (Array.isArray(body)) return { ok: false, status: 400, message: 'Batch requests are not supported' };
  return { ok: true, body };
}

const rpcError = (status: number, message: string, headers: Record<string, string>) => new Response(
  JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: message === 'Parse error' ? -32700 : status >= 500 ? -32603 : -32600, message } }),
  { status, headers: { ...headers, 'content-type': 'application/json' } },
);

function corsHeaders(origin: string): Record<string, string> {
  return {
    'access-control-allow-origin': origin,
    'access-control-expose-headers': 'mcp-session-id, mcp-protocol-version',
    vary: 'Origin',
  };
}

function withHeaders(response: Response, extra: Record<string, string>): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(extra)) headers.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function createHandler(options: HandlerOptions): (request: Request) => Promise<Response> {
  const limiter = options.rateLimit ?? createRateLimit({ limit: 60, windowMs: 60_000 });
  const addressHeader = options.addressHeader ?? 'cf-connecting-ip';
  const ownOrigin = new URL(options.engine.index.site).origin;
  const allowed = (origin: string) => options.allowedOrigins.includes('*')
    || options.allowedOrigins.includes(origin)
    || origin === ownOrigin;

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get('origin');
    const cors: Record<string, string> = origin && allowed(origin) ? corsHeaders(origin) : { vary: 'Origin' };

    if (!MCP_PATHS.has(url.pathname)) {
      if (url.pathname === '/' || url.pathname === '/health') {
        const { index } = options.engine;
        return Response.json({ name: 'sitemap-mcp', site: index.site, pages: index.pages.length,
          passages: index.passages.length, builtAt: index.builtAt, mcp: '/mcp' });
      }
      return new Response('Not found', { status: 404 });
    }

    // Requests from a browser on an origin that is not allowed never reach the tools. (The request's own origin is
    // not trusted here: on Node it comes from the Host header, which a DNS-rebinding page controls.)
    if (origin && !allowed(origin)) {
      return new Response('Origin not allowed', { status: 403 });
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': request.headers.get('access-control-request-headers')
            ?? 'content-type, accept, mcp-protocol-version, mcp-session-id',
          'access-control-max-age': '600',
        },
      });
    }

    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'Method not allowed' }), {
        status: 405,
        headers: { ...cors, allow: 'POST, OPTIONS', 'content-type': 'application/json' },
      });
    }

    const address = request.headers.get(addressHeader)?.trim() || 'unknown';
    const verdict = limiter.take(address);
    if (!verdict.ok) {
      return new Response(JSON.stringify({ error: 'Too many requests' }), {
        status: 429,
        headers: { ...cors, 'retry-after': String(verdict.retryAfterSeconds), 'content-type': 'application/json' },
      });
    }

    const read = await readBody(request);
    if (!read.ok) return rpcError(read.status, read.message, cors);

    try {
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        maxRequestBodySize: MAX_BODY_BYTES,
      });
      const server = createMcpServer(options.engine, options.policy);
      await server.connect(transport);
      const response = await transport.handleRequest(request, { parsedBody: read.body });
      return withHeaders(response, { ...cors, 'x-accel-buffering': 'no' });
    } catch (error) {
      console.error(error);
      // Still with CORS headers, so the chat sees a readable error instead of an opaque failure.
      return rpcError(500, 'Internal error', cors);
    }
  };
}
