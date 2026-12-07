import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Stage only the packaged source, not its development dependency tree.
const project = fileURLToPath(new URL("../", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "pi-exa-load-"));
try {
  const agentDir = join(root, "agent");
  const cwd = join(root, "cwd");
  const pkg = join(root, "package");
  const extensions = join(agentDir, "extensions");
  const temp = join(root, "tmp");
  await Promise.all([mkdir(extensions, { recursive: true }), mkdir(cwd), mkdir(pkg), mkdir(temp)]);
  process.env.TMPDIR = temp;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_OFFLINE = "1";
  delete process.env.EXA_API_KEY;
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error("Unexpected request during offline smoke"); };
  await Promise.all([
    cp(join(project, "src"), join(pkg, "src"), { recursive: true }),
    cp(join(project, "package.json"), join(pkg, "package.json")),
    writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [pkg] })),
    writeFile(join(extensions, "sibling.ts"), `import { Type } from "typebox";
export default (pi) => pi.registerTool({ name: "sibling_tool", label: "Sibling", description: "Test coexistence", parameters: Type.Object({}),
  async execute() { return { content: [{ type: "text", text: "ok" }], details: undefined }; } });`),
  ]);
  const host = process.argv[2];
  const pi = (host
    ? await import(pathToFileURL(resolve(host, "node_modules/@earendil-works/pi-coding-agent/dist/index.js")).href)
    : await import("@earendil-works/pi-coding-agent")) as typeof import("@earendil-works/pi-coding-agent");
  const runtime = await pi.createAgentSessionRuntime(async ({ cwd, sessionManager, sessionStartEvent }) => {
    const services = await pi.createAgentSessionServices({ cwd, agentDir });
    assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
    return { ...await pi.createAgentSessionFromServices({ services, sessionManager, sessionStartEvent }), services, diagnostics: services.diagnostics };
  }, { cwd, agentDir, sessionManager: pi.SessionManager.inMemory() });
  const { session } = runtime;
  let path: string;
  try {
    await session.bindExtensions({});
    const expected = ["pi_exa_fetch", "pi_exa_search"];
    const registered = session.getAllTools().filter(({ sourceInfo }) => sourceInfo.origin === "package").map(({ name }) => name).sort();
    const active = session.getActiveToolNames();
    assert.deepEqual(registered, expected);
    for (const name of expected) {
      assert.ok(!active.includes(name), `active by default: ${name}`);
      assert.ok(!session.agent.state.systemPrompt.includes(name), `in default prompt: ${name}`);
    }
    for (const name of ["read", "sibling_tool"]) assert.ok(active.includes(name), `inactive: ${name}`);
    session.setActiveToolsByName([...active, ...expected]);
    for (const name of expected) assert.ok(session.getActiveToolNames().includes(name), `not activated: ${name}`);
    assert.equal(requests, 0);
    const url = "https://example.test/paper";
    const late = "Warmup lasted 2,000 steps; not evaluated in the field.";
    process.env.EXA_API_KEY = "fake-credential-for-offline-smoke";
    process.env.PI_EXA_FETCH_CHARS = "1024";
    globalThis.fetch = async (target, init) => {
      requests++;
      if (target === "https://api.exa.ai/search") {
        return Response.json({ results: [{ url, highlights: ["Offline search hit"] }] });
      }
      assert.equal(target, "https://api.exa.ai/contents");
      assert.deepEqual(JSON.parse(String(init?.body)), { urls: [url], text: true });
      return Response.json({ results: [{ url, title: "Offline paper", text: `## Introduction\n${"An observation.\n".repeat(200)}\n## Training schedule\n${late}` }] });
    };
    const search = session.agent.state.tools.find(({ name }) => name === "pi_exa_search")!;
    const hit = await search.execute("discover", { queries: ["training schedule"], objective: "Find the paper describing warmup." });
    assert.equal(hit.content[0].type, "text");
    assert.match(hit.content[0].text, /Offline search hit/);
    const fetch = session.agent.state.tools.find(({ name }) => name === "pi_exa_fetch")!;
    const read = session.agent.state.tools.find(({ name }) => name === "read")!;
    const response = await fetch.execute("preview", { urls: [url] });
    const preview = response.content[0];
    assert.equal(preview.type, "text");
    assert.ok(preview.text.length <= 1024);
    assert.ok(!preview.text.includes(late));
    const [, filename] = /^PARTIAL PREVIEW .* File: (.+)\. Use Pi read/m.exec(preview.text)!;
    path = JSON.parse(filename);
    const [, start, end] = /Source 1 § lines (\d+)–(\d+) — Training schedule/.exec(preview.text)!;
    const recovered = await read.execute("next-turn-read", { path, offset: Number(start), limit: Number(end) - Number(start) + 1 });
    const text = recovered.content[0];
    assert.equal(text.type, "text");
    assert.ok(text.text.startsWith(`## Training schedule\n${late}`), text.text);
    assert.equal(requests, 2, "one search and one fetch; reading overflow must not query Exa");
    console.log(`Offline Pi load/read (Node ${process.version}): ${registered.join(", ")} inactive by default, both invoked after activation; late evidence read from lines ${start}–${end}`);
  } finally {
    await runtime.dispose();
  }
  await assert.rejects(stat(path), { code: "ENOENT" });
} finally {
  await rm(root, { force: true, recursive: true });
}
