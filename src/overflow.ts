import { lstat, mkdir, mkdtemp, readdir, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FILE = "evidence.md";

async function privateRoot() {
  const uid = process.geteuid?.();
  if (uid === undefined) throw new Error("Cannot verify private temp permissions");
  const temp = await realpath(resolve(tmpdir()));
  // Every ancestor must prevent another user from swapping out our path. A
  // root- or user-owned sticky directory (like /tmp) also provides this.
  for (let path = temp; ; path = dirname(path)) {
    const info = await lstat(path);
    if (!info.isDirectory() || (info.uid !== uid && info.uid !== 0) || ((info.mode & 0o022) && !(info.mode & 0o1000))) {
      throw new Error("Unsafe temp location");
    }
    if (path === dirname(path)) break;
  }
  const root = join(temp, `pi-exa-evidence-${uid}`);
  await mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const info = await lstat(root);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o777) !== 0o700) throw new Error("Unsafe evidence directory");
  return root;
}

async function remove(dir: string) {
  // No recursive deletion, even when reclaiming an abandoned directory.
  await unlink(join(dir, FILE)).catch(() => {});
  await rmdir(dir).catch(() => {});
}

async function prune(root: string) {
  const cutoff = Date.now() - MAX_AGE_MS;
  for (const name of await readdir(root)) {
    if (!/^report-[a-zA-Z0-9]{6}$/.test(name)) continue;
    const dir = join(root, name);
    const info = await lstat(dir).catch(() => undefined);
    if (info?.isDirectory() && info.uid === process.geteuid!() && (info.mode & 0o777) === 0o700 && info.mtimeMs <= cutoff) {
      await remove(dir);
    }
  }
}

export function evidenceStore() {
  const live = new Map<string, NodeJS.Timeout>();
  const pending = new Set<Promise<string | undefined>>();
  let closed = false;

  async function write(text: string, usable: (path: string) => boolean, signal?: AbortSignal) {
    let dir: string | undefined;
    try {
      signal?.throwIfAborted();
      const root = await privateRoot();
      await prune(root);
      signal?.throwIfAborted();
      dir = await mkdtemp(join(root, "report-"));
      const path = join(dir, FILE);
      if (!usable(path) || ((await lstat(dir)).mode & 0o777) !== 0o700) return;
      await writeFile(path, text, { encoding: "utf8", mode: 0o600, flag: "wx", signal });
      if (((await lstat(path)).mode & 0o777) !== 0o600 || closed || signal?.aborted) return;
      const owned = dir;
      live.set(dir, setTimeout(async () => {
        await remove(owned);
        live.delete(owned);
      }, MAX_AGE_MS).unref());
      return path;
    } catch {
      // Do not surface filesystem errors or paths that cannot be read.
    } finally {
      if (dir && !live.has(dir)) await remove(dir);
    }
  }

  return {
    async save(text: string, usable: (path: string) => boolean, signal?: AbortSignal) {
      if (closed) return;
      const saving = write(text, usable, signal);
      pending.add(saving);
      try {
        return await saving;
      } finally {
        pending.delete(saving);
      }
    },
    async close() {
      closed = true;
      await Promise.all(pending);
      await Promise.all([...live].map(([dir, timer]) => {
        clearTimeout(timer);
        return remove(dir);
      }));
      live.clear();
    },
  };
}
