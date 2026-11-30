import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describeError, ExaError, invalid, withExa, type ExaClient } from "./client.ts";
import { clip, line } from "./report.ts";
import { deepReport, fetchReport, searchReport, urlKey } from "./results.ts";

const MAX_QUERIES = 4;
const MAX_URLS = 7;
const QUERY_LENGTH = 600;
const CATEGORIES = ["company", "publication", "news", "personal site", "financial report", "people"] as const;
const object = { additionalProperties: false };
const query = Type.String({ minLength: 1, maxLength: QUERY_LENGTH });
const domains = Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 20 });
const date = Type.String({ format: "date-time", maxLength: 40 });
const age = Type.Optional(Type.Integer({ minimum: -1, maximum: 720, description: "Cache age in hours; -1 cache only, 0 live attempt. Older cached fallback is possible." }));

const searchParams = Type.Object({
  queries: Type.Array(query, { minItems: 1, maxItems: MAX_QUERIES, description: "Distinct natural-language searches, one per useful angle." }),
  objective: Type.String({ minLength: 1, maxLength: 4096, description: "Goal for this search turn; say which documents should rank first, which should be excluded, and what facts or figures to pull. Do not repeat a query." }),
  type: Type.Optional(Type.Enum(["auto", "lite"], { description: "Auto (default); lite is lower latency and index-only." })),
  numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "Results per query (default 4)." })),
  category: Type.Optional(Type.Enum(CATEGORIES)),
  includeDomains: Type.Optional(domains),
  excludeDomains: Type.Optional(domains),
  startPublishedDate: Type.Optional(date),
  endPublishedDate: Type.Optional(date),
  maxAgeHours: age,
}, object);

const fetchParams = Type.Object({
  urls: Type.Array(Type.String({ minLength: 1, maxLength: 2048 }), { minItems: 1, maxItems: MAX_URLS, description: "Known HTTP(S) URLs, only those worth reading." }),
  focus: Type.Optional(Type.String({ minLength: 1, maxLength: QUERY_LENGTH, description: "Question for focused highlights; omit for bounded page text." })),
  maxAgeHours: age,
}, object);

const deepParams = Type.Object({
  query: Type.String({ minLength: 1, maxLength: QUERY_LENGTH, description: "Research question and constraints." }),
  type: Type.Optional(Type.Enum(["deep", "deep-lite"], { description: "Deep (default); deep-lite for lighter synthesis." })),
  additionalQueries: Type.Optional(Type.Array(query, { minItems: 1, maxItems: 3, description: "Distinct seed queries for additional angles." })),
}, object);

function nonblank(value: string, field: string) {
  const trimmed = value.trim();
  if (!trimmed) invalid(`${field} must not be blank.`);
  return trimmed;
}

const comparison = (text: string) => line(text).toLowerCase();

function distinctQueries(values: string[], max: number) {
  if (values.length < 1 || values.length > max) invalid(`Provide 1–${max} queries.`);
  const distinct = new Map<string, string>();
  for (const value of values) {
    const text = nonblank(value, "Query");
    const key = comparison(text);
    if (!distinct.has(key)) distinct.set(key, text);
  }
  return [...distinct.values()];
}

function publishedDate(value: string) {
  const time = Date.parse(value);
  const day = value.slice(0, 10);
  const midnight = new Date(day + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.test(value) || !Number.isFinite(time) ||
      !Number.isFinite(midnight.valueOf()) || midnight.toISOString().slice(0, 10) !== day || value.slice(11, 13) === "24") {
    invalid("Publication dates must be valid ISO 8601 date-times with a timezone.");
  }
  return time;
}

function checkAge(maxAgeHours: number | undefined) {
  if (maxAgeHours !== undefined && (!Number.isInteger(maxAgeHours) || maxAgeHours < -1 || maxAgeHours > 720)) {
    invalid("maxAgeHours must be an integer from -1 to 720.");
  }
}

const limits = {
  SEARCH: { budget: 8000, ms: 30_000 },
  FETCH: { budget: 16000, ms: 30_000 },
  DEEP: { budget: 12000, ms: 120_000 },
};

type Report = { text: string; errors: { error: ExaError; index?: number }[]; failed: boolean };

