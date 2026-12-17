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
  page('/classes/', '<title>Classes</title><main><h2>Vinyasa flow</h2><p>Tuesdays at 7 am.</p></main>'),
  page('/café', '<title>Café</title><main><p>Chai and coffee after class.</p></main>'),
]));
const search = (q: string, limit = 5) => engine.search(q, limit).hits;

test('a whole question finds the right passage', () => {
  const [top] = search('What time do you open on Sunday?', 3);
  assert.equal(top?.path, '/');
  assert.equal(top?.heading, 'Opening hours');
  assert.equal(top?.url, 'https://studio.example/');
});

test('plurals and verb endings match, and the stemmer does not damage common words', () => {
  for (const [a, b] of [['hours', 'hour'], ['classes', 'class'], ['booking', 'bookings'], ['evening', 'evenings'],
    ['meeting', 'meetings'], ['cookie', 'cookies'], ['bus', 'buses'], ['status', 'statuses'], ['running', 'run']]) {
    assert.equal(stem(a!), stem(b!), `${a} / ${b}`);
  }
  for (const word of ['news', 'speed', 'string', 'spring', 'need']) assert.equal(stem(word), word);
  assert.notEqual(stem('news'), stem('new'));
  assert.equal(search('refund policy for passes', 1)[0]?.path, '/pricing');
});

test('accents fold on Latin letters only', () => {
  assert.deepEqual(tokenize('Café'), tokenize('cafe'));
  assert.equal(search('cafe', 1)[0]?.path, '/café');
});

test('Hindi words keep their vowel signs, so different words stay different', () => {
  const [din, daan, doon] = ['दिन', 'दान', 'दून'].map((w) => tokenize(w)[0]);
  assert.ok(din && daan && doon);
  assert.equal(new Set([din, daan, doon]).size, 3);
  assert.deepEqual(tokenize('क्या है दो').length, 3);
  const hindi = createSearch(buildIndex('https://h.example', [
    page('/a', '<main><h2>समय</h2><p>स्टूडियो हर दिन सुबह छह बजे खुलता है।</p></main>'),
    page('/b', '<main><h2>दान</h2><p>हम हर महीने दान स्वीकार करते हैं।</p></main>'),
  ]));
  assert.equal(hindi.search('दिन', 2).hits[0]?.path, '/a');
  assert.equal(hindi.search('दान', 2).hits[0]?.path, '/b');
});

test('Japanese keeps voicing marks and finds words inside a run without spaces', () => {
  assert.notDeepEqual(tokenize('バス'), tokenize('パス'));
  const ja = createSearch(buildIndex('https://j.example', [
    page('/hours', '<main><h2>営業</h2><p>営業時間は午前9時から午後9時までです。</p></main>'),
    page('/price', '<main><h2>料金</h2><p>月額パスは2500円です。</p></main>'),
  ]));
  assert.equal(ja.search('営業時間', 2).hits[0]?.path, '/hours');
  assert.equal(ja.search('料金はいくら', 2).hits[0]?.path, '/price');
});

test('words visitors use for the same thing match each other', () => {
  for (const [a, b] of [['kid', 'children'], ['kids', 'child'], ['cost', 'price'], ['fees', 'pricing'],
    ['timings', 'hours'], ['cancellation', 'cancel'], ['people', 'person']]) {
    assert.deepEqual(tokenize(a!), tokenize(b!), `${a} / ${b}`);
  }
  const studio = createSearch(buildIndex('https://k.example', [
    page('/faq', '<main><h2>Can children join?</h2><p>Students must be at least fourteen.</p><h2>What to bring</h2><p>A towel.</p></main>'),
  ]));
  // Before the synonyms, "kid" matched nothing on this page except through "bring".
  assert.ok(studio.search('Can I bring my kid?', 2).hits.some((h) => h.heading === 'Can children join?'));
  assert.equal(studio.search('is it ok for kids', 1).hits[0]?.heading, 'Can children join?');
});

test('single digits are kept', () => {
  assert.ok(tokenize('class 7').includes('7'));
});

test('a query of only common words finds nothing instead of random passages', () => {
  assert.deepEqual(tokenize('what is the and of you'), []);
  assert.deepEqual(search('what is the and of you'), []);
});

test('the limit is respected and one page fills at most two slots', () => {
  const many = createSearch(buildIndex('https://m.example', [
    page('/long', `<main>${Array.from({ length: 6 }, (_, i) => `<h2>Yoga part ${i}</h2><p>yoga yoga ${i}</p>`).join('')}</main>`),
    page('/a', '<main><p>yoga mats</p></main>'),
    page('/b', '<main><p>yoga teachers</p></main>'),
  ]));
  const hits = many.search('yoga', 3).hits;
  assert.equal(hits.length, 3);
  assert.equal(hits.filter((h) => h.path === '/long').length, 2);
  assert.equal(many.search('yoga', 8).hits.length, 4, 'two from /long, one each from /a and /b');
});

test('passages a policy holds back do not use up the limit', () => {
  const keep = (p: { text: string }) => !/refundable/.test(p.text);
  const result = engine.search('pass refund month', 1, keep);
  assert.equal(result.hits.length, 1);
  assert.ok(!/refundable/.test(result.hits[0]!.text));
  assert.ok(result.withheld >= 1);
});

test('long text is split into passages of at most 700 characters, on word boundaries', () => {
  const long = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} talks about yoga.`).join(' ');
  const parts = splitPassages(long);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 700));
  assert.equal(parts.join(' ').replace(/\s+/g, ' '), long);
  const words = Array.from({ length: 300 }, (_, i) => `word${i}`).join(' '); // no sentence ends at all
  const cuts = splitPassages(words);
  assert.ok(cuts.every((p) => p.length <= 700 && /^word\d+/.test(p) && /word\d+$/.test(p)), 'no word is cut');
  assert.equal(cuts.join(' '), words);
});

test('a hard cut never splits a surrogate pair', () => {
  const emoji = '😀'.repeat(400); // 800 UTF-16 units, no spaces
  const parts = splitPassages(emoji);
  for (const p of parts) assert.ok(!/[\ud800-\udbff]$/.test(p) && !/^[\udc00-\udfff]/.test(p));
  assert.equal(parts.join(''), emoji);
});

test('findPage accepts the forms a model passes back', () => {
  const pricing = engine.findPage('/pricing');
  assert.notEqual(pricing, null);
  for (const form of ['/pricing/', 'pricing', '/Pricing', '/pricing?x=1#top', 'https://studio.example/pricing']) {
    assert.equal(engine.findPage(form), pricing, form);
  }
  assert.equal(engine.findPage('/classes'), engine.findPage('/classes/'));
  assert.equal(engine.findPage('/caf%C3%A9'), engine.findPage('/café'));
  assert.equal(engine.findPage('https://other.example/pricing'), null);
  assert.equal(engine.findPage('/nope'), null);
});

test('pageText rebuilds the page with its headings', () => {
  const found = engine.pageText(engine.findPage('/pricing')!);
  assert.match(found.text, /## Monthly pass\n\nUnlimited classes/);
});
