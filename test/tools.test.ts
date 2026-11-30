import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import register from "../src/index.ts";

const SEARCH = "pi_exa_search";
const FETCH = "pi_exa_fetch";
const DEEP = "pi_exa_deep_research";
const KEY = "fake-credential-for-tests-only";
const objective = "Prefer official sources and extract dated measurements.";
const simple = { queries: ["battery efficiency in winter"], objective };
const json = (body: object, init?: ResponseInit) => Response.json(body, init);
const page = (path: string, ...highlights: string[]) => ({ url: `https://example.test/${path}`, highlights });
const empty = () => json({ results: [] });
type Definition = Parameters<ExtensionAPI["registerTool"]>[0];
type Call = { url: string; key: string | null; body: Record<string, unknown>; signal: AbortSignal };

function env(t: TestContext, name: string, value?: string) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

function setup(t: TestContext, respond: (call: Call) => Response | Promise<Response> = empty) {
  const calls: Call[] = [];
  env(t, "EXA_API_KEY", KEY);
  const definitions = new Map<string, Definition>();
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const call = { url, key: new Headers(init.headers).get("x-api-key"), body: JSON.parse(String(init.body)), signal: init.signal! };
    calls.push(call);
    // Do not accidentally enable a live request or follow a credential-bearing redirect.
    assert.match(url, /^https:\/\/api\.exa\.ai\/(search|contents)$/);
    assert.equal(init.redirect, "manual");
    assert.equal(init.method, "POST");
    return respond(call);
  });
  register({ registerTool(tool: Definition) { definitions.set(tool.name, tool); } } as ExtensionAPI);
  assert.equal(calls.length, 0, "registration must not probe Exa");
  async function run(name: string, args: object, signal?: AbortSignal) {
    const tool = definitions.get(name);
    assert.ok(tool);
    const result = await tool.execute("test-call", args, signal, undefined, {} as Parameters<Definition["execute"]>[4]);
    const text = result.content.map((item) => item.type === "text" ? item.text : "").join("\n");
    return { text, isError: result.isError, issues: (result.details as { errors?: { code: string; requestId?: string; index?: number }[] } | undefined)?.errors };
  }
  return { calls, definitions, run };
}

test("registers exactly the three compact definitions without changing other tools", (t) => {
  const { definitions } = setup(t);
  assert.deepEqual([...definitions.keys()], [SEARCH, FETCH, DEEP]);
  const characters = JSON.stringify([...definitions.values()]).length;
  assert.ok(characters <= 5000, `serialized definitions: ${characters} chars`);
});

