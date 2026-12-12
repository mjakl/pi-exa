import { describeError, ExaError, list, malformed, record, type ExaClient, type ExaResponse, type RecordValue } from "./client.ts";
import { clip, evidenceText, line, type Evidence, type Note, type Source } from "./report.ts";

export interface ExaSourceDetail {
  url: string;
  title?: string;
  publishedDate?: string;
  status: "ok" | "focus_miss" | "empty" | "error";
  snippet?: string;
}

const TITLE_CAP = 200;
const SNIPPET_CAP = 240;

function detailText(text: string | undefined, max: number) {
  const clean = text ? line(text) : "";
  return clean ? clip(clean, max) : undefined;
}

export function webUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || value.length > 2048 || !/^https?:\/\//i.test(value) || /[\s\u0000-\u001f\u007f<>]/u.test(value)) return;
  const url = URL.parse(value);
  if (url && !url.username && !url.password) return url;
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

function safeText(value: unknown, redact: ExaClient["redact"]) {
  return typeof value === "string" && value.trim() ? evidenceText(redact(value)) : "";
}

function link(value: unknown, redact: ExaClient["redact"]) {
  const text = string(value);
  return redact(text) === text && evidenceText(text) === text && webUrl(text) ? text : "";
}

function metadata(page: RecordValue, redact: ExaClient["redact"]) {
  const title = line(safeText(page.title, redact));
  const rawDate = line(safeText(page.publishedDate, redact));
  const publishedDate = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z)?$/.test(rawDate) ? rawDate.slice(0, 10) : undefined;
  return { title, date: publishedDate ? ` (published ${publishedDate})` : "", publishedDate };
}

function excerpts(page: RecordValue, redact: ExaClient["redact"]) {
  return [...new Set(list(page.highlights).map((value) => safeText(value, redact)).filter(Boolean))];
}

function notices({ data }: ExaResponse, redact: ExaClient["redact"], prefix = "") {
  return (["notices", "warnings"] as const).flatMap((key) => list(data[key]).map((value) => {
    const entry = record(value);
    const qualifiers = [entry?.code, entry?.path].map((item) => line(safeText(item, redact))).filter(Boolean);
    return `${prefix}${key === "warnings" ? "Warning" : "Notice"}${qualifiers.length ? ` (${qualifiers.join(" ")})` : ""}: ${safeText(entry?.message ?? value, redact) || "No further detail supplied."}`;
  }));
}

function freshness(maxAgeHours: number | undefined) {
  if (maxAgeHours === undefined) return [];
  return [maxAgeHours === -1 ? "Freshness: cached content only." : "Freshness: Exa can fall back to older cached content; freshness is not guaranteed."];
}

type SearchOutcome = { pages: unknown[]; notices: string[] } | ExaError;
type Attribution = Map<string, Set<number>>;

function attribute(entries: Attribution, text: string, query: number) {
  let queries = entries.get(text);
  if (!queries) entries.set(text, queries = new Set());
  queries.add(query);
}

const queryLabel = (queries: Set<number>) => `[${[...queries].sort((a, b) => a - b).map((i) => `Q${i}`).join(", ")}]`;

