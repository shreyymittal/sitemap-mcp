# sitemap-mcp

[![CI](https://github.com/shreyymittal/sitemap-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/shreyymittal/sitemap-mcp/actions/workflows/ci.yml)

**A hosted MCP server for websites that cannot run code.** Point it at a site's sitemap, deploy it to Cloudflare
Workers, and a Webflow, Wix, Framer or Squarespace site gets an [AI Connect](https://github.com/tensorpass/aiconnect)
chat that answers from its own pages, on each visitor's own AI account, by pasting one script tag.

```html
<script src="https://cdn.jsdelivr.net/npm/@tensorpass/aiconnect-elements@0.1/dist/aiconnect-elements.js" defer></script>
<aiconnect-chat variant="popup" mcp="https://sitemap-mcp.<you>.workers.dev/mcp"
  system="You answer questions about this site from its pages only. Search before every answer and link the page you used."></aiconnect-chat>
```

## Why

AI Connect's chat reads a site's data through an MCP server. The AI Connect README is honest about the gap: a site
built in GoHighLevel, Webflow, Wix, Squarespace or Framer "takes the script tag and `<aiconnect-chat>` as pasted
code, and has no way to serve `/api/mcp` on its own domain"
([README](https://github.com/tensorpass/aiconnect/tree/main/examples/web-components#a-chat-on-another-site),
[#455](https://github.com/tensorpass/aiconnect/issues/455)). The `aiconnect-rag-chatbot` skill solves the search
part for a Next.js site whose owner can add a route. This project is that same idea as a separate service: it reads
the public site from outside, so the site itself does not change.

## How it works

```
 build time (CI, daily)                       request time (Cloudflare Worker)
 ─────────────────────                        ─────────────────────────────────
 robots.txt + sitemap.xml                     visitor's page (www.example.com)
        │                                            │  <aiconnect-chat mcp="https://…/mcp">
        ▼                                            ▼
 fetch each page ──► visible text only ──►    CORS preflight ─► 204 for the site, 403 for any other origin
 (time and size     (no nav, footer,                 │
  limits, same      scripts or hidden                ▼
  host only)        elements)                 stateless Streamable HTTP, one server per POST
        │                                            │
        ▼                                            ▼
 passages under their headings ──► site-index.json ──► search_site / read_page / list_pages (BM25 in memory)
                                   (bundled with              │
                                    the worker)               ▼
                                                       checkToolResult(site policy) on every passage
```

The index is built ahead of time and bundled with the worker, so a tool call is one in-memory search: no crawl, no
database and no model call on the request path, and far from the 60 second call limit.

## Tools

| Tool | Input | Returns |
| --- | --- | --- |
| `search_site` | `query` (2-200 chars), `limit` (1-8, default 5) | Passages of at most 700 characters with title, heading, path and `url`. `[]` when nothing matches. |
| `read_page` | `path` (as `search_site` returned it), `offset` | A 6,000 character window of one page, with `totalChars` and `nextOffset`, so a long page is never cut silently. |
| `list_pages` | `limit` (1-50), `offset` | The indexed pages with title, path and description, for when a search finds nothing. |

All three are annotated `readOnlyHint: true, openWorldHint: false`, every input is bounded, and no tool takes an
address: `read_page` only reads paths already in the index, so a model can never make the server fetch something.

## What it does about safety, and why

| Risk | What this server does |
| --- | --- |
| Instructions hidden in a page (`display:none`, `hidden`, `aria-hidden`) | Text a visitor cannot see never enters the index. The demo site has such a line and a test proves it is not searchable. |
| Site chrome drowning the search | `nav`, `header`, `footer`, `aside`, forms and buttons are dropped. `<main>` or `<article>` is used when present. |
| A sitemap index that lists itself or nests forever | Each sitemap is read once and nesting stops at three levels. |
| A slow or huge page stalling the build | Every request has a timeout and a byte cap, counted while streaming. |
| Pages the owner does not want read | `robots.txt` (RFC 9309 matching), `noindex` in a meta tag or an `X-Robots-Tag` header, an `exclude` list, and other hosts in the sitemap are all skipped. |
| A phrase the site must never hand out | `DENY_PATTERNS` / `WITHHOLD_PATTERNS` go to AI Connect's `checkToolResult`. A matching passage is held back on its own and the result says how many were held, so one paragraph does not hide a whole page. |
| Another site calling the tools from a browser | 403 for any `Origin` not in `ALLOWED_ORIGIN`. A preflight from the site echoes the headers it names, which the 2026-07-28 MCP revision needs (`mcp-method`, `mcp-name`, `Mcp-Param-*`). |
| Abuse | 60 requests a minute per address, 16 KB request bodies, 405 on GET and DELETE. |

## Checked with AI Connect's own tools

`npm run check` starts the demo site and the server on two origins and runs TensorPass's scripts against it,
unmodified (copied in [`vendor/`](vendor/README.md)):

| Check | Result |
| --- | --- |
| `aiconnect-mcp-tools/scripts/mcp-check.mjs` (tool design rules + `demo/calls.json`) | 0 design findings, 6/6 calls as expected |
| `aiconnect-hardening/scripts/pentest.mjs --unit --mcp` (guards, hostile arguments, result sizes, rate limit) | 144/144 checks passed |

`npm test` runs 31 tests of its own (extraction, ranking, crawling with a fake site, and end to end with the official
MCP client), and the worker was also run in Cloudflare's local runtime (`wrangler dev`) to check the same answers,
the 403 and the 405 there.

## Use it for your site

Requirements: Node.js 20+ (Wrangler 4.175+ wants Node 22), a free Cloudflare account.

```bash
git clone https://github.com/shreyymittal/sitemap-mcp && cd sitemap-mcp
npm install
npm run index -- --site https://www.example.com          # writes site-index.json, prints what it skipped and why
npx wrangler deploy --var ALLOWED_ORIGIN:https://www.example.com
```

Then paste the two lines at the top of this README into the site's custom code setting (Webflow, Wix, Framer and
Squarespace each have one for the end of the body), with `mcp` pointing at your worker.

To keep the index fresh, fork the repository and set `SITE`, `ALLOWED_ORIGIN`, `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`: [`.github/workflows/reindex.yml`](.github/workflows/reindex.yml) rebuilds the index and
redeploys every day.

On any Node host instead of Cloudflare:

```bash
SITE=https://www.example.com ALLOWED_ORIGIN=https://www.example.com PORT=8787 npm start
```

### Try the demo

```bash
npm run demo
```

The demo site runs on http://localhost:8080 and the server on http://localhost:8787, two different origins, like a
Webflow site and its worker. Open the site in a browser with [AI Wallet](https://tensorpass.app/wallet) and ask
"What time do you open on Sunday?". The demo site also contains the traps the tests check: a hidden injected
instruction, a `noindex` draft, a page blocked by `robots.txt`, a sitemap index that lists itself, a link to another
host in the sitemap and a page longer than one read window.

## Notes from building it

- `checkToolResult` enforces the policy's deny and withhold patterns. Links and email addresses in an answer are
  checked later, in the visitor's page, by AI Connect's answer guard. So the site's host goes in the chat's
  `allowedLinkHosts`, and this server only holds back what the owner names.
- The AI Connect checker treats a search with no match as `[]`, so `search_site` returns a plain array and only
  becomes `{ results, withheld }` when the policy held something back.

## Limits

- Keyword search (BM25 with light stemming), no embeddings. As the `aiconnect-rag-chatbot` skill explains, the
  visitor's model rewrites a query that finds nothing, which covers most of what embeddings add on a site of a few
  hundred pages.
- It reads the HTML a server sends. Most no-code builders serve their pages already rendered, but a page that only
  fills itself in with JavaScript yields little text.
- The rate limit lives in each worker isolate. For a hard global limit, add a Cloudflare rate limiting rule.

## Credits

Built by Shrey Mittal, with Claude Code. The tool design and the checks follow TensorPass's `aiconnect-mcp-tools`,
`aiconnect-hardening` and `aiconnect-rag-chatbot` skills. Apache License 2.0.