test("search uses objective, nested highlights and filters; deduplicates and ranks fairly despite completion order", async (t) => {
  const first = Promise.withResolvers<Response>();
  const twoStarted = Promise.withResolvers<void>();
  const { calls, run } = setup(t, ({ body }) => {
    if (body.query === "Battery test data") return first.promise;
    twoStarted.resolve();
    return json({ results: [page("second", "Independent source"), page("shared", "Common excerpt", "Second angle")] });
  });
  const filters = { category: "publication", includeDomains: ["example.test/docs"], excludeDomains: ["spam.test"], startPublishedDate: "2025-01-01T00:00:00Z", endPublishedDate: "2026-01-01T00:00:00Z" };
  const result = run(SEARCH, { ...filters, queries: ["  Battery test data  ", "battery   TEST data", "Cold-weather field trials"], objective, maxAgeHours: 12 });
  await twoStarted.promise;
  first.resolve(json({ results: [page("shared#one", "Common excerpt", "First angle"), page("third", "Other study")], notices: [{ code: "RESTRICTIONS_RELAXED", path: "/query", message: "Some restrictions relaxed." }], warnings: [{ code: "EXAMPLE_WARNING", message: "Check filter use." }] }));
  const { text, isError } = await result;
  assert.equal(isError, false);
  assert.deepEqual(calls.map((call) => call.body), ["Battery test data", "Cold-weather field trials"].map((query) => ({ ...filters, query, objective, type: "auto", numResults: 4, contents: { highlights: { maxCharacters: 1000 }, maxAgeHours: 12 } })));
  assert.match(text, /Q1[^]*Battery test data[^]*Q2[^]*Cold-weather field trials/);
  assert.match(text, /shared#one[^]*\[Q1, Q2\] Common excerpt[^]*\[Q1\] First angle[^]*\[Q2\] Second angle[^]*\/second[^]*\/third/);
  assert.equal(text.match(/example\.test\/shared/g)?.length, 1);
  assert.match(text, /Q1 Notice.*Some restrictions relaxed/);
  assert.match(text, /Q1 Warning.*Check filter use/);
  assert.match(text, /freshness is not guaranteed/);
});

test("invalid search combinations and URL ranges fail locally; lite never sends freshness", async (t) => {
  const { calls, run } = setup(t);
  for (const bad of [
    { objective: "  BATTERY efficiency in winter " }, { objective: "   " }, { queries: Array(5).fill("query") },
    { type: "lite", maxAgeHours: -1 }, { maxAgeHours: 721 }, { maxAgeHours: 1.5 },
    { category: "people", excludeDomains: ["example.test"] }, { category: "company", startPublishedDate: "2025-01-01T00:00:00Z" },
    { category: "people", endPublishedDate: "2026-01-01T00:00:00Z" }, { startPublishedDate: "2025-02-29T00:00:00Z" },
    { startPublishedDate: "2026-02-01T00:00:00Z", endPublishedDate: "2026-01-01T00:00:00Z" },
  ]) {
    assert.equal((await run(SEARCH, { ...simple, ...bad })).issues?.[0].code, "invalid_input", JSON.stringify(bad));
  }
  for (const urls of [["file:///tmp/x"], ["https://user:pass@example.test"], ["https://"], Array(8).fill("https://example.test")]) {
    assert.equal((await run(FETCH, { urls })).issues?.[0].code, "invalid_input");
  }
  assert.equal(calls.length, 0);
  await run(SEARCH, { ...simple, type: "lite" });
  assert.equal(calls[0].body.type, "lite");
  assert.deepEqual(calls[0].body.contents, { highlights: { maxCharacters: 1000 } });
});

test("successful queries survive partial failure with input attribution and sanitized request ID", async (t) => {
  const { run } = setup(t, ({ body }) => body.query === "other battery evidence"
    ? json({ requestId: "partial-42", error: `server echoed ${KEY}` }, { status: 402 })
    : json({ results: [page("one", "A useful finding")] }));
  const result = await run(SEARCH, { ...simple, queries: [...simple.queries, "other battery evidence"] });
  assert.equal(result.isError, false);
  assert.match(result.text, /Q2 Error:.*payment.*partial-42/);
  assert.match(result.text, /\[Q1\] A useful finding/);
  assert.ok(!result.text.includes(KEY));
  assert.deepEqual(result.issues?.map(({ index, code, requestId }) => [index, code, requestId]), [[2, "billing", "partial-42"]]);
});

test("fetch uses one bounded batch; reconciles reordered mixed statuses without substituting text for a focus miss", async (t) => {
  const urls = ["https://example.test/a", "https://example.test/b", "https://example.test/c", "https://example.test/d"];
  const { calls, run } = setup(t, ({ body }) => body.highlights ? json({
    requestId: "contents-42",
    results: [{ ...page("resolved-c", "Specific claim"), id: urls[2] }, { ...page("a"), text: "UNREQUESTED FULL TEXT" }],
    statuses: [{ id: urls[1], status: "error", error: { tag: "CRAWL_NOT_FOUND", httpStatusCode: 404 } }, { id: urls[0], status: "success", source: "cached" }, { id: urls[2], status: "success", source: "crawled" }],
  }) : json({ results: [{ url: urls[0], text: "Requested page text" }] }));
  const result = await run(FETCH, { urls: [...urls, urls[2] + "#duplicate"], focus: "What did they measure?", maxAgeHours: 0 });
  assert.deepEqual(calls.map(({ url, body }) => [url, body]), [["https://api.exa.ai/contents", { urls, highlights: { query: "What did they measure?" }, maxAgeHours: 0 }]]);
  assert.equal(result.isError, false);
  assert.match(result.text, /1: no focus evidence \(cached\)[^]*2: failed CRAWL_NOT_FOUND \(404\)[^]*3: success \(crawled\)[^]*4: no matching result\/status/);
  assert.match(result.text, /contents-42[^]*\/c[^]*Returned URL: https:\/\/example.test\/resolved-c\nSpecific claim/);
  assert.deepEqual(result.issues?.map(({ index, code, requestId }) => [index, code, requestId]), [[2, "fetch_failed", "contents-42"], [4, "missing_result", "contents-42"]]);
  assert.doesNotMatch(result.text, /UNREQUESTED FULL TEXT/);
  const full = await run(FETCH, { urls: [urls[0]], maxAgeHours: -1 });
  assert.deepEqual(calls[1].body, { urls: [urls[0]], text: { maxCharacters: 5500 }, maxAgeHours: -1 });
  assert.match(full.text, /cached content only[^]*Requested page text/);
});

test("deep asks Exa for text synthesis and renders supplied field grounding apart from retrieved evidence", async (t) => {
  const query = "Why did results disagree?";
  const { calls, run } = setup(t, () => json({
    results: [page("uncited", "Retrieved but not cited"), page("study", "Independent corroboration")],
    notices: [{ code: "FALLBACK", message: "Some requested sources were not available." }],
    output: { content: "Different cohorts; the evidence is limited.", grounding: [
      { field: "content", confidence: "medium", citations: [{ title: "Primary study", url: "https://example.test/study" }, { title: "INVALID CITATION", url: "javascript:alert(1)" }] },
      { field: "exceptions", citations: [] },
    ] },
  }));
  const result = await run(DEEP, { query, type: "deep-lite", additionalQueries: ["Compare study designs", "compare study designs", query] });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/search$/);
  assert.equal(calls[0].body.type, "deep-lite");
  assert.deepEqual(calls[0].body.additionalQueries, ["Compare study designs"]);
  assert.equal((calls[0].body.outputSchema as { type: string }).type, "text");
  assert.match(result.text, /Exa synthesis\nDifferent cohorts; the evidence is limited./);
  assert.match(result.text, /content; Exa confidence: medium: Primary study — https:\/\/example\.test\/study/);
  assert.match(result.text, /exceptions: no usable citation supplied./);
  assert.match(result.text, /Some requested sources were not available/);
  assert.match(result.text, /not necessarily cited[^]*\/uncited\nRetrieved but not cited/);
  assert.doesNotMatch(result.text, /INVALID CITATION|javascript:/);
  await run(DEEP, { query });
  assert.equal(calls[1].body.type, "deep");
  assert.ok(!("additionalQueries" in calls[1].body));
});

