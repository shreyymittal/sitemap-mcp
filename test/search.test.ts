import assert from 'node:assert/strict';
import test from 'node:test';
import { extractPage } from '../src/extract.js';
import { buildIndex, createSearch, splitPassages, stem, tokenize } from '../src/search.js';

const page = (path: string, html: string) => ({ path, page: extractPage(html) });

const engine = createSearch(buildIndex('https://studio.example', [
  page('/', '<title>Home</title><main><h2>Opening hours</h2><p>Monday to Saturday 6 am to 9 pm. Sunday 7 am to noon.</p>'
    + '<h2>First visit</h2><p>Mats are provided.</p></main>'),
  page('/pricing', '<title>Pricing</title><main><h2>Monthly pass</h2><p>Unlimited classes for Rs 2,500 a month.</p>'
    + '<h2>Refunds</h2><p>Passes are not refundable but can be frozen once.</p></main>'),
  page('/classes', '<title>Classes</title><main><h2>Vinyasa flow</h2><p>Tuesdays at 7 am.</p></main>'),
]));

test('a whole question finds the right passage', () => {
  const [top] = engine.search('What time do you open on Sunday?', 3);
  assert.equal(top?.path, '/');
  assert.equal(top?.heading, 'Opening hours');
  assert.equal(top?.url, 'https://studio.example/');
});

test('plurals and verb endings match', () => {
  assert.equal(stem('hours'), 'hour');
  assert.equal(stem('classes'), 'class');
  assert.equal(stem('booking'), 'book');
  assert.equal(engine.search('refund policy for passes', 1)[0]?.path, '/pricing');
});

test('a query of only common words finds nothing instead of random passages', () => {
  assert.deepEqual(tokenize('what is the and of you'), []);
  assert.deepEqual(engine.search('what is the and of you', 5), []);
});

test('the limit is respected and one page fills at most two slots', () => {
  const hits = engine.search('pass month refund frozen unlimited classes', 8);
  assert.ok(hits.filter((h) => h.path === '/pricing').length <= 2);
});

test('long text is split into passages of at most 700 characters', () => {
  const long = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} talks about yoga.`).join(' ');
  const parts = splitPassages(long);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 700));
  assert.equal(parts.join(' ').replace(/\s+/g, ' '), long);
});

test('pageByPath rebuilds the page with its headings, and an unknown path is null', () => {
  const found = engine.pageByPath('/pricing');
  assert.match(found!.text, /## Monthly pass\n\nUnlimited classes/);
  assert.equal(engine.pageByPath('/nope'), null);
});
