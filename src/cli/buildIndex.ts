// Crawl a site and write its index.
//
//   npm run index -- --site https://www.example.com [--sitemap URL] [--out site-index.json]
//                    [--max-pages 500] [--exclude /account,/admin]

import { writeFile } from 'node:fs/promises';
import { crawlSite } from '../crawl.js';
import { buildIndex } from '../search.js';

function args(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]!;
    if (key.startsWith('--')) out[key.slice(2)] = argv[i + 1] ?? '';
  }
  return out;
}

const a = args(process.argv.slice(2));
if (!a.site) {
  console.error('Usage: npm run index -- --site https://www.example.com [--sitemap URL] [--out site-index.json] [--max-pages N] [--exclude /a,/b]');
  process.exit(2);
}
const { pages, skipped } = await crawlSite({
  site: a.site,
  sitemap: a.sitemap,
  maxPages: a['max-pages'] ? Number(a['max-pages']) : undefined,
  exclude: a.exclude ? a.exclude.split(',') : [],
  log: (line) => console.log(line),
});
const index = buildIndex(new URL(a.site).origin, pages);
const out = a.out || 'site-index.json';
await writeFile(out, `${JSON.stringify(index, null, 1)}\n`);
console.log(`\n${pages.length} pages, ${index.passages.length} passages -> ${out}`);
if (skipped.length) {
  console.log(`${skipped.length} skipped:`);
  for (const s of skipped.slice(0, 20)) console.log(`  ${s.reason}: ${s.url}`);
}
if (!pages.length) process.exit(1);
