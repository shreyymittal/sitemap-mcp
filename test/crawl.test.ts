import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { crawlSite, decodeXml, parseRobots, robotsAllows } from '../src/crawl.js';

test('robots.txt: longest rule wins, Allow wins a tie, wildcards and a trailing $ work', () => {
  const robots = parseRobots(`User-agent: googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /private/\nAllow: /private/open\n`
    + 'Disallow: /*.pdf$\nSitemap: https://a.example/sitemap.xml\n');
  assert.deepEqual(robots.sitemaps, ['https://a.example/sitemap.xml']);
  assert.equal(robotsAllows(robots, '/'), true);
  assert.equal(robotsAllows(robots, '/private/x'), false);
  assert.equal(robotsAllows(robots, '/private/open/page'), true);
  assert.equal(robotsAllows(robots, '/files/a.pdf'), false);
  assert.equal(robotsAllows(robots, '/files/a.pdf.html'), true);
});

test('robots.txt (RFC 9309): groups for the same agent merge, $ mid-rule is literal, queries and %-encoding match', () => {
  const merged = parseRobots('User-agent: sitemap-mcp\nDisallow: /a\n\nUser-agent: other\nDisallow: /\n\nUser-agent: sitemap-mcp\nDisallow: /b\n');
  assert.equal(robotsAllows(merged, '/a'), false);
  assert.equal(robotsAllows(merged, '/b'), false);
  assert.equal(robotsAllows(merged, '/c'), true);
  const rules = parseRobots('User-agent: *\nDisallow: /a$b\nDisallow: /*?\nDisallow: /café\n');
  assert.equal(robotsAllows(rules, '/a$b'), false);
  assert.equal(robotsAllows(rules, '/p?x=1'), false);
  assert.equal(robotsAllows(rules, '/p'), true);
  assert.equal(robotsAllows(rules, '/caf%C3%A9'), false);
  assert.equal(robotsAllows(rules, '/caf%c3%a9/menu'), false);
});

test('decodeXml decodes each entity once, including numeric ones', () => {
  assert.equal(decodeXml('a&amp;lt;b &#38; &#x26; &quot;'), 'a&lt;b & & "');
});

interface FakeFile {
  body?: string | Uint8Array;
  type?: string;
  status?: number;
  headers?: Record<string, string>;
}

// A tiny fake web served by a fetch function, so the crawler is tested without a network.
function fakeWeb(files: Record<string, string | FakeFile>) {
  const requested: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    requested.push(url);
    const file = files[url];
    if (file === undefined) return new Response('nope', { status: 404 });
    const f: FakeFile = typeof file === 'string' ? { body: file } : file;
    const headers: Record<string, string> = { ...f.headers };
    if (f.type !== '') headers['content-type'] = f.type ?? 'text/html';
    // A string body would get an automatic text/plain type, so a file with no type is sent as bytes.
    const body = f.type === '' && typeof f.body === 'string' ? new TextEncoder().encode(f.body) : f.body;
    return new Response(f.status && f.status >= 300 && f.status < 400 ? null : (body as BodyInit), { status: f.status ?? 200, headers });
  };
  return { fetchImpl, requested };
}

const html = (title: string, text: string) => `<title>${title}</title><main><p>${text}</p></main>`;
const urlset = (urls: string[]) => ({ type: 'application/xml', body: `<urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>` });

test('a sitemap index that lists itself, or nests deeper than three levels, does not loop', async () => {
  const s = 'https://a.example';
  const web = fakeWeb({
    [`${s}/sitemap.xml`]: `<sitemapindex><sitemap><loc>${s}/sitemap.xml</loc></sitemap><sitemap><loc>${s}/s1.xml</loc></sitemap></sitemapindex>`,
    [`${s}/s1.xml`]: `<sitemapindex><sitemap><loc>${s}/s2.xml</loc></sitemap></sitemapindex>`,
    [`${s}/s2.xml`]: `<sitemapindex><sitemap><loc>${s}/s3.xml</loc></sitemap></sitemapindex>`,
    [`${s}/s3.xml`]: `<sitemapindex><sitemap><loc>${s}/s4.xml</loc></sitemap></sitemapindex>`,
    [`${s}/s4.xml`]: `<urlset><url><loc>${s}/deep</loc></url></urlset>`,
  });
  const result = await crawlSite({ site: s, fetchImpl: web.fetchImpl });
  assert.equal(web.requested.filter((u) => u === `${s}/sitemap.xml`).length, 1);
  assert.ok(!web.requested.includes(`${s}/s4.xml`), 'stopped below the depth limit');
  assert.deepEqual(result.pages, []);
});

