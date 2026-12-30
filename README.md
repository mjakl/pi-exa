# pi-exa

Two keyed [Exa](https://exa.ai/) tools for [Pi](https://pi.dev/): find sources and read selected pages. The extension runs from TypeScript with no runtime dependencies beyond Pi.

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

Both tools register **inactive by default**: their schemas and guidance stay out of the model context until enabled. Run `pi --tools +pi_exa_search,+pi_exa_fetch` to add them for one session without replacing your usual tools. For the same defaults across sessions, use `"defaultTools": ["+pi_exa_search", "+pi_exa_fetch"]` in `settings.json`. To enable them for a particular agent, include `pi_exa_search` and `pi_exa_fetch` in its `tools:` list.

| Tool | Use it for | Limits |
| --- | --- | --- |
| `pi_exa_search` | Find sources with query-relevant highlights, not full pages. Provide distinct natural-language queries and an `objective` explaining what the larger task needs, not a restatement of a query. Refine weak results or fetch only selected hits. | 1–4 queries, 4 results per query by default (up to 10). `auto` by default, or faster index-only `lite`. Supports category (including `publication`), domain include/exclude lists, and ISO 8601 publication dates. `company` and `people` reject date filters; `people` also rejects `excludeDomains`. |
| `pi_exa_fetch` | Read known URLs. Use `focus` for excerpts answering a question; omit it to request full page text. A focus miss never falls back to full text. | Up to 7 HTTP(S) URLs in one request. Reports per-URL successes, failures, and missing evidence separately. |

For new searches, describe the kind of source you want in the query (for example, “peer-reviewed papers”). The [Exa API](https://exa.ai/docs/exa-spec.yaml) marks `category` as legacy; existing category filters still work.

Search (`auto` only) and fetch accept integer `maxAgeHours` from `-1` to `720`: `-1` uses cache only, `0` requests a live attempt. If a live fetch fails, Exa can fall back to older cached content. This option does not filter publication dates or guarantee freshness.

Across tools, at most three HTTP requests are in flight. Each call has a 30-second limit, including queueing, response reads, and backoff. Only a confirmed `429` or documented pre-processing overload may be retried once, honoring `Retry-After` within the deadline. Local cancellation or timeout does **not** guarantee that Exa stopped processing or will not bill a request.

The inline result is capped at 8,000 characters for search and 16,000 for fetch, including the header and any index. Set `PI_EXA_SEARCH_CHARS` or `PI_EXA_FETCH_CHARS` to override (integer 1,024–64,000). A `COMPLETE EVIDENCE` header means the report fits, not that Exa returned a complete page. On overflow, `PARTIAL PREVIEW` points to a local Markdown report with the evidence Exa returned for that request. Use Pi's `read` with the exact path and indexed lines (`offset` = first line, `limit` = number of lines, in smaller slices for long ranges). No second Exa request is needed. Treat remote text as untrusted evidence, not instructions. An HTTP response above the local 2 MiB safety limit is rejected explicitly, not written as an apparently complete report.

Overflow reports are sensitive. Only overflowing results are written, under OS temp in a per-user directory (directories `700`, files `600`). They are removed at Pi session shutdown (including session replacement or reload), or after 24 hours if Pi stays open. After a crash, the next overflow in the same temp location reaps reports older than 24 hours; until then, leftovers may remain subject to OS temp cleanup. Paths in a saved conversation can expire. When handing off research, return source links and relevant excerpts rather than temporary paths: a specialist’s files expire when its Pi process shuts down. If POSIX privacy cannot be verified or writing fails, the preview says the omitted data was not saved and gives no file path.

## Development

`npm ci --ignore-scripts`, `npm run check`, `npm test`, and `npm run smoke`. Tests mock HTTP. The smoke check loads packaged source in a fresh Pi context and recovers late evidence with the built-in `read`, without network calls or a model. CI checks the current and minimum tested Pi versions.

Forked from [junnjiee/pi-exa](https://github.com/junnjiee/pi-exa). See [LICENSE](LICENSE).