export async function searchReport(client: ExaClient, queries: string[], options: RecordValue, maxAgeHours: number | undefined) {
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
  const sources = new Map<string, { url: string; title: string; publishedDate?: string; heading: string; label: string; versions: Attribution; evidence: Attribution; misses: Set<number> }>();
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
      const { title, date, publishedDate } = metadata(page, client.redact);
      const heading = `${title ? `${title} — ` : ""}${url}${date}`;
      let source = sources.get(key);
      if (!source) {
        source = { url, title, publishedDate, heading, label: title || url, versions: new Map(), evidence: new Map(), misses: new Set() };
        sources.set(key, source);
      } else {
        if (!source.title && title) source.title = title;
        if (!source.publishedDate && publishedDate) source.publishedDate = publishedDate;
      }
      attribute(source.versions, heading, i + 1);
      const highlights = excerpts(page, client.redact);
      if (!highlights.length) source.misses.add(i + 1);
      for (const text of highlights) attribute(source.evidence, text, i + 1);
    });
  }
  const errors = outcomes.flatMap((outcome, i) => outcome instanceof ExaError ? [{ index: i + 1, error: outcome }] : []);
  const names = queries.map((query, i) => {
    const result = outcomes[i];
    const outcome = result instanceof ExaError ? result.code : `${counts[i]} usable hits${result.pages.length > counts[i] ? ` (${result.pages.length - counts[i]} unusable hits omitted)` : ""}`;
    return `Q${i + 1}: ${outcome} — ${line(safeText(query, client.redact))}`;
  });
  const evidence: Evidence = {
    summary: ["Search queries", ...names],
    qualifications: [...errors.map(({ index, error }) => `Q${index} Error: ${describeError(error)}`), ...freshness(maxAgeHours),
      ...outcomes.flatMap((result) => result instanceof ExaError ? [] : result.notices)],
    title: "Sources and highlights",
    sources: [...sources.values()].map(({ label, heading, versions, evidence, misses }) => ({
      label, heading, notes: [
        ...(versions.size > 1 ? [...versions].map(([text, queries], i) => ({
          text: `${queryLabel(queries)} ${i === 0 ? "Source above" : `Also returned as: ${text}`}`,
        })) : []),
        ...[...evidence].map(([text, queries]) => ({ prefix: `${queryLabel(queries)} `, text })),
        ...(misses.size ? [{ prefix: `${queryLabel(misses)} `, text: "No highlight returned." }] : []),
      ],
    })),
  };
  const detailSources: ExaSourceDetail[] = [...sources.values()].map(({ url, title, publishedDate, evidence }) => {
    const firstTitle = detailText(title, TITLE_CAP);
    const firstSnippet = detailText(evidence.keys().next().value, SNIPPET_CAP);
    return {
      url,
      ...(firstTitle ? { title: firstTitle } : {}),
      ...(publishedDate ? { publishedDate } : {}),
      status: evidence.size > 0 ? "ok" : "empty",
      ...(firstSnippet ? { snippet: firstSnippet } : {}),
    };
  });
  return { evidence, sources: detailSources, errors, failed: errors.length === queries.length };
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

