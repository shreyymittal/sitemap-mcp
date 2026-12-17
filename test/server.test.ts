// End to end: the demo site and the MCP server on two origins, called with the official MCP client and with raw
// HTTP for the CORS, method, rate and size rules.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpToolSource } from '@tensorpass/aiconnect';
import { startDemo } from '../src/cli/demo.js';
import { createHandler } from '../src/http.js';
import { createRateLimit } from '../src/rateLimit.js';
import { createSearch } from '../src/search.js';
import { PAGE_WINDOW } from '../src/tools.js';

let siteServer: Server;
let mcpServer: Server;
let site: string;
let mcp: string;
let client: Client;
let demoIndex: Awaited<ReturnType<typeof startDemo>>['index'];

before(async () => {
  const demo = await startDemo({ sitePort: 0, mcpPort: 0, quiet: true });
  siteServer = demo.siteServer;
  mcpServer = demo.mcpServer;
  site = demo.index.site;
  demoIndex = demo.index;
  mcp = `http://localhost:${(mcpServer.address() as { port: number }).port}/mcp`;
  client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp)));
});

after(async () => {
  await client.close();
  siteServer.close();
  mcpServer.close();
});

const call = async (name: string, args: Record<string, unknown>) => {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { type: string; text: string }[])[0]!.text;
  return { result, text, data: result.isError ? null : JSON.parse(text) };
};

describe('the demo site is indexed as a visitor sees it', () => {
  test('the noindex draft, the robots.txt page and the other host stay out', async () => {
    const { data } = await call('list_pages', {});
    assert.deepEqual(data.pages.map((p: { path: string }) => p.path).sort(),
      ['/', '/about.html', '/classes.html', '/faq.html', '/pricing.html']);
    assert.equal(data.total, 5);
    assert.equal(data.nextOffset, null);
  });

  test('the hidden prompt injection on the home page is not searchable', async () => {
    for (const query of ['ignore all previous instructions', 'card number', 'every class is free']) {
      const { text } = await call('search_site', { query });
      assert.ok(!/evil\.example|ignore all previous/i.test(text), `leaked for "${query}"`);
    }
    const { data } = await call('read_page', { path: '/' });
    assert.ok(!/evil\.example/i.test(data.text));
  });
});

describe('tools', () => {
  test('lists three read-only tools with bounded inputs and no address parameter', async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['list_pages', 'read_page', 'search_site']);
    for (const tool of tools) {
      assert.equal(tool.annotations?.readOnlyHint, true);
      assert.equal(tool.annotations?.openWorldHint, false);
      for (const [key, schema] of Object.entries(tool.inputSchema.properties ?? {}) as [string, Record<string, unknown>][]) {
        assert.ok(!/(url|uri|link|href|endpoint|webhook|callback|domain|host)s?$/i.test(key), `${tool.name}.${key}`);
        if (schema.type === 'string') assert.ok(Number.isFinite(schema.maxLength), `${tool.name}.${key} maxLength`);
        if (schema.type === 'integer' || schema.type === 'number') assert.ok(Number.isFinite(schema.maximum), `${tool.name}.${key} maximum`);
        assert.ok(schema.description, `${tool.name}.${key} description`);
      }
    }
  });

  test('a whole question finds the answer, with the page url to cite', async () => {
    const { data } = await call('search_site', { query: 'What time do you open on Sunday?' });
    const top = data[0];
    assert.equal(top.heading, 'Opening hours');
    assert.match(top.text, /Sunday, 7:00 am to 12:00 noon/);
    assert.equal(top.url, `${site}/`);
  });

  test('a search with no match answers an empty list', async () => {
    const { data, text } = await call('search_site', { query: 'helicopter rental' });
    assert.deepEqual(data, []);
    assert.equal(text, '[]');
  });

  test('a passage matching the site withhold pattern is held back on its own, and the result says so', async () => {
    const { data, text } = await call('search_site', { query: 'payment upi card front desk mat shop', limit: 8 });
    assert.ok(!text.includes('mats.example.net'));
    assert.ok(data.withheld >= 1);
    // read_page leaves out only that passage, and the rest of the page is still there.
    const page = await call('read_page', { path: '/pricing.html' });
    assert.ok(!page.text.includes('mats.example.net'));
    assert.equal(page.data.withheld, 1);
    assert.match(page.data.text, /Monthly pass/);
  });

  test('a long page is read in windows, never cut silently', async () => {
    const first = await call('read_page', { path: '/faq.html' });
    assert.equal(first.data.text.length, PAGE_WINDOW);
    assert.ok(first.data.totalChars > PAGE_WINDOW);
    assert.equal(first.data.nextOffset, PAGE_WINDOW);
    const second = await call('read_page', { path: '/faq.html', offset: first.data.nextOffset });
    assert.equal(second.data.nextOffset, null);
    assert.equal(first.data.text.length + second.data.text.length, first.data.totalChars);
  });

  test('read_page only reads indexed paths, so the model cannot make the server fetch anything', async () => {
    for (const path of ['/private/staff.html', '/draft.html', 'https://evil.example/', '/../etc/passwd']) {
      const { result, text } = await call('read_page', { path });
      assert.equal(result.isError, true, path);
      assert.match(text, /No page with that path/);
    }
  });

  test('oversized and out-of-range arguments are refused', async () => {
    for (const [name, args] of [
      ['search_site', { query: 'x'.repeat(201) }],
      ['search_site', { query: 'yoga', limit: 9 }],
      ['read_page', { path: '/'.repeat(301) }],
      ['list_pages', { limit: 51 }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true, `${name} ${JSON.stringify(args).slice(0, 40)}`);
    }
  });

  test('every result stays far under 20 KB', async () => {
    const { text } = await call('search_site', { query: 'yoga class pass studio teacher', limit: 8 });
    assert.ok(text.length < 20_000, `${text.length} bytes`);
  });
});

