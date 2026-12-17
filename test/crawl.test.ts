import assert from 'node:assert/strict';
import test from 'node:test';
import { crawlSite, parseRobots, robotsAllows } from '../src/crawl.js';

test('robots.txt: longest rule wins, Allow wins a tie, wildcards and $ work', () => {
  const robots = parseRobots(`User-agent: googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /private/\nAllow: /private/open\n`
    + 'Disallow: /*.pdf$\nSitemap: https://a.example/sitemap.xml\n');
  assert.deepEqual(robots.sitemaps, ['https://a.example/sitemap.xml']);
  assert.equal(robotsAllows(robots, '/'), true);
  assert.equal(robotsAllows(robots, '/private/x'), false);
  assert.equal(robotsAllows(robots, '/private/open/page'), true);
  assert.equal(robotsAllows(robots, '/files/a.pdf'), false);
  assert.equal(robotsAllows(robots, '/files/a.pdf.html'), true);
});

// A tiny fake site served by a fetch function, so the crawler is tested without a network.
function fakeSite(files: Record<string, string | { body: string; type?: string; headers?: Record<string, string> }>) {
  const requested: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    requested.push(url);
    const file = files[url];
    if (file === undefined) return new Response('nope', { status: 404 });
    const f = typeof file === 'string' ? { body: file } : file;
    return new Response(f.body, { headers: { 'content-type': f.type ?? 'text/html', ...f.headers } });
  };
  return { fetchImpl, requested };
}

const html = (title: string, text: string) => `<title>${title}</title><main><p>${text}</p></main>`;

test('a sitemap index that lists itself, or nests deeper than three levels, does not loop', async () => {
  const s = 'https://a.example';
  const site = fakeSite({
    [`${s}/sitemap.xml`]: `<sitemapindex><sitemap><loc>${s}/sitemap.xml</loc></sitemap><sitemap><loc>${s}/s1.xml</loc></sitemap></sitemapindex>`,
    [`${s}/s1.xml`]: `<sitemapindex><sitemap><loc>${s}/s2.xml</loc></sitemap></sitemapindex>`,
    [`${s}/s2.xml`]: `<sitemapindex><sitemap><loc>${s}/s3.xml</loc></sitemap></sitemapindex>`,
    [`${s}/s3.xml`]: `<sitemapindex><sitemap><loc>${s}/s4.xml</loc></sitemap></sitemapindex>`,
    [`${s}/s4.xml`]: `<urlset><url><loc>${s}/deep</loc></url></urlset>`,
  });
  const result = await crawlSite({ site: s, fetchImpl: site.fetchImpl });
  assert.equal(site.requested.filter((u) => u === `${s}/sitemap.xml`).length, 1);
  assert.ok(!site.requested.includes(`${s}/s4.xml`), 'stopped below the depth limit');
  assert.deepEqual(result.pages, []);
});

test('skips other hosts, excluded paths, robots.txt, noindex (meta and header), non-HTML and oversized pages', async () => {
  const s = 'https://b.example';
  const big = `<main><p>${'x'.repeat(5000)}</p></main>`;
  const site = fakeSite({
    [`${s}/robots.txt`]: { body: 'User-agent: *\nDisallow: /private', type: 'text/plain' },
    [`${s}/sitemap.xml`]: { type: 'application/xml', body: `<urlset>${['/', '/a', '/private/x', '/account/me', '/draft',
      '/hdr', '/file.pdf', '/big'].map((p) => `<url><loc>${s}${p}</loc></url>`).join('')}<url><loc>https://evil.example/x</loc></url></urlset>` },
    [`${s}/`]: html('Home', 'Welcome'),
    [`${s}/a`]: html('A', 'Page A'),
    [`${s}/private/x`]: html('P', 'secret'),
    [`${s}/account/me`]: html('Me', 'account'),
    [`${s}/draft`]: '<meta name="robots" content="noindex"><main><p>draft</p></main>',
    [`${s}/hdr`]: { body: html('H', 'header noindex'), headers: { 'x-robots-tag': 'noindex' } },
    [`${s}/file.pdf`]: { body: '%PDF', type: 'application/pdf' },
    [`${s}/big`]: big,
  });
  const result = await crawlSite({ site: s, fetchImpl: site.fetchImpl, exclude: ['/account'], maxBytes: 4000 });
  assert.deepEqual(result.pages.map((p) => p.path), ['/', '/a']);
  const reasons = Object.fromEntries(result.skipped.map((x) => [new URL(x.url).pathname, x.reason]));
  assert.equal(reasons['/private/x'], 'robots.txt');
  assert.equal(reasons['/account/me'], 'excluded');
  assert.equal(reasons['/draft'], 'noindex');
  assert.equal(reasons['/hdr'], 'noindex header');
  assert.match(reasons['/file.pdf']!, /not HTML/);
  assert.match(reasons['/big']!, /larger than 4000 bytes/);
  assert.equal(result.skipped.find((x) => x.url.startsWith('https://evil.example'))?.reason, 'another host');
  assert.ok(!site.requested.some((u) => u.startsWith('https://evil.example')), 'never fetched the other host');
});

test('maxPages caps the crawl', async () => {
  const s = 'https://c.example';
  const files: Record<string, string> = {
    [`${s}/sitemap.xml`]: `<urlset>${Array.from({ length: 30 }, (_, i) => `<url><loc>${s}/p${i}</loc></url>`).join('')}</urlset>`,
  };
  for (let i = 0; i < 30; i += 1) files[`${s}/p${i}`] = html(`P${i}`, `page ${i}`);
  const result = await crawlSite({ site: s, fetchImpl: fakeSite(files).fetchImpl, maxPages: 10 });
  assert.equal(result.pages.length, 10);
});