export async function fetchReport(client: ExaClient, urls: string[], focus: string | undefined, maxAgeHours: number | undefined) {
  const response = await client.post("/contents", {
    urls,
    ...(focus ? { highlights: { query: focus } } : { text: true }),
    ...(maxAgeHours === undefined ? {} : { maxAgeHours }),
  });
  const { data, requestId } = response;
  if (!Array.isArray(data.results) && !Array.isArray(data.statuses)) throw malformed(requestId);
  const pages = Array.from({ length: urls.length + 1 }, (): RecordValue[] => []);
  for (const raw of list(data.results)) {
    const page = record(raw);
    if (!page) continue;
    const byId = urls.findIndex((url) => matches(url, page.id));
    const i = byId >= 0 ? byId : urls.findIndex((url) => matches(url, page.url));
    pages[i >= 0 ? i : urls.length].push(page);
  }
  const statuses = list(data.statuses).map(record);
  const outcomes: string[] = [];
  const sources: Source[] = [];
  const detailSources: ExaSourceDetail[] = [];
  const errors: { index: number; error: ExaError }[] = [];
  let successes = 0;
  const content = (page: RecordValue) => focus ? excerpts(page, client.redact) : [safeText(page.text, client.redact)].filter(Boolean);
  const missing = focus ? "no focus evidence" : "no text returned";

  function notesFor(page: RecordValue, passages: string[], requested?: string): Note[] {
    const url = link(page.url, client.redact);
    const id = link(page.id, client.redact);
    const { title, date } = metadata(page, client.redact);
    return [
      ...(title || date ? [{ text: `Title: ${title || "[not supplied]"}${date}` }] : []),
      ...(url && url !== requested ? [{ text: `Returned URL: ${url}` }] : []),
      ...(id && id !== requested && id !== url ? [{ text: `Returned ID: ${id}` }] : []),
      ...(passages.length ? passages : [missing]).map((text, i) => ({ prefix: i ? "— " : undefined, text, sections: !focus })),
    ];
  }

  urls.forEach((url, i) => {
    const status = statuses.find((entry) => matches(url, entry?.id));
    const origin = status?.source === "cached" || status?.source === "crawled" ? ` (${status.source})` : "";
    const urlPages = pages[i].map((page) => ({ page, passages: content(page) }));
    const hasPassages = urlPages.some(({ passages }) => passages.length > 0);
    let summary: string;
    let detailStatus: ExaSourceDetail["status"];
    if (status?.status === "error") {
      summary = `failed${statusError(record(status.error))}${origin}`;
      detailStatus = "error";
      errors.push({ index: i + 1, error: new ExaError("fetch_failed", summary, undefined, requestId) });
    } else if (status?.status === "success" || urlPages.length) {
      successes++;
      summary = `${hasPassages ? "success" : missing}${origin}`;
      detailStatus = hasPassages ? "ok" : focus ? "focus_miss" : "empty";
    } else {
      summary = "no matching result/status";
      detailStatus = "error";
      errors.push({ index: i + 1, error: new ExaError("missing_result", summary, undefined, requestId) });
    }
    outcomes.push(`${i + 1}: ${summary}`);
    const safeUrl = link(url, client.redact);
    const heading = safeUrl || "[URL redacted]";
    const notes: Note[] = [{ text: summary }];
    urlPages.forEach(({ page, passages }, j) => {
      if (urlPages.length > 1 || status?.status === "error") notes.push({ text: `Returned result ${j + 1}${status?.status === "error" ? " despite crawler failure" : ""}:` });
      for (const note of notesFor(page, passages, url)) notes.push(note);
    });
    const firstMeta = urlPages.map(({ page }) => metadata(page, client.redact));
    const title = detailText(firstMeta.find((entry) => entry.title)?.title, TITLE_CAP);
    const publishedDate = firstMeta.find((entry) => entry.publishedDate)?.publishedDate;
    const snippet = detailText(urlPages.flatMap(({ passages }) => passages)[0], SNIPPET_CAP);
    if (safeUrl) {
      detailSources.push({
        url: safeUrl,
        ...(title ? { title } : {}),
        ...(publishedDate ? { publishedDate } : {}),
        status: detailStatus,
        ...(snippet ? { snippet } : {}),
      });
    }
    sources.push({ label: line(safeText(urlPages[0]?.page.title, client.redact)) || heading, heading, notes });
  });
  for (const page of pages[urls.length]) {
    const heading = "Unmatched returned result (not attributed to a requested URL)";
    const passages = content(page);
    const safeUrl = link(page.url, client.redact) || link(page.id, client.redact);
    const { title, publishedDate } = metadata(page, client.redact);
    const cleanTitle = detailText(title, TITLE_CAP);
    const snippet = detailText(passages[0], SNIPPET_CAP);
    if (safeUrl) {
      detailSources.push({
        url: safeUrl,
        ...(cleanTitle ? { title: cleanTitle } : {}),
        ...(publishedDate ? { publishedDate } : {}),
        status: passages.length > 0 ? "ok" : focus ? "focus_miss" : "empty",
        ...(snippet ? { snippet } : {}),
      });
    }
    sources.push({ label: line(safeText(page.title, client.redact)) || link(page.url, client.redact) || heading, heading, notes: notesFor(page, passages) });
  }
  const evidence: Evidence = {
    summary: ["Per-URL outcomes (input order)", ...outcomes, ...(errors.length && requestId ? [`Request ID: ${requestId}.`] : [])],
    qualifications: [...freshness(maxAgeHours), ...notices(response, client.redact)],
    title: focus ? "Focused highlights" : "Page text",
    sources,
  };
  return { evidence, sources: detailSources, errors, failed: !successes };
}
