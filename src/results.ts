import { describeError, ExaError, list, malformed, record, type ExaClient, type ExaResponse, type RecordValue } from "./client.ts";
import { clip, line, report, type Block, type Note } from "./report.ts";

export function webUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || value.length > 2048 || !/^https?:\/\//i.test(value) || /[\s\u0000-\u001f\u007f<>]/u.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url;
  } catch { /* Invalid URL. */ }
}

export function urlKey(value: unknown) {
  const url = webUrl(value);
  if (!url) return;
  url.hash = "";
  return url.href;
}

function string(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function link(value: unknown, redact: ExaClient["redact"]) {
  const text = string(value);
  return redact(text) === text && webUrl(text) ? text : "";
}

function pageHeading(page: RecordValue, url: string, redact: ExaClient["redact"]) {
  const title = clip(line(redact(string(page.title))), 120);
  const date = line(redact(string(page.publishedDate)));
  return `${title ? `${title} — ` : ""}${url}${/^\d{4}-\d{2}-\d{2}(T[\d:.]+Z)?$/.test(date) ? ` (published ${date.slice(0, 10)})` : ""}`;
}

function excerpts(page: RecordValue, redact: ExaClient["redact"]) {
  return [...new Set(list(page.highlights).map((value) => redact(string(value))).filter(Boolean))];
}

function notices({ data }: ExaResponse, redact: ExaClient["redact"], prefix = ""): Block[] {
  return (["notices", "warnings"] as const).flatMap((key) => list(data[key]).map((value) => {
    const entry = record(value);
    const qualifiers = [entry?.code, entry?.path].map((item) => clip(line(redact(string(item))), 64)).filter(Boolean);
    return { notes: [{ prefix: `${prefix}${key === "warnings" ? "Warning" : "Notice"}${qualifiers.length ? ` (${qualifiers.join(" ")})` : ""}: `, text: line(redact(string(entry?.message ?? value))) || "No further detail supplied." }] };
  }));
}

function freshness(maxAgeHours: number | undefined): Block[] {
  if (maxAgeHours === undefined) return [];
  return [{ heading: maxAgeHours === -1 ? "Freshness: cached content only." : "Freshness: Exa can fall back to older cached content; freshness is not guaranteed." }];
}

type SearchOutcome = { pages: unknown[]; notices: Block[] } | ExaError;

export async function searchReport(client: ExaClient, queries: string[], options: RecordValue, maxAgeHours: number | undefined, budget: number) {
  const outcomes = await Promise.all(queries.map(async (query, i): Promise<SearchOutcome> => {
    try {
      const response = await client.post("/search", { ...options, query });
      if (!Array.isArray(response.data.results)) throw malformed(response.requestId);
      return { pages: response.data.results, notices: notices(response, client.redact, `Q${i + 1} `) };
    } catch (error) {
      if (!(error instanceof ExaError)) throw error;
      return error;
    }
  }));
  const sources = new Map<string, { heading: string; evidence: Map<string, Set<number>> }>();
  const counts = queries.map(() => 0);
  const depths = outcomes.map((result) => result instanceof ExaError ? 0 : result.pages.length);
  // Interleave ranks in input order rather than grouping by query or arrival time.
  for (let rank = 0; rank < Math.max(...depths); rank++) {
    outcomes.forEach((result, i) => {
      if (result instanceof ExaError) return;
      const page = record(result.pages[rank]);
      if (!page) return;
      const url = link(page.url, client.redact);
      const key = urlKey(url);
      if (!key) return;
      counts[i]++;
      let source = sources.get(key);
      if (!source) {
        source = { heading: pageHeading(page, url, client.redact), evidence: new Map() };
        sources.set(key, source);
      }
      const highlights = excerpts(page, client.redact);
      for (const text of highlights.length ? highlights : ["No highlight returned."]) {
        let attribution = source.evidence.get(text);
        if (!attribution) source.evidence.set(text, attribution = new Set());
        attribution.add(i + 1);
      }
    });
  }
  const errors = outcomes.flatMap((outcome, i) => outcome instanceof ExaError ? [{ index: i + 1, error: outcome }] : []);
  const names = queries.map((query, i) => {
    const result = outcomes[i];
    const outcome = result instanceof ExaError ? result.code : `${counts[i]} usable hits${result.pages.length > counts[i] ? ` (${result.pages.length - counts[i]} unusable hits omitted)` : ""}`;
    return `Q${i + 1}: ${outcome} — ${clip(line(client.redact(query)), Math.min(180, Math.floor(budget / (4 * queries.length))))}`;
  });
  const messages = errors.map(({ index, error }) => ({ notes: [{ prefix: `Q${index} Error: `, text: describeError(error) }] }));
  const evidence = [...sources.values()].map(({ heading, evidence }): Block => {
    const byQueries = new Map<string, string[]>();
    for (const [highlight, attribution] of evidence) {
      const label = [...attribution].sort((a, b) => a - b).map((i) => `Q${i}`).join(", ");
      if (!byQueries.has(label)) byQueries.set(label, []);
      byQueries.get(label)!.push(highlight);
    }
    return { heading, notes: [...byQueries].map(([label, highlights]) => ({ prefix: `[${label}] `, text: highlights.join("\n— ") })) };
  });
  return {
    text: report(budget, ["Search queries", ...names].join("\n"),
      { title: "Exa qualifications", weight: 3, blocks: [...messages, ...freshness(maxAgeHours), ...outcomes.flatMap((result) => result instanceof ExaError ? [] : result.notices)] },
      { title: "Sources and highlights", weight: 10, blocks: evidence },
    ),
    errors,
    failed: errors.length === queries.length,
  };
}

function matches(expected: string, value: unknown) {
  return value === expected || (typeof value === "string" && urlKey(value) === urlKey(expected));
}

function statusError(error: RecordValue | undefined) {
  const tag = string(error?.tag);
  const code = error?.httpStatusCode;
  // Surface recognized crawler codes, not arbitrary upstream text.
  const known = /^(CRAWL_(NOT_FOUND|HTTP_[1-5]\d\d|TIMEOUT|LIVECRAWL_TIMEOUT|UNKNOWN_ERROR)|SOURCE_NOT_AVAILABLE|UNSUPPORTED_URL)$/.test(tag);
  return `${known ? ` ${tag}` : ""}${typeof code === "number" && Number.isInteger(code) && code >= 100 && code <= 599 ? ` (${code})` : ""}`;
}

export async function fetchReport(client: ExaClient, urls: string[], focus: string | undefined, maxAgeHours: number | undefined, budget: number) {
  const response = await client.post("/contents", {
    urls,
    ...(focus ? { highlights: { query: focus } } : { text: { maxCharacters: 5500 } }),
    ...(maxAgeHours === undefined ? {} : { maxAgeHours }),
  });
  const { data, requestId } = response;
  if (!Array.isArray(data.results) && !Array.isArray(data.statuses)) throw malformed(requestId);
  const pages = list(data.results).map(record).filter((page) => page !== undefined);
  const statuses = list(data.statuses).map(record);
  const outcomes: string[] = [];
  const details: Block[] = [];
  const errors: { index: number; error: ExaError }[] = [];
  let successes = 0;
  urls.forEach((url, i) => {
    const status = statuses.find((entry) => matches(url, entry?.id));
    const page = pages.find((item) => matches(url, item.id)) ?? pages.find((item) => matches(url, item.url));
    const heading = `${i + 1}. ${link(url, client.redact) || "[URL redacted]"}`;
    let summary: string;
    let notes: Note[] = [];
    if (status?.status === "error") {
      summary = `failed${statusError(record(status.error))}`;
    } else if (status?.status === "success" || page) {
      successes++;
      const origin = status?.source === "cached" || status?.source === "crawled" ? ` (${status.source})` : "";
      const evidence = page ? (focus ? excerpts(page, client.redact).join("\n— ") : client.redact(string(page.text))) : "";
      summary = `${evidence ? "success" : focus ? "no focus evidence" : "no text returned"}${origin}`;
      if (evidence) notes = [{ text: evidence }];
    } else {
      summary = "no matching result/status";
    }
    if (status?.status === "error" || (!page && status?.status !== "success")) {
      errors.push({ index: i + 1, error: new ExaError(status?.status === "error" ? "fetch_failed" : "missing_result", summary, undefined, requestId) });
    }
    outcomes.push(`${i + 1}: ${summary}`);
    const resolved = link(page?.url, client.redact);
    const returned = resolved && urlKey(url) !== urlKey(resolved) ? `\nReturned URL: ${resolved}` : "";
    details.push({ heading: `${heading}\n${summary}${returned}`, notes });
  });
  const summary = ["Per-URL outcomes (input order)", ...outcomes, ...(errors.length && requestId ? [`Request ID: ${requestId}.`] : [])];
  return {
    text: report(budget, summary.join("\n"),
      { title: "Exa qualifications", weight: 2, blocks: [...freshness(maxAgeHours), ...notices(response, client.redact)] },
      { title: focus ? "Focused highlights" : "Page text", weight: 9, blocks: details },
    ),
    errors,
    failed: !successes,
  };
}

export async function deepReport(client: ExaClient, options: RecordValue, budget: number) {
  const response = await client.post("/search", options);
  const output = record(response.data.output);
  const conclusion = client.redact(string(output?.content));
  if (!conclusion || !Array.isArray(response.data.results)) throw malformed(response.requestId);
  const evidence = list(response.data.results).flatMap((value): Block[] => {
    const page = record(value);
    const url = link(page?.url, client.redact);
    return url && page ? [{ heading: pageHeading(page, url, client.redact), notes: [{ text: excerpts(page, client.redact).join("\n— ") || "No highlight returned." }] }] : [];
  });
  const grounding = list(output?.grounding).flatMap((value): Block[] => {
    const entry = record(value);
    const field = clip(line(client.redact(string(entry?.field))), 100) || "unspecified field";
    const confidence = ["low", "medium", "high"].includes(String(entry?.confidence)) ? `; Exa confidence: ${entry?.confidence}` : "";
    const cited = new Map<string, Block>();
    for (const item of list(entry?.citations)) {
      const source = record(item);
      const url = link(source?.url, client.redact);
      if (url && source && !cited.has(urlKey(url)!)) {
        cited.set(urlKey(url)!, { heading: `${field}${confidence}: ${pageHeading(source, url, client.redact)}` });
      }
    }
    return cited.size ? [...cited.values()] : [{ heading: `${field}${confidence}: no usable citation supplied.` }];
  });
  return {
    text: report(budget, "",
      { title: "Exa synthesis", weight: 6, blocks: [{ notes: [{ text: conclusion }] }] },
      { title: "Field grounding (as supplied by Exa)", weight: 4, blocks: grounding.length ? grounding : [{ heading: "No field grounding supplied." }] },
      { title: "Exa qualifications", weight: 2, blocks: notices(response, client.redact) },
      { title: "Retrieved source evidence (not necessarily cited)", weight: 4, blocks: evidence },
    ),
    errors: [],
    failed: false,
  };
}