test("total text budgets include notices, use leftover room and preserve complete links and truncation markers", async (t) => {
  const payload = "Long evidence. ".repeat(2200);
  const { run } = setup(t, ({ url, body }) => json({
    results: [body.urls ? { ...page("linked"), text: payload } : page("linked", payload)],
    notices: [{ code: "QUALIFIED", message: `Scope limited. ${payload}` }],
    ...(url.endsWith("search") && body.outputSchema ? { output: { content: payload, grounding: [{ field: "content", citations: [page("citation")] }] } } : {}),
  }));
  for (const [tool, args, suffix, defaultBudget] of [[SEARCH, simple, "SEARCH", 8000], [FETCH, { urls: ["https://example.test/linked"] }, "FETCH", 16000], [DEEP, { query: "test research" }, "DEEP", 12000]] as const) {
    const key = `PI_EXA_${suffix}_CHARS`;
    env(t, key);
    for (const limit of [defaultBudget, 1024]) {
      if (limit === 1024) process.env[key] = "1024";
      const { text } = await run(tool, args);
      assert.ok(text.length <= limit, `${tool}: ${text.length} > ${limit}`);
      assert.match(text, /https:\/\/example\.test\/linked\n/);
      assert.match(text, /QUALIFIED.*Scope limited/);
      assert.match(text, /\[truncated\]/);
      if (tool === DEEP) assert.match(text, /https:\/\/example\.test\/citation/);
    }
  }
});

