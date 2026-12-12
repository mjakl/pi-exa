import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import register, { type ExaToolDetails } from "../src/index.ts";

const SEARCH = "pi_exa_search";
const FETCH = "pi_exa_fetch";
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
  const temp = mkdtempSync(join(tmpdir(), "pi-exa-test-"));
  env(t, "TMPDIR", temp);
  let close!: () => Promise<void>;
  let activeTools: string[] = [];
  let beforeStart!: (event: { systemPrompt: string; systemPromptOptions?: { sections: Record<string, string> } }) => { systemPrompt?: string } | undefined;
  register({
    registerTool(tool: Definition) { definitions.set(tool.name, tool); },
    getActiveTools() { return activeTools; },
    on(event: string, handler: unknown) {
      if (event === "session_shutdown") close = handler as typeof close;
      if (event === "before_agent_start") beforeStart = handler as typeof beforeStart;
    },
  } as ExtensionAPI);
  t.after(async () => {
    await close?.();
    await rm(temp, { force: true, recursive: true });
  });
  assert.equal(calls.length, 0, "registration must not probe Exa");
  async function run(name: string, args: object, signal?: AbortSignal) {
    const tool = definitions.get(name);
    assert.ok(tool);
    const result = await tool.execute("test-call", args, signal, undefined, {} as Parameters<Definition["execute"]>[4]);
    const text = result.content.map((item) => item.type === "text" ? item.text : "").join("\n");
    const details = result.details as ExaToolDetails | undefined;
    return { text, isError: result.isError, details, issues: details?.errors };
  }
  return { calls, definitions, run, temp, close, beforeStart, setActiveTools(names: string[]) { activeTools = names; } };
}