test('skips other origins, excluded paths, robots.txt, noindex (meta, header, "none"), non-HTML and oversized pages', async () => {
  const s = 'https://b.example';
  const big = `<main><p>${'x'.repeat(5000)}</p></main>`;
  const web = fakeWeb({
    [`${s}/robots.txt`]: { body: 'User-agent: *\nDisallow: /private', type: 'text/plain' },
    [`${s}/sitemap.xml`]: urlset([...['/', '/a', '/private/x', '/account/me', '/draft', '/hdr', '/none', '/file.pdf',
      '/notype', '/big'].map((p) => `${s}${p}`), 'https://evil.example/x', 'http://b.example/downgrade', 'https://b.example:8443/port']),
    [`${s}/`]: html('Home', 'Welcome'),
    [`${s}/a`]: html('A', 'Page A'),
    [`${s}/private/x`]: html('P', 'secret'),
    [`${s}/account/me`]: html('Me', 'account'),
    [`${s}/draft`]: '<head><meta name="robots" content="noindex"></head><main><p>draft</p></main>',
    [`${s}/hdr`]: { body: html('H', 'header noindex'), headers: { 'x-robots-tag': 'noindex' } },
    [`${s}/none`]: { body: html('N', 'none'), headers: { 'x-robots-tag': 'none' } },
    [`${s}/file.pdf`]: { body: '%PDF', type: 'application/pdf' },
    [`${s}/notype`]: { body: html('T', 'no content type'), type: '' },
    [`${s}/big`]: big,
  });
  const result = await crawlSite({ site: s, fetchImpl: web.fetchImpl, exclude: ['/account'], maxBytes: 4000 });
  assert.deepEqual(result.pages.map((p) => p.path), ['/', '/a']);
  const reasons = Object.fromEntries(result.skipped.map((x) => [x.url.replace(s, ''), x.reason]));
  assert.equal(reasons['/private/x'], 'robots.txt');
  assert.equal(reasons['/account/me'], 'excluded');
  assert.equal(reasons['/draft'], 'noindex');
  assert.equal(reasons['/hdr'], 'noindex header');
  assert.equal(reasons['/none'], 'noindex header');
  assert.match(reasons['/file.pdf']!, /not HTML/);
  assert.match(reasons['/notype']!, /not HTML \(no content-type\)/);
  assert.match(reasons['/big']!, /larger than 4000 bytes/);
  for (const other of ['https://evil.example/x', 'http://b.example/downgrade', 'https://b.example:8443/port']) {
    assert.equal(result.skipped.find((x) => x.url === other)?.reason, 'another origin', other);
    assert.ok(!web.requested.includes(other), `never fetched ${other}`);
  }
});

