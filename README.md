# pi-exa

Three keyed [Exa](https://exa.ai/) tools for [Pi](https://pi.dev/): find sources, read selected pages, and synthesize evidence. The extension runs from TypeScript with no runtime dependencies beyond Pi.

## Install

Requires Pi 1.x and Node.js 22.19 or newer. Tested on Pi 1.0.0 and 1.7.0.

```sh
pi install git:github.com/mjakl/pi-exa
```

Set `EXA_API_KEY` in the environment, or put this line in `~/.pi/agent/extensions/pi-exa.env` (under the configured agent directory if different):

```dotenv
EXA_API_KEY=your-key-here
```

Keep the file private (`chmod 600 ~/.pi/agent/extensions/pi-exa.env`). A nonempty environment variable takes precedence. The extension only reads the key, on demand; it does not read Pi's `auth.json`, migrate older files, or check credentials at startup. Get a key from the [Exa dashboard](https://dashboard.exa.ai/).

## Tools

| Tool | Use it for | Limits |
| --- | --- | --- |
| `pi_exa_search` | Find sources with relevant excerpts in the same response. Provide distinct natural-language queries and an `objective` explaining what the larger task needs, not a restatement of a query. Refine weak results or fetch only selected hits. | 1–4 queries, 4 results per query by default (up to 10). `auto` by default, or faster index-only `lite`. Supports category (including `publication`), domain include/exclude lists, and ISO 8601 publication dates. `company` and `people` reject date filters; `people` also rejects `excludeDomains`. |
| `pi_exa_fetch` | Read known URLs. Use `focus` for excerpts answering a question; omit it for bounded page text. A focus miss never falls back to full text. | Up to 7 HTTP(S) URLs in one request. Reports per-URL successes, failures, and missing evidence separately. |
| `pi_exa_deep_research` | Ask a complex question that needs multi-source synthesis. Returns Exa’s conclusion, supplied field-level links and confidence, and separately labeled retrieved evidence. | One `deep` request (or `deep-lite`), with up to 3 optional seed queries. Slower and potentially more costly than search. |

Search (`auto` only) and fetch accept integer `maxAgeHours` from `-1` to `720`: `-1` uses cache only, `0` requests a live attempt. If a live fetch fails, Exa can fall back to older cached content. This option does not filter publication dates or guarantee freshness.

Across tools, at most three HTTP requests are in flight. Search and fetch share a 30-second limit per call; deep has 120 seconds. These limits include queueing, response reads, and backoff. Only a confirmed `429` or documented pre-processing overload may be retried once, honoring `Retry-After` within the deadline. Local cancellation or timeout does **not** guarantee that Exa stopped processing or will not bill a request.

The full text result, including qualifications and omission notices, is capped at 8,000 characters for search, 16,000 for fetch, and 12,000 for deep. Set `PI_EXA_SEARCH_CHARS`, `PI_EXA_FETCH_CHARS`, or `PI_EXA_DEEP_CHARS` to override (integer 1,024–64,000).

## Development

`npm ci --ignore-scripts`, `npm run check`, `npm test`, and `npm run smoke`. Tests mock HTTP. The smoke check loads packaged source in a fresh Pi context without network calls or a model. CI checks the current and minimum tested Pi versions.

Forked from [junnjiee/pi-exa](https://github.com/junnjiee/pi-exa). See [LICENSE](LICENSE).
