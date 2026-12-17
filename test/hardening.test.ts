// One test per audit finding fixed in 0.2.0 (see the audit report). Each asserts the correct outcome, so it fails on
// the code before the fix.

import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import test from 'node:test';
import { extractPage } from '../src/extract.js';
import { createHandler, parseOrigins } from '../src/http.js';
import { startServer } from '../src/node.js';
import { createRateLimit } from '../src/rateLimit.js';
import { buildIndex, createSearch, type SiteIndex } from '../src/search.js';
import { createPolicy, RESULT_BYTES } from '../src/tools.js';

const SITE = 'https://shop.example';
const page = (path: string, html: string) => ({ path, page: extractPage(html) });
const filler = (n: number) => Array.from({ length: n }, (_, i) => `w${i % 10}`).join(' ');

const index: SiteIndex = buildIndex(SITE, [
  page('/projectzephyr-status', '<head><title>Partners of ProjectZephyr</title>'
    + '<meta name="description" content="Run on ProjectZephyr, our internal system"></head>'
    + '<main><h2>Partners</h2><p>Our partners and suppliers.</p></main>'),
  page('/refunds', '<head><title>Refunds</title></head><main><h2>Refunds</h2><p>Refunds take 5 days. Partners can help.</p></main>'),
  // Ranks above /refunds for "refunds", so a filter applied after the limit would return nothing allowed.
  page('/secretco', '<head><title>Refunds help</title></head><main><h2>Refunds</h2><p>Refunds, refunds: SecretCo.</p></main>'),
  // A phrase that the passage splitter puts across two passages (no sentence ends, so it cuts at a space).
  page('/long', `<head><title>Long</title></head><main><h2>Long</h2><p>${filler(229)} internal booking backend ${filler(40)}</p></main>`),
]);
const policy = createPolicy(SITE, {
  WITHHOLD_PATTERNS: 'ProjectZephyr,internal\\s+booking\\s+backend',
  DENY_PATTERNS: 'SecretCo',
});

