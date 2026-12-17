// Cloudflare Workers entry. The index is built ahead of time (`npm run index -- --site https://...`) and
// bundled with the worker, so a tool call is one in-memory search and never waits on a crawl. A scheduled
// GitHub Action (see .github/workflows/reindex.yml) rebuilds and redeploys it when the site changes.
//
// Variables (wrangler.toml [vars] or the dashboard): ALLOWED_ORIGIN, the site's origin(s), comma separated.

import { createHandler, parseOrigins } from './http.js';
import { createSearch, type SiteIndex } from './search.js';
import { createPolicy } from './tools.js';
import index from '../site-index.json' with { type: 'json' };

interface Env {
  ALLOWED_ORIGIN?: string;
  DENY_PATTERNS?: string; // comma separated phrases no result may contain
  WITHHOLD_PATTERNS?: string;
}

const engine = createSearch(index as SiteIndex);
let handler: ((request: Request) => Promise<Response>) | null = null;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Built once per isolate, so the rate limit's memory lives as long as the isolate does.
    handler ??= createHandler({ engine, allowedOrigins: parseOrigins(env.ALLOWED_ORIGIN),
      policy: createPolicy(engine.index.site, env) });
    return handler(request);
  },
};