test("small budgets retain every query label and URL outcome even when entries must be omitted", async (t) => {
  env(t, "PI_EXA_SEARCH_CHARS", "1024");
  env(t, "PI_EXA_FETCH_CHARS", "1024");
  const urls = Array.from({ length: 7 }, (_, i) => `https://example.test/${i}/${"x".repeat(1500)}`);
  const { run } = setup(t, ({ body }) => body.urls ? json({
    results: [], requestId: "request-1",
    statuses: urls.map((id) => ({ id, status: "error", error: { tag: "CRAWL_LIVECRAWL_TIMEOUT", httpStatusCode: 408 } })),
  }) : json({ results: [page("source", "Evidence")] }));
  const queries = Array.from({ length: 4 }, (_, i) => `Angle ${i + 1} ${"long query ".repeat(34)}`);
  const search = await run(SEARCH, { queries, objective });
  for (let i = 1; i <= 4; i++) assert.match(search.text, new RegExp(`Q${i}: 1 usable hits — Angle ${i}`));
  const fetched = await run(FETCH, { urls });
  assert.equal(fetched.isError, true);
  assert.ok(fetched.text.length <= 1024);
  assert.match(fetched.text, /7: failed CRAWL_LIVECRAWL_TIMEOUT \(408\)[^]*request-1/);
  assert.match(fetched.text, /7 entries omitted/);
  assert.doesNotMatch(fetched.text, /https:\/\/example.test/);
});

test("key lookup is read-only, scoped to the agent directory, and explicit nonempty env wins", async (t) => {
  const { calls, run } = setup(t);
  const root = await mkdtemp(join(tmpdir(), "pi-exa-auth-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  env(t, "PI_CODING_AGENT_DIR", root);
  const dir = join(root, "extensions");
  await mkdir(dir);
  await writeFile(join(dir, "pi-exa-tools.env"), "EXA_API_KEY=wrong-old-file\n", { mode: 0o600 });
  await writeFile(join(root, "auth.json"), '{"exa":{"key":"wrong-auth-json"}}', { mode: 0o600 });
  delete process.env.EXA_API_KEY;
  const missing = await run(SEARCH, simple);
  assert.equal(missing.issues?.[0].code, "missing_key");
  assert.match(missing.text, /EXA_API_KEY.*extensions\/pi-exa.env.*0600/);
  assert.equal(calls.length, 0);
  await writeFile(join(dir, "pi-exa.env"), 'NOT_EXA=do-not-import\nexport EXA_API_KEY="file-fixture" # comment\n', { mode: 0o600 });
  process.env.EXA_API_KEY = "  ";
  await run(SEARCH, simple);
  assert.equal(calls[0].key, "file-fixture");
  assert.notEqual(process.env.NOT_EXA, "do-not-import");
  process.env.EXA_API_KEY = KEY;
  await run(SEARCH, simple);
  assert.equal(calls[1].key, KEY);
});

test("errors, notices, content, IDs, redirects and abort reasons do not disclose the key or raw exceptions", async (t) => {
  const { calls, run } = setup(t, ({ body }) => {
    switch (body.query) {
      case "auth": return json({ error: `secret=${KEY}`, requestId: `unsafe-${KEY}` }, { status: 401, headers: { "x-request-id": "header-auth" } });
      case "billing": return json({ error: KEY, tag: "NO_MORE_CREDITS", requestId: "bill-1" }, { status: 402 });
      case "timeout": return json({ error: KEY }, { status: 504 });
      case "malformed": return new Response(KEY, { headers: { "x-request-id": "mal-1" } });
      case "shape": return json({ results: "not an array", requestId: "shape-1" });
      case "network": throw new Error(`Sensitive raw error ${KEY}`);
      case "redirect": return new Response(null, { status: 307, headers: { location: `https://untrusted.test/${KEY}` } });
      default: return json({ notices: [{ message: `Service reflected ${KEY}` }], results: [page(KEY, "discard"), page("safe", `Text includes ${KEY}`)] });
    }
  });
  for (const [query, code, id] of [["auth", "auth", "header-auth"], ["billing", "billing", "bill-1"], ["timeout", "timeout"], ["malformed", "malformed_response", "mal-1"], ["shape", "malformed_response", "shape-1"], ["network", "network"], ["redirect", "redirect"]]) {
    const result = await run(SEARCH, { queries: [query], objective });
    assert.equal(result.isError, true);
    assert.equal(result.issues?.[0].code, code);
    assert.equal(result.issues?.[0].requestId, id);
    assert.doesNotMatch(JSON.stringify(result), /secret=|Sensitive raw error|untrusted\.test/);
    assert.ok(!JSON.stringify(result).includes(KEY));
  }
  const response = await run(SEARCH, { queries: [KEY], objective });
  assert.ok(!response.text.includes(KEY));
  assert.match(response.text, /Service reflected \[redacted\][^]*\/safe\n\[Q1\] Text includes \[redacted\]/);
  const cancelled = await run(SEARCH, simple, AbortSignal.abort(new Error(KEY)));
  assert.equal(cancelled.issues?.[0].code, "cancelled");
  assert.ok(!JSON.stringify(cancelled).includes(KEY));
  assert.equal(calls.length, 8, "ambiguous errors and redirects did not replay");
});

test("at most one retry on 429 or documented overload; Retry-After fits the same deadline", async (t) => {
  const { calls, run } = setup(t, ({ body }) => {
    if (body.query === "long wait") return json({}, { status: 429, headers: { "retry-after": "600" } });
    if (body.query === "ambiguous 503") return new Response("Bad gateway", { status: 503 });
    if (body.query === "shed before processing") return json({ tag: "SERVICE_OVERLOADED" }, { status: 503, headers: { "retry-after": "0" } });
    return json({}, { status: 429, headers: { "retry-after": "Thu, 01 Jan 1970 00:00:01 GMT" } });
  });
  for (const [query, sent, code] of [["long wait", 1, "rate_limit"], ["ambiguous 503", 1, "unavailable"], ["shed before processing", 2, "unavailable"], ["rate limited", 2, "rate_limit"]] as const) {
    const result = await run(SEARCH, { queries: [query], objective });
    assert.equal(calls.filter((call) => call.body.query === query).length, sent);
    assert.equal(result.issues?.[0].code, code);
  }
});

test("cancellation interrupts retry backoff", async (t) => {
  const waiting = Promise.withResolvers<void>();
  const { calls, run } = setup(t, () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); waiting.resolve(); } });
    return new Response(body, { status: 429, headers: { "retry-after": "1", "x-request-id": "backoff" } });
  });
  const controller = new AbortController();
  const response = run(SEARCH, simple, controller.signal);
  await waiting.promise;
  await setImmediate();
  controller.abort();
  assert.equal((await response).issues?.[0].requestId, "backoff");
  assert.equal((await response).issues?.[0].code, "cancelled");
  assert.equal(calls.length, 1);
});