test("registers only search and fetch, both inactive by default with compact definitions", (t) => {
  const { definitions } = setup(t);
  assert.deepEqual([...definitions.keys()], [SEARCH, FETCH]);
  for (const tool of definitions.values()) assert.equal(tool.defaultActive, false, tool.name);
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
  assert.deepEqual(calls.map((call) => call.body), ["Battery test data", "Cold-weather field trials"].map((query) => ({ ...filters, query, objective, type: "auto", numResults: 4, contents: { highlights: true, maxAgeHours: 12 } })));
  assert.match(text, /Q1[^]*Battery test data[^]*Q2[^]*Cold-weather field trials/);
  assert.match(text, /shared#one[^]*\[Q1, Q2\] Common excerpt[^]*\[Q1\] First angle[^]*\[Q2\] Second angle[^]*\/second[^]*\/third/);
  assert.match(text, /\[Q2\] Also returned as: https:\/\/example\.test\/shared\n/);
  assert.deepEqual([...text.matchAll(/^Source (\d+):/gm)].map(([, id]) => id), ["1", "2", "3"]);
  assert.match(text, /Q1 Notice.*Some restrictions relaxed/);
  assert.match(text, /Q1 Warning.*Check filter use/);
  assert.match(text, /freshness is not guaranteed/);
});

test("invalid search combinations and URL ranges fail locally; lite never sends freshness", async (t) => {
  const { calls, run } = setup(t);
  for (const bad of [
    { type: "deep" }, { type: "deep-lite" },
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
  assert.deepEqual(calls[0].body.contents, { highlights: true });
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
  assert.deepEqual(calls[1].body, { urls: [urls[0]], text: true, maxAgeHours: -1 });
  assert.match(full.text, /cached content only[^]*Requested page text/);
});

function overflowPath(text: string) {
  const header = text.split("\n")[0];
  const match = /^PARTIAL PREVIEW — more data exists: (\d+)\/(\d+) report characters shown\. File: (.+)\. Use Pi read\(offset=start, limit=end−start\+1\) without another Exa request\.$/.exec(header);
  assert.ok(match, header);
  assert.ok(Number(match[1]) < Number(match[2]));
  return JSON.parse(match[3]) as string;
}

function rangeLines(file: string, start: string, end: string) {
  const rows = file.split("\n");
  assert.ok(Number(start) >= 1 && Number(end) <= rows.length && Number(start) <= Number(end));
  return rows.slice(Number(start) - 1, Number(end)).join("\n");
}

test("complete evidence fits at the exact cap without creating temp files; the notice counts toward the cap", async (t) => {
  const tail = "boundary — final caveat";
  const { run, temp } = setup(t, () => json({ results: [page("exact", `${"A line of evidence.\n".repeat(60)}${tail}`)] }));
  env(t, "PI_EXA_SEARCH_CHARS", "64000");
  const first = await run(SEARCH, simple);
  assert.match(first.text, /^COMPLETE EVIDENCE/);
  assert.ok(first.text.endsWith(tail));
  process.env.PI_EXA_SEARCH_CHARS = String(first.text.length);
  assert.equal((await run(SEARCH, simple)).text, first.text);
  assert.deepEqual(await readdir(temp), [], "exactly fitting evidence must not touch storage");
  process.env.PI_EXA_SEARCH_CHARS = String(first.text.length - 1);
  const clipped = await run(SEARCH, simple);
  assert.ok(clipped.text.length <= first.text.length - 1);
  assert.ok((await readFile(overflowPath(clipped.text), "utf8")).endsWith(tail));
});

test("search overflow keeps all deduped passages, per-query qualifications and the last of many sources", async (t) => {
  const passage = "Measured under controlled conditions. ".repeat(120);
  const warning = "Limits on applicability. ".repeat(500) + "Final warning: not generalizable.";
  const { calls, run } = setup(t, ({ body }) => {
    const q = Number(String(body.query).at(-1));
    return json({
      results: [{ ...page(`shared#angle${q}`, "Identical passage", `${passage}Distinct late caveat for Q${q}.`), title: `Title for angle ${q}` },
        ...Array.from({ length: 9 }, (_, i) => page(`q${q}-${i}`, `Q${q} source ${i} ${passage}`))],
      warnings: [{ code: "SCOPE", path: "/contents", message: `${warning} Q${q}` }],
    });
  });
  const args = { queries: ["angle 1", "angle 2", "angle 3", "angle 4"], objective, numResults: 10 };
  env(t, "PI_EXA_SEARCH_CHARS");
  const normal = await run(SEARCH, args);
  assert.ok(normal.text.length <= 8000);
  overflowPath(normal.text);
  process.env.PI_EXA_SEARCH_CHARS = "1024";
  const result = await run(SEARCH, args);
  assert.ok(result.text.length <= 1024);
  assert.match(result.text, /Q1 Warning \(SCOPE \/contents\): Limits on applicability/);
  const file = await readFile(overflowPath(result.text), "utf8");
  const [, from, to] = /full index: lines (\d+)–(\d+)/.exec(result.text)!;
  const rows = rangeLines(file, from, to).split("\n");
  assert.equal(rows.length, 37);
  for (const [i, row] of rows.entries()) {
    const [, n, start, end] = /^Source (\d+) lines (\d+)–(\d+)/.exec(row)!;
    assert.equal(Number(n), i + 1);
    const source = rangeLines(file, start, end);
    assert.match(source, new RegExp(`^Source ${n}:`));
    assert.ok(!source.includes(`\nSource ${Number(n) + 1}:`));
    if (i === 0) {
      assert.match(source, /\[Q1, Q2, Q3, Q4\] Identical passage/);
      for (let q = 1; q <= 4; q++) assert.match(source, new RegExp(`Title for angle ${q}[^]*Distinct late caveat for Q${q}`));
    }
    if (i === 36) assert.match(source, /Q4 source 8/);
  }
  assert.match(file, /Final warning: not generalizable\. Q4/);
  assert.equal(calls.length, 8, "one request per query, none for saving or reading");
});

test("fetch overflow keeps full returned text, late sections, source provenance and mixed outcomes", async (t) => {
  const urls = ["https://example.test/paper", "https://example.test/crawl-failed", "https://example.test/missing"];
  const code = "    schedule = [1, 2, 4]\n\tstep()";
  const tail = "The warmup lasted 2,000 steps. Not tested on children.";
  const wide = "📚".repeat(9400);
  const paper = `# Introduction\n${"Opening evidence.\n".repeat(100)}\n\`\`\`md\n# Not a section\n\`\`\`\n\n## Details\n${wide}\n\n## Schedule and caveats\n${code}\n${tail}`;
  const { run, calls } = setup(t, () => json({
    requestId: "batch-1",
    results: [{ id: urls[0], url: "https://example.test/resolved", title: "A paper", text: paper },
      { url: urls[0], title: "Another version", text: "Distinct returned full text" },
      { url: urls[1], text: "Returned despite failure" }, { url: "https://example.test/unmatched", text: "Unmatched evidence" }],
    statuses: [{ id: urls[0], status: "success", source: "cached" }, { id: urls[1], status: "error", error: { tag: "CRAWL_NOT_FOUND", httpStatusCode: 404 } }],
    notices: [{ message: "Partial crawl; verify applicability." }], warnings: [{ message: `Do not quote the credential ${KEY}.` }],
  }));
  env(t, "PI_EXA_FETCH_CHARS");
  const { text, issues } = await run(FETCH, { urls });
  assert.ok(text.length <= 16000);
  const path = overflowPath(text);
  assert.deepEqual(issues?.map(({ index, code }) => [index, code]), [[2, "fetch_failed"], [3, "missing_result"]]);
  const file = await readFile(path, "utf8");
  const [, start, end] = /Source 1 § lines (\d+)–(\d+) — Schedule and caveats/.exec(text)!;
  assert.equal(rangeLines(file, start, end), `## Schedule and caveats\n${code}\n${tail}`);
  assert.doesNotMatch(file, /§ lines .*Not a section|�/);
  assert.ok(file.replaceAll("↩\n", "").includes(paper), "wrapping and UTF-8 preserve the full paper");
  assert.match(file, /cached[^]*CRAWL_NOT_FOUND[^]*no matching result\/status[^]*batch-1[^]*Partial crawl; verify applicability[^]*credential \[redacted\]/);
  assert.match(file, /Returned URL: https:\/\/example\.test\/resolved[^]*Another version[^]*Distinct returned full text[^]*Returned despite failure[^]*Unmatched returned result[^]*Unmatched evidence/);
  assert.ok(!file.includes(KEY));
  assert.deepEqual(calls.map(({ body }) => body), [{ urls, text: true }]);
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
  const file = await readFile(overflowPath(fetched.text), "utf8");
  assert.ok(file.replaceAll("↩\n", "").includes(`Source 7: ${urls[6]}\n`));
  assert.doesNotMatch(fetched.text, /Source 7: https:\/\/example\.test\/6\//);
});

test("focused overflow stores only returned highlights, including explicit focus misses", async (t) => {
  const urls = ["https://example.test/one", "https://example.test/two"];
  const { run, calls } = setup(t, () => json({ results: [
    { url: urls[0], highlights: ["Relevant excerpt. ".repeat(1100) + "Late focused passage.", "A distinct focused caveat."], text: "NOT REQUESTED A" },
    { url: urls[1], text: "NOT REQUESTED B" },
  ] }));
  env(t, "PI_EXA_FETCH_CHARS", "1024");
  const { text } = await run(FETCH, { urls, focus: "Was the result replicated?" });
  assert.ok(text.length <= 1024);
  assert.match(text, /2: no focus evidence/);
  const file = await readFile(overflowPath(text), "utf8");
  assert.match(file.replaceAll("↩\n", ""), /Focused highlights[^]*Late focused passage\.\n— A distinct focused caveat\.\n\nSource 2:[^]*no focus evidence/);
  assert.doesNotMatch(text + file, /NOT REQUESTED/);
  assert.deepEqual(calls.map(({ body }) => body), [{ urls, highlights: { query: "Was the result replicated?" } }]);
});

test("overflow is private, survives other calls, reaps expired leftovers and is released on shutdown", async (t) => {
  const { run, close, temp } = setup(t, () => json({ results: [page("private", "Long private evidence. ".repeat(900))] }));
  env(t, "PI_EXA_SEARCH_CHARS", "1024");
  const first = overflowPath((await run(SEARCH, simple)).text);
  const dir = dirname(first);
  const root = dirname(dir);
  assert.deepEqual((await Promise.all([root, dir, first].map((path) => stat(path)))).map(({ mode }) => mode & 0o777), [0o700, 0o700, 0o600]);
  const stale = await mkdtemp(join(root, "report-"));
  await writeFile(join(stale, "evidence.md"), "old evidence", { mode: 0o600 });
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await utimes(stale, old, old);
  const unrelated = join(temp, "unrelated.md");
  await writeFile(unrelated, "retain me");
  const symlinkDir = join(root, "report-LinkMe");
  await symlink(temp, symlinkDir);
  const [second, third] = await Promise.all([run(SEARCH, simple), run(SEARCH, simple)]);
  const secondPath = overflowPath(second.text);
  const thirdPath = overflowPath(third.text);
  assert.equal(new Set([first, secondPath, thirdPath]).size, 3);
  assert.equal(await readFile(first, "utf8").then((s) => s.includes("Long private evidence.")), true);
  await assert.rejects(stat(stale), { code: "ENOENT" });
  await close();
  for (const path of [first, secondPath, thirdPath]) await assert.rejects(stat(path), { code: "ENOENT" });
  assert.deepEqual(await readdir(root), ["report-LinkMe"]);
  assert.equal(await readFile(unrelated, "utf8"), "retain me");
});

test("an unusable temp location returns bounded unsaved partial evidence, without raw filesystem errors or a path", async (t) => {
  const { calls, run, temp } = setup(t, () => json({ results: [page("one", "Evidence. ".repeat(2500))] }));
  const unusable = join(temp, "private-blocking-file");
  await writeFile(unusable, "untouched");
  process.env.TMPDIR = unusable;
  env(t, "PI_EXA_SEARCH_CHARS", "1024");
  const result = await run(SEARCH, simple);
  assert.ok(result.text.length <= 1024);
  assert.match(result.text, /^PARTIAL PREVIEW .*Could not save private evidence file; omitted data is not available locally\./);
  assert.match(result.text, /Evidence\. /);
  assert.doesNotMatch(JSON.stringify(result), /private-blocking-file|ENOENT|File:|Use Pi read/);
  assert.equal(result.isError, true);
  assert.deepEqual(result.issues?.map(({ code }) => code), ["overflow_save"]);
  assert.equal(await readFile(unusable, "utf8"), "untouched");
  assert.equal(calls.length, 1);
});

test("oversized HTTP replies explicitly qualify surviving evidence without creating a misleading file", async (t) => {
  const { run, temp } = setup(t, ({ body }) => body.query === "large reply"
    ? json({ results: [page("large", "A".repeat(2 * 1024 * 1024))] }, { headers: { "x-request-id": "too-big" } })
    : json({ results: [page("small", "Retained evidence")] }));
  const result = await run(SEARCH, { ...simple, queries: [...simple.queries, "large reply"] });
  assert.equal(result.isError, false);
  assert.match(result.text, /Retained evidence/);
  assert.match(result.text, /2 MiB safety limit; no evidence from this response was retained\. Request ID: too-big/);
  assert.deepEqual(result.issues?.map(({ index, code }) => [index, code]), [[2, "response_too_large"]]);
  assert.deepEqual(await readdir(temp), []);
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
  const keptUrls = ["https://example.test/keep"];
  const survives = run(FETCH, { urls: keptUrls });
  await setImmediate();
  assert.equal(calls.length, 3);
  controller.abort();
  assert.equal((await cancelled).issues?.[0].code, "cancelled");
  finish(bodies[0]);
  await four.promise;
  assert.equal(calls[3].url, "https://api.exa.ai/contents");
  assert.deepEqual(calls[3].body.urls, keptUrls);
  for (const body of bodies.slice(1)) finish(body);
  await Promise.all([search, survives]);
  assert.equal(calls.length, 4);
});

test("both tools cancel stalled response reads at 30s and retain request IDs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let number = 0;
  let readsCancelled = 0;
  const two = Promise.withResolvers<void>();
  const { run, calls } = setup(t, () => new Response(new ReadableStream<Uint8Array>({
    start() { if (++number === 2) two.resolve(); },
    cancel() { readsCancelled++; },
  }), { headers: { "x-request-id": `stalled-${number}` } }));
  const search = run(SEARCH, simple);
  const fetched = run(FETCH, { urls: ["https://example.test/stalled"] });
  await two.promise;
  await setImmediate();
  t.mock.timers.tick(29_999);
  assert.ok(calls.every(({ signal }) => !signal.aborted));
  t.mock.timers.tick(1);
  assert.ok(calls.every(({ signal }) => signal.aborted));
  for (const [i, response] of (await Promise.all([search, fetched])).entries()) {
    assert.equal(response.issues?.[0].code, "timeout");
    assert.equal(response.issues?.[0].requestId, `stalled-${i + 1}`);
  }
  assert.equal(readsCancelled, 2);
  assert.equal(calls.length, 2);
});

test("before_agent_start restores active tool guidelines for custom prompts via sections.exa and legacy fallback", (t) => {
  const { definitions, beforeStart, setActiveTools } = setup(t);
  const [searchRule, previewRule] = definitions.get(SEARCH)!.promptGuidelines!;
  const [fetchRule] = definitions.get(FETCH)!.promptGuidelines!;

  // Inactive tools add nothing.
  const inactiveSections: Record<string, string> = { other: "Keep." };
  assert.equal(beforeStart({ systemPrompt: "Custom prompt.", systemPromptOptions: { sections: inactiveSections } }), undefined);
  assert.deepEqual(inactiveSections, { other: "Keep." });

  // Search only: search + preview, no fetch.
  setActiveTools(["read", SEARCH]);
  const searchSections: Record<string, string> = {};
  assert.equal(beforeStart({ systemPrompt: "Custom prompt.", systemPromptOptions: { sections: searchSections } }), undefined);
  assert.equal(searchSections.exa, `- ${searchRule}\n- ${previewRule}`);

  // Fetch only: fetch + preview, no search.
  setActiveTools(["read", FETCH]);
  const fetchSections: Record<string, string> = {};
  assert.equal(beforeStart({ systemPrompt: "Custom prompt.", systemPromptOptions: { sections: fetchSections } }), undefined);
  assert.equal(fetchSections.exa, `- ${fetchRule}\n- ${previewRule}`);

  // Both active: all three rules, preview deduplicated, sibling sections preserved.
  setActiveTools(["read", SEARCH, FETCH]);
  const bothSections: Record<string, string> = { other: "Keep." };
  assert.equal(beforeStart({ systemPrompt: "Custom prompt.", systemPromptOptions: { sections: bothSections } }), undefined);
  assert.deepEqual(bothSections, {
    other: "Keep.",
    exa: `- ${searchRule}\n- ${fetchRule}\n- ${previewRule}`,
  });

  // Default prompt already containing the rules is left untouched.
  const alreadyPresent = `Default prompt\n- ${searchRule}\n- ${fetchRule}\n- ${previewRule}`;
  const untouchedSections: Record<string, string> = {};
  assert.equal(beforeStart({ systemPrompt: alreadyPresent, systemPromptOptions: { sections: untouchedSections } }), undefined);
  assert.deepEqual(untouchedSections, {});

  // Legacy hosts without structured sections receive appended text and stay idempotent.
  const fallback = beforeStart({ systemPrompt: "Custom prompt." });
  assert.equal(fallback?.systemPrompt, `Custom prompt.\n\nExa research tools:\n- ${searchRule}\n- ${fetchRule}\n- ${previewRule}`);
  assert.equal(beforeStart({ systemPrompt: fallback!.systemPrompt! }), undefined);
});

test("search and fetch emit compact, redacted version-1 structured details including overflow paths", async (t) => {
  const longTitle = `${"A".repeat(260)} title`;
  const longSnippet = `${"B".repeat(1200)} snippet`;
  const { run, temp } = setup(t, ({ url }) => {
    if (url.endsWith("/search")) {
      return json({
        results: [
          {
            url: "https://example.test/dated",
            title: longTitle,
            publishedDate: "2026-04-15T10:30:00Z",
            highlights: [longSnippet, "Second highlight"],
          },
          {
            url: "https://example.test/no-highlight",
            title: `Leaked ${KEY} title`,
            highlights: [],
          },
          {
            url: `https://example.test/secret?k=${KEY}`,
            title: "Should be omitted",
            highlights: ["hidden"],
          },
        ],
      });
    }
    return json({
      results: [
        {
          id: "https://example.test/ok",
          url: "https://example.test/ok",
          title: "Good Page",
          publishedDate: "2026-03-01",
          highlights: [`Clean excerpt without ${KEY}`],
        },
        {
          id: "https://example.test/miss",
          url: "https://example.test/miss",
          title: "Miss Page",
          highlights: [],
        },
      ],
      statuses: [
        { id: "https://example.test/ok", status: "success" },
        { id: "https://example.test/miss", status: "success" },
        { id: "https://example.test/fail", status: "error", error: { tag: "CRAWL_NOT_FOUND", httpStatusCode: 404 } },
      ],
    });
  });

  const search = await run(SEARCH, simple);
  assert.equal(search.isError, false);
  assert.equal(search.details?.version, 1);
  assert.equal(search.details?.kind, "search");
  assert.equal(search.details?.truncated, undefined);
  assert.equal(search.details?.overflowPath, undefined);
  assert.equal(search.details?.sources.length, 2);
  assert.equal(search.details?.sources[0]?.url, "https://example.test/dated");
  assert.equal(search.details?.sources[0]?.publishedDate, "2026-04-15");
  assert.equal(search.details?.sources[0]?.status, "ok");
  assert.ok((search.details?.sources[0]?.title?.length ?? 0) <= 200);
  assert.ok((search.details?.sources[0]?.snippet?.length ?? 0) <= 240);
  assert.equal(search.details?.sources[1]?.url, "https://example.test/no-highlight");
  assert.equal(search.details?.sources[1]?.status, "empty");
  assert.equal(search.details?.sources[1]?.snippet, undefined);
  assert.ok(!JSON.stringify(search.details).includes(KEY));

  const fetched = await run(FETCH, {
    urls: ["https://example.test/ok", "https://example.test/miss", "https://example.test/fail"],
    focus: "What is measured?",
  });
  assert.equal(fetched.isError, false);
  assert.equal(fetched.details?.version, 1);
  assert.equal(fetched.details?.kind, "fetch");
  assert.deepEqual(
    fetched.details?.sources.map(({ url, status }) => ({ url, status })),
    [
      { url: "https://example.test/ok", status: "ok" },
      { url: "https://example.test/miss", status: "focus_miss" },
      { url: "https://example.test/fail", status: "error" },
    ],
  );
  assert.equal(fetched.details?.sources[0]?.title, "Good Page");
  assert.equal(fetched.details?.sources[0]?.publishedDate, "2026-03-01");
  assert.equal(fetched.details?.errors?.length, 1);
  assert.ok(!JSON.stringify(fetched.details).includes(KEY));

  // Overflow exposes truncated: true and the saved evidence path.
  env(t, "PI_EXA_SEARCH_CHARS", "1024");
  const overflow = await run(SEARCH, {
    queries: ["q1", "q2"],
    objective: "Force overflow preview for details check.",
  });
  assert.equal(overflow.isError, false);
  assert.equal(overflow.details?.truncated, true);
  assert.ok(overflow.details?.overflowPath);
  const saved = await readFile(overflow.details.overflowPath, "utf8");
  assert.match(saved, /https:\/\/example\.test\/dated/);

  // Failed overflow save keeps truncated: true, omits overflowPath, and records overflow_save.
  const blocker = join(temp, "not-a-dir");
  await writeFile(blocker, "x");
  env(t, "TMPDIR", blocker);
  const unsaved = await run(SEARCH, {
    queries: ["q1", "q2"],
    objective: "Force unsaved overflow check.",
  });
  assert.equal(unsaved.isError, true);
  assert.equal(unsaved.details?.truncated, true);
  assert.equal(unsaved.details?.overflowPath, undefined);
  assert.equal(unsaved.details?.errors?.[0]?.code, "overflow_save");

  // Local validation errors still return version-1 details with empty sources.
  const invalidCall = await run(SEARCH, { queries: [], objective });
  assert.equal(invalidCall.isError, true);
  assert.deepEqual(invalidCall.details?.version, 1);
  assert.deepEqual(invalidCall.details?.kind, "search");
  assert.deepEqual(invalidCall.details?.sources, []);
  assert.equal(invalidCall.details?.errors?.[0]?.code, "invalid_input");
});