async function execute(kind: keyof typeof limits, signal: AbortSignal | undefined, prepare: (budget: number) => (client: ExaClient) => Promise<Report>) {
  const { budget: fallback, ms } = limits[kind];
  const configured = process.env[`PI_EXA_${kind}_CHARS`];
  const n = configured && /^\d+$/.test(configured) ? Number(configured) : 0;
  const budget = n >= 1024 && n <= 64_000 ? n : fallback;
  let result: Report;
  try {
    if (signal?.aborted) throw new ExaError("cancelled", "Exa tool cancelled locally.");
    result = await withExa(getAgentDir(), ms, signal, prepare(budget));
  } catch (error) {
    const safe = error instanceof ExaError ? error : new ExaError("internal", "Exa tool failed locally.");
    result = { text: describeError(safe), errors: [{ error: safe }], failed: true };
  }
  return {
    content: [{ type: "text" as const, text: clip(result.text, budget) }],
    isError: result.failed,
    details: result.errors.length ? { errors: result.errors.map(({ index, error }) => ({ index, code: error.code, status: error.status, requestId: error.requestId })) } : undefined,
  };
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "pi_exa_search",
    label: "Exa search",
    description: "Discover ranked web sources with relevant excerpts returned in the same response.",
    promptSnippet: "Find sources with relevant highlights.",
    promptGuidelines: ["Use pi_exa_search to discover sources; refine thin results and read only promising URLs, not every hit."],
    parameters: searchParams,
    execute(_id, args, signal) {
      return execute("SEARCH", signal, (budget) => {
        const { type = "auto", numResults = 4, category, includeDomains, excludeDomains, startPublishedDate, endPublishedDate, maxAgeHours } = args;
        const queries = distinctQueries(args.queries, MAX_QUERIES);
        const objective = nonblank(args.objective, "Objective");
        if (queries.some((value) => comparison(value) === comparison(objective))) invalid("The objective must describe the search turn's goal, not repeat a query.");
        if (type === "lite" && maxAgeHours !== undefined) invalid("Lite does not support maxAgeHours; omit it or use auto.");
        checkAge(maxAgeHours);
        if ((category === "company" || category === "people") && (startPublishedDate || endPublishedDate)) invalid("Company and people categories do not support publication dates.");
        if (category === "people" && excludeDomains) invalid("The people category does not support excludeDomains.");
        const start = startPublishedDate !== undefined ? publishedDate(startPublishedDate) : -Infinity;
        const end = endPublishedDate !== undefined ? publishedDate(endPublishedDate) : Infinity;
        if (start > end) invalid("startPublishedDate must not be after endPublishedDate.");
        return (client) => searchReport(client, queries, {
          type, objective, numResults, category, includeDomains, excludeDomains, startPublishedDate, endPublishedDate,
          contents: { highlights: { maxCharacters: 1000 }, ...(maxAgeHours === undefined ? {} : { maxAgeHours }) },
        }, maxAgeHours, budget);
      });
    },
  });

  pi.registerTool({
    name: "pi_exa_fetch",
    label: "Exa fetch",
    description: "Read specific, already selected URLs, with focused excerpts or bounded page text.",
    promptSnippet: "Read known URLs for direct evidence.",
    parameters: fetchParams,
    execute(_id, args, signal) {
      return execute("FETCH", signal, (budget) => {
        if (args.urls.length < 1 || args.urls.length > MAX_URLS) invalid(`Provide 1–${MAX_URLS} URLs.`);
        const urls = new Map<string, string>();
        args.urls.forEach((value, i) => {
          const url = value.trim();
          const key = urlKey(url);
          if (!key) invalid(`URL ${i + 1} must be a valid HTTP(S) URL without credentials.`);
          if (!urls.has(key)) urls.set(key, url);
        });
        checkAge(args.maxAgeHours);
        const focus = args.focus === undefined ? undefined : nonblank(args.focus, "Focus");
        return (client) => fetchReport(client, [...urls.values()], focus, args.maxAgeHours, budget);
      });
    },
  });

  pi.registerTool({
    name: "pi_exa_deep_research",
    label: "Exa deep research",
    description: "Run one Exa deep search for multi-source synthesis, field grounding, and selected highlights. Slower and potentially more costly than search.",
    promptSnippet: "Synthesize evidence for complex research questions.",
    promptGuidelines: ["Use pi_exa_deep_research when discovering or reading individual sources is not enough; distinguish supplied grounding from uncited evidence."],
    parameters: deepParams,
    execute(_id, args, signal) {
      return execute("DEEP", signal, (budget) => {
        const query = nonblank(args.query, "Research question");
        const additional = args.additionalQueries && distinctQueries(args.additionalQueries, 3).filter((value) => comparison(value) !== comparison(query));
        return (client) => deepReport(client, {
          query, type: args.type ?? "deep", numResults: 6,
          ...(additional?.length ? { additionalQueries: additional } : {}),
          contents: { highlights: { maxCharacters: 1000 } },
          outputSchema: { type: "text", description: "Answer the research question. Preserve material disagreements, limitations, and uncertainty. Do not invent references." },
        }, budget);
      });
    },
  });
}
