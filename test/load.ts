import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  await Promise.all([mkdir(extensions, { recursive: true }), mkdir(cwd), mkdir(pkg)]);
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
  const loader = new pi.DefaultResourceLoader({ cwd, agentDir });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const { session } = await pi.createAgentSession({ cwd, agentDir, resourceLoader: loader, sessionManager: pi.SessionManager.inMemory() });
  try {
    await session.bindExtensions({});
    const expected = ["pi_exa_fetch", "pi_exa_search"];
    const registered = session.getAllTools().filter(({ sourceInfo }) => sourceInfo.origin === "package").map(({ name }) => name).sort();
    const active = session.getActiveToolNames();
    assert.deepEqual(registered, expected);
    for (const name of [...expected, "read", "sibling_tool"]) assert.ok(active.includes(name), `inactive: ${name}`);
    assert.equal(requests, 0);
    console.log(`Offline Pi load (Node ${process.version}): ${registered.join(", ")}; sibling and built-in tools active`);
  } finally {
    session.dispose();
  }
} finally {
  await rm(root, { force: true, recursive: true });
}