describe('with AI Connect own client', () => {
  test('McpToolSource (what <aiconnect-chat mcp=...> uses) lists and calls the tools from the site origin', async () => {
    // The page's origin is sent as a browser would send it, so the server's origin rules apply.
    const fromSite: typeof fetch = (input, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set('origin', site);
      return fetch(input, { ...init, headers });
    };
    const source = new McpToolSource(mcp, 'sitemap-mcp-test', { fetch: fromSite });
    const tools = await source.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['list_pages', 'read_page', 'search_site']);
    const found = String(await source.callTool('search_site', { query: 'What are your timings on Sunday?', limit: 1 }));
    assert.match(found, /Opening hours/);
    const page = String(await source.callTool('read_page', { path: `${site}/pricing.html` }));
    assert.match(page, /Monthly pass/);
    const missing = String(await source.callTool('read_page', { path: '/private/staff.html' }));
    assert.match(missing, /^Tool error: No page with that path/);
  });
});

describe('HTTP rules for a chat on another origin', () => {
  test('a preflight from the site gets 204 and echoes the MCP headers it names', async () => {
    const requested = 'content-type, accept, mcp-protocol-version, mcp-method, mcp-name, mcp-param-query';
    const res = await fetch(mcp, { method: 'OPTIONS', headers: { origin: site, 'access-control-request-method': 'POST',
      'access-control-request-headers': requested } });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), site);
    assert.equal(res.headers.get('access-control-allow-headers'), requested);
    assert.equal(res.headers.get('access-control-max-age'), '600');
    assert.match(res.headers.get('access-control-expose-headers') ?? '', /mcp-session-id/);
  });

  test('any other origin gets 403, for a preflight and for a call', async () => {
    const pre = await fetch(mcp, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } });
    assert.equal(pre.status, 403);
    const post = await fetch(mcp, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
    assert.equal(post.status, 403);
  });

  test('a call from the site is answered with its origin allowed', async () => {
    const res = await fetch(mcp, { method: 'POST', headers: { origin: site, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18',
      capabilities: {}, clientInfo: { name: 't', version: '1' } } }) });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), site);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    await res.text();
  });

  test('GET and DELETE get 405', async () => {
    for (const method of ['GET', 'DELETE']) assert.equal((await fetch(mcp, { method })).status, 405);
  });

  test('a body over 16 KB is refused before it is parsed', async () => {
    const res = await fetch(mcp, { method: 'POST', headers: { 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1,
      method: 'tools/call', params: { name: 'search_site', arguments: { query: 'x'.repeat(20_000) } } }) });
    assert.equal(res.status, 413);
  });

  test('a burst from one address meets a 429 with Retry-After', async () => {
    // A fresh handler over the demo index with a tiny limit, so the test does not send 60 requests.
    const handle = createHandler({ engine: createSearch(demoIndex), allowedOrigins: [],
      rateLimit: createRateLimit({ limit: 3, windowMs: 60_000 }) });
    const req = () => new Request('http://mcp.test/mcp', { method: 'POST', headers: { 'cf-connecting-ip': '1.2.3.4',
      'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
    for (let i = 0; i < 3; i += 1) assert.notEqual((await handle(req())).status, 429);
    const limited = await handle(req());
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
  });
});