async function rpc(handle: (r: Request) => Promise<Response>, body: unknown, headers: Record<string, string> = {}) {
  const res = await handle(new Request(`${SITE.replace('https://shop.example', 'https://mcp.example')}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'cf-connecting-ip': '1.1.1.1',
      'mcp-protocol-version': '2025-06-18', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
  const raw = await res.text();
  const data = raw.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
  return { status: res.status, raw, data };
}

const handler = () => createHandler({ engine: createSearch(index), allowedOrigins: [], policy,
  rateLimit: createRateLimit({ limit: 10_000, windowMs: 60_000 }) });
const callTool = async (handle: (r: Request) => Promise<Response>, name: string, args: Record<string, unknown>) => {
  const { data } = await rpc(handle, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const result = data[0].result;
  return { isError: Boolean(result.isError), text: result.content[0].text as string };
};

test('H1: a withheld name never leaves through a title, description, path or url', async () => {
  const handle = handler();
  const outputs = [
    await callTool(handle, 'search_site', { query: 'partners suppliers', limit: 8 }),
    await callTool(handle, 'list_pages', {}),
    await callTool(handle, 'read_page', { path: '/projectzephyr-status' }),
  ];
  for (const out of outputs) assert.ok(!/zephyr/i.test(out.text), out.text.slice(0, 200));
  const search = JSON.parse(outputs[0]!.text);
  assert.ok(search.withheld >= 1, 'the held-back page is counted');
  assert.equal(outputs[2]!.isError, true);
});

test('M7: a withheld phrase split across two passages is not put back together by read_page', async () => {
  const handle = handler();
  const out = await callTool(handle, 'read_page', { path: '/long' });
  assert.ok(!/internal\s+booking\s+backend/.test(out.text));
  assert.equal(out.isError, true);
});

test('M8: passages a policy holds back do not take the place of allowed ones', async () => {
  const handle = handler();
  const out = await callTool(handle, 'search_site', { query: 'refunds', limit: 1 });
  const data = JSON.parse(out.text);
  const results = Array.isArray(data) ? data : data.results;
  assert.equal(results.length, 1);
  assert.equal(results[0].path, '/refunds');
  assert.ok(!out.text.includes('SecretCo'));
});

test('M9: every tool result stays within the byte budget, even in a script that takes 3 bytes a character', async () => {
  const cjk = (n: number) => '営業時間料金予約'.repeat(Math.ceil(n / 8)).slice(0, n);
  const big = buildIndex(SITE, Array.from({ length: 60 }, (_, i) => page(`/p${i}`,
    `<head><title>${cjk(400)}</title><meta name="description" content="${cjk(400)}"></head>`
    + `<main><h2>${cjk(400)}</h2><p>${cjk(9000)}</p></main>`)));
  const handle = createHandler({ engine: createSearch(big), allowedOrigins: [], policy: createPolicy(SITE),
    rateLimit: createRateLimit({ limit: 10_000, windowMs: 60_000 }) });
  const bytes = (s: string) => new TextEncoder().encode(s).length;
  const search = await callTool(handle, 'search_site', { query: '営業時間', limit: 8 });
  const read = await callTool(handle, 'read_page', { path: '/p1' });
  const list = await callTool(handle, 'list_pages', { limit: 50 });
  for (const out of [search, read, list]) assert.ok(bytes(out.text) <= RESULT_BYTES, `${bytes(out.text)} bytes`);
  const window = JSON.parse(read.text);
  assert.ok(window.nextOffset > 0, 'the rest of the page is one call away');
  const listed = JSON.parse(list.text);
  assert.equal(listed.nextOffset, listed.pages.length, 'list_pages continues where it stopped');
});

test('M3: a JSON-RPC batch is refused, so one request is one call', async () => {
  const handle = handler();
  const batch = Array.from({ length: 50 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'tools/call',
    params: { name: 'search_site', arguments: { query: 'refunds' } } }));
  const res = await rpc(handle, batch);
  assert.equal(res.status, 400);
  assert.match(res.raw, /Batch requests are not supported/);
  const single = await rpc(handle, batch[0]);
  assert.equal(single.status, 200);
  assert.equal(single.data.length, 1);
});

test('M3: a body that is not JSON gets a parse error, and an oversized one 413', async () => {
  const handle = handler();
  assert.equal((await rpc(handle, '{nope')).status, 400);
  assert.equal((await rpc(handle, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { x: 'y'.repeat(20_000) } }))).status, 413);
});

function nodePost(port: number, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end('{"jsonrpc":"2.0","id":1,"method":"ping"}');
  });
}

test('M4: on Node, address headers sent by the client are ignored (with and without a trusted proxy header)', async () => {
  for (const proxyAddressHeader of [undefined, 'x-forwarded-for']) {
    const server = await startServer({ index, port: 0, allowedOrigins: [], proxyAddressHeader,
      rateLimit: createRateLimit({ limit: 3, windowMs: 60_000 }) });
    const port = (server.address() as { port: number }).port;
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      // A fresh fake address each time: left of what a real proxy appends (here the proxy is absent, so the
      // right-most entry is constant).
      statuses.push(await nodePost(port, { 'cf-connecting-ip': `9.9.9.${i}`, 'x-forwarded-for': `8.8.8.${i}, 7.7.7.7` }));
    }
    server.close();
    assert.deepEqual(statuses.slice(3), [429, 429, 429], `proxy header: ${proxyAddressHeader}`);
  }
});

test('L1: a DNS-rebinding page (Origin equal to its own Host) still gets 403', async () => {
  const handle = createHandler({ engine: createSearch(index), allowedOrigins: [SITE] });
  const res = await handle(new Request('http://evil.test:8787/mcp', { method: 'POST',
    headers: { origin: 'http://evil.test:8787', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' }));
  assert.equal(res.status, 403);
});

test('L2: ALLOWED_ORIGIN entries are normalised as browsers send Origin, and nonsense fails at start', () => {
  assert.deepEqual(parseOrigins('https://WWW.Shop.com:443/, http://a.test/path , *'), ['https://www.shop.com', 'http://a.test', '*']);
  assert.throws(() => parseOrigins('www.shop.com'), /not an origin/);
});

test('every MCP response varies on Origin', async () => {
  const handle = handler();
  const res = await handle(new Request('https://mcp.example/mcp', { method: 'POST', headers: {
    'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
  body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' }));
  assert.equal(res.headers.get('vary'), 'Origin');
  await res.text();
});
