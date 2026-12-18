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

**Live demo:** https://lotus-lane-demo.pages.dev (a static site on Cloudflare Pages, standing in for a Webflow
site) with its chat answered through https://sitemap-mcp.shreymittal07.workers.dev/mcp (this server on Workers,
indexed from that site's sitemap, allowing only that origin). Open the site in Chrome with
[AI Wallet](https://tensorpass.app/wallet) and ask "Can I bring my kid?" or "What are your timings on Sunday?".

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
| Instructions hidden in a page | Elements hidden inline never enter the index: `hidden`, `aria-hidden`, and inline `display:none`, `visibility:hidden`/`collapse`, `opacity:0`, `font-size:0`, `content-visibility:hidden`, read after removing CSS comments and escapes (`/*x*/display:none`, `displ\61y:none`). So do `<template>`, `<noembed>`, `<svg>`, `<math>` and other elements browsers never show, and the page is parsed with parse5, which builds the same tree a browser builds, so elements end where a browser ends them (an escaped `</script>` inside a script, a hidden `<div/>` inside `<svg>`, a hidden `<p>` across a `<table>` without a doctype). The `<title>` and meta description are read once, from the head only. Hiding through a stylesheet or a class cannot be seen without rendering: see Limits. |
| Site chrome drowning the search | `nav`, `header`, `footer`, `aside`, forms and buttons are dropped. `<main>` or `<article>` is used when present. |
| A sitemap index that lists itself or nests forever | Each sitemap is read once and nesting stops at three levels. |
| A slow or huge page stalling the build | Every request has a timeout and a byte cap, counted while streaming. |
| Someone else's content in the index | Every request, including each redirect hop (followed by hand, at most five) and every sitemap, stays on the site's origin: scheme, host and port. A page that redirects to an internal address is skipped, never fetched. Pages must be `text/html` and are decoded with their declared charset. |
| Pages the owner does not want read | `robots.txt` (RFC 9309: groups merged, `*` and `$`, query strings, percent-encoding, a 5xx means crawl nothing), `noindex` or `none` in a meta tag or an `X-Robots-Tag` header, and an `exclude` list. |
| A phrase the site must never hand out | `DENY_PATTERNS` / `WITHHOLD_PATTERNS` go to AI Connect's `checkToolResult` at three levels: each page's title, description and path (a page that fails is left out everywhere), each passage before the result limit (so allowed passages still fill it), and each whole result, with a `read_page` window checked together with the text around it so a phrase split across two passages is still caught. Held-back passages are counted in `withheld`. |
| Another site calling the tools from a browser | 403 for any `Origin` not in `ALLOWED_ORIGIN`. A preflight from the site echoes the headers it names, which the 2026-07-28 MCP revision needs (`mcp-method`, `mcp-name`, `Mcp-Param-*`). |
| Abuse | 60 requests a minute per address, one tool call per request (JSON-RPC batches get 400), 16 KB request bodies, 405 on GET and DELETE, and every result under 16 KB of UTF-8. The address is the one Cloudflare sets, or on Node the socket's; behind a proxy, `TRUST_PROXY=1` needs `ADDRESS_HEADER` (the right-most `X-Forwarded-For` entry is used, never the client's). |
| Another origin, DNS rebinding | Only the origins in `ALLOWED_ORIGIN` (normalised the way browsers send them) and the site's own. The request's own Host is not trusted. |

## Checked with AI Connect's own tools

`npm run check` starts the demo site and the server on two origins and runs TensorPass's scripts against it,
unmodified (copied in [`vendor/`](vendor/README.md)):

| Check | Result |
| --- | --- |
| `aiconnect-mcp-tools/scripts/mcp-check.mjs` (tool design rules + `demo/calls.json`) | 0 design findings, 6/6 calls as expected |
| `aiconnect-hardening/scripts/pentest.mjs --unit --mcp` (guards, hostile arguments, result sizes, rate limit) | 144/144 checks passed |

`npm test` runs 63 tests of its own: extraction, ranking in English, Hindi and Japanese, crawling against a fake web,
end to end with the official MCP client **and with AI Connect's own `McpToolSource`** (the client `<aiconnect-chat
mcp=...>` uses, sending the site's Origin), and one test per audit finding. The same `McpToolSource`, loaded from
jsDelivr in Chrome on the demo site, lists and calls the tools across origins through real CORS preflights. Its
first `server/discover` probe (MCP 2026-07-28) gets a 400 from the MCP SDK and it falls back to 2025-11-25 as
designed. The worker was also run in Cloudflare's local runtime (`wrangler dev`): same answers, 400 for a batch,
403 for another origin.

### Audited

Version 0.1.0 was audited by three independent reviewers working from the code alone (HTTP and CORS, crawling and
extraction, search and tools). They found 1 High, 9 Medium and 12 Low issues that the tests and AI Connect's own checks
had not caught: hidden-text bypasses, redirects followed off-site, policy patterns leaking through page titles,
JSON-RPC batches multiplying the rate limit, and Hindi and Japanese words collapsing in the tokenizer, among others.
0.2.0 fixes the High, every Medium and most Lows, each with a test that fails on 0.1.0.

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

- Keyword search (BM25 with light English stemming, character pairs for Chinese, Japanese and Korean), no embeddings. As the `aiconnect-rag-chatbot` skill explains, the
  visitor's model rewrites a query that finds nothing, which covers most of what embeddings add on a site of a few
  hundred pages.
- It reads the HTML a server sends. Most no-code builders serve their pages already rendered, but a page that only
  fills itself in with JavaScript yields little text.
- The rate limit lives in each worker isolate. For a hard global limit, add a Cloudflare rate limiting rule.
- Text hidden through a stylesheet or a class (`.x{display:none}`), positioned off-screen, or the same colour as the
  background is indexed: seeing it would need a real browser render. Keep instructions out of such text, or exclude
  the page.

## Credits

Built by Shrey Mittal, with Claude Code. The tool design and the checks follow TensorPass's `aiconnect-mcp-tools`,
`aiconnect-hardening` and `aiconnect-rag-chatbot` skills. Apache License 2.0.