test("global three-slot queue spans calls, skips cancelled waiters, and holds slots until the body ends", async (t) => {
  const three = Promise.withResolvers<void>();
  const four = Promise.withResolvers<void>();
  const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  const controller = new AbortController();
  const { run, calls } = setup(t, () => new Response(new ReadableStream<Uint8Array>({ start(body) {
    bodies.push(body);
    if (bodies.length === 3) three.resolve();
    if (bodies.length === 4) four.resolve();
  } })));
  const finish = (body: ReadableStreamDefaultController<Uint8Array>) => {
    body.enqueue(new TextEncoder().encode('{"results":[]}'));
    body.close();
  };
  const search = run(SEARCH, { ...simple, queries: ["one query", "second query", "third query"] });
  await three.promise;
  const cancelled = run(FETCH, { urls: ["https://example.test/drop"] }, controller.signal);
  const survives = run(DEEP, { query: "waiting deep query" });
  await setImmediate();
  assert.equal(calls.length, 3);
  controller.abort();
  assert.equal((await cancelled).issues?.[0].code, "cancelled");
  finish(bodies[0]);
  await four.promise;
  assert.equal(calls[3].body.query, "waiting deep query");
  for (const body of bodies.slice(1)) finish(body);
  await Promise.all([search, survives]);
  assert.equal(calls.length, 4);
});

test("30s search and 120s deep deadlines cancel active response reads and retain the request ID", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let number = 0;
  let readsCancelled = 0;
  const two = Promise.withResolvers<void>();
  const { run, calls } = setup(t, () => new Response(new ReadableStream<Uint8Array>({
    start() { if (++number === 2) two.resolve(); },
    cancel() { readsCancelled++; },
  }), { headers: { "x-request-id": `stalled-${number}` } }));
  const search = run(SEARCH, simple);
  const deep = run(DEEP, { query: "Long research" });
  await two.promise;
  await setImmediate();
  t.mock.timers.tick(30_000);
  const first = await search;
  assert.equal(first.issues?.[0].code, "timeout");
  assert.equal(first.issues?.[0].requestId, "stalled-1");
  assert.equal(readsCancelled, 1);
  assert.equal(calls[1].signal.aborted, false);
  t.mock.timers.tick(90_000);
  assert.equal((await deep).issues?.[0].code, "timeout");
  assert.equal(readsCancelled, 2);
  assert.equal(calls.length, 2);
});