test('a redirect to another origin is refused, and its target is never fetched or indexed', async () => {
  const s = 'https://c.example';
  const web = fakeWeb({
    [`${s}/sitemap.xml`]: urlset([`${s}/a`, `${s}/moved`, `${s}/loop`]),
    [`${s}/a`]: { status: 302, headers: { location: 'http://127.0.0.1:9/secret' } },
    'http://127.0.0.1:9/secret': html('Secret', 'INTERNAL SECRET admin token'),
    [`${s}/moved`]: { status: 301, headers: { location: '/new-home' } },
    [`${s}/new-home`]: html('New home', 'Moved here'),
    [`${s}/loop`]: { status: 302, headers: { location: '/loop' } },
  });
  const result = await crawlSite({ site: s, fetchImpl: web.fetchImpl });
  assert.ok(!web.requested.includes('http://127.0.0.1:9/secret'));
  assert.ok(!JSON.stringify(result.pages).includes('INTERNAL SECRET'));
  assert.match(result.skipped.find((x) => x.url === `${s}/a`)!.reason, /leaves the site's origin/);
  assert.match(result.skipped.find((x) => x.url === `${s}/loop`)!.reason, /more than 5 redirects/);
  assert.deepEqual(result.pages.map((p) => [p.path, p.page.title]), [['/moved', 'New home']]);
});

test('sitemaps on another origin (from robots.txt or a sitemap index) are never fetched', async () => {
  const s = 'https://d.example';
  const web = fakeWeb({
    [`${s}/robots.txt`]: { type: 'text/plain', body: `Sitemap: http://127.0.0.1:9/internal.xml\nSitemap: ${s}/index.xml` },
    [`${s}/index.xml`]: { type: 'application/xml', body: `<sitemapindex><sitemap><loc>http://10.0.0.5/x.xml</loc></sitemap><sitemap><loc>${s}/pages.xml</loc></sitemap></sitemapindex>` },
    [`${s}/pages.xml`]: urlset([`${s}/ok`]),
    [`${s}/ok`]: html('Ok', 'fine'),
  });
  const result = await crawlSite({ site: s, fetchImpl: web.fetchImpl });
  assert.ok(!web.requested.some((u) => u.includes('127.0.0.1') || u.includes('10.0.0.5')));
  assert.deepEqual(result.pages.map((p) => p.path), ['/ok']);
});

test('gzipped sitemaps, namespace prefixes and declared charsets are read', async () => {
  const s = 'https://e.example';
  const gz = gzipSync(Buffer.from(`<sm:urlset><sm:url><sm:loc>${s}/latin</sm:loc></sm:url></sm:urlset>`));
  const latin1 = new Uint8Array([...Buffer.from('<main><p>Caf'), 0xe9, ...Buffer.from(' au lait</p></main>')]);
  const web = fakeWeb({
    [`${s}/sitemap.xml`]: { type: 'application/xml', body: `<sitemapindex><sitemap><loc>${s}/s.xml.gz</loc></sitemap></sitemapindex>` },
    [`${s}/s.xml.gz`]: { type: 'application/gzip', body: new Uint8Array(gz) },
    [`${s}/latin`]: { type: 'text/html; charset=windows-1252', body: latin1 },
  });
  const result = await crawlSite({ site: s, fetchImpl: web.fetchImpl });
  assert.equal(result.pages[0]?.page.sections[0]?.text, 'Café au lait');
});

test('robots.txt answering 5xx means nothing is crawled', async () => {
  const s = 'https://f.example';
  const web = fakeWeb({ [`${s}/robots.txt`]: { status: 503, body: 'down' }, [`${s}/sitemap.xml`]: urlset([`${s}/a`]), [`${s}/a`]: html('A', 'a') });
  const result = await crawlSite({ site: s, fetchImpl: web.fetchImpl });
  assert.deepEqual(result.pages, []);
  assert.match(result.skipped[0]!.reason, /5xx/);
});

test('maxPages counts pages that will be fetched, not URLs that are skipped', async () => {
  const s = 'https://g.example';
  const urls = [...Array.from({ length: 20 }, (_, i) => `https://other.example/p${i}`), ...Array.from({ length: 30 }, (_, i) => `${s}/p${i}`)];
  const files: Record<string, string | FakeFile> = { [`${s}/sitemap.xml`]: urlset(urls) };
  for (let i = 0; i < 30; i += 1) files[`${s}/p${i}`] = html(`P${i}`, `page ${i}`);
  const result = await crawlSite({ site: s, fetchImpl: fakeWeb(files).fetchImpl, maxPages: 10 });
  assert.equal(result.pages.length, 10);
});

test('the stored path keeps its trailing slash and is decoded; query-string variants are one page', async () => {
  const s = 'https://h.example';
  const web = fakeWeb({
    [`${s}/sitemap.xml`]: urlset([`${s}/about/`, `${s}/caf%C3%A9`, `${s}/p?lang=en`, `${s}/p?lang=fr`]),
    [`${s}/about/`]: html('About', 'about'),
    [`${s}/caf%C3%A9`]: html('Café', 'coffee'),
    [`${s}/p?lang=en`]: html('P', 'english'),
    [`${s}/p?lang=fr`]: html('P', 'french'),
  });
  const result = await crawlSite({ site: s, fetchImpl: web.fetchImpl, concurrency: 1 });
  assert.deepEqual(result.pages.map((p) => p.path), ['/about/', '/café', '/p']);
  assert.match(result.skipped.find((x) => x.url === `${s}/p?lang=fr`)!.reason, /same path/);
});
