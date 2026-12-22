import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { dependencyKey, trackedFilesClean } from "./git.ts";

/** Installed dependency trees kept per run; older ones are removed beyond this many. */
export const MAX_DEPENDENCY_SNAPSHOTS = 3;

/** Copy-on-write where the filesystem supports it (APFS clones, Linux reflinks), a plain copy otherwise. */
async function copyTree(from: string, to: string) {
  const clone = process.platform === "darwin" ? ["-c"] : process.platform === "linux" ? ["--reflink=auto"] : [];
  for (const flags of clone.length ? [clone, []] : [[]]) {
    rmSync(to, { recursive: true, force: true });
    const proc = Bun.spawn(["cp", "-RP", ...flags, from, to], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    if (await proc.exited === 0) return;
  }
  rmSync(to, { recursive: true, force: true });
  throw new Error(`Could not copy ${from}`);
}

/**
 * Checks run in fresh worktrees, so each one would otherwise reinstall every dependency. After a check
 * passes, its `node_modules` is kept under the run, keyed by the committed manifests and lockfiles; a later
 * check in a checkout without `node_modules` and with identical manifests starts from a copy. The check's
 * own install command still runs and reconciles the tree.
 */
export function createDependencyCache(dirFor: (runId: string) => string) {
  return {
    /** Returns the checkout's dependency key, or null when it has no cacheable dependencies. */
    async seed(runId: string, cwd: string): Promise<string | null> {
      const key = await dependencyKey(cwd).catch(() => null);
      if (!key) return null;
      const snapshot = join(dirFor(runId), key);
      const target = join(cwd, "node_modules");
      if (existsSync(target) || !existsSync(snapshot)) return key;
      try {
        await copyTree(snapshot, target);
        const at = new Date();
        utimesSync(snapshot, at, at);
      } catch { rmSync(target, { recursive: true, force: true }); }
      return key;
    },

    /** Keeps the tree a passing check used, unless the check changed tracked files or the manifests. */
    async store(runId: string, cwd: string, key: string) {
      const source = join(cwd, "node_modules");
      const dir = dirFor(runId);
      const snapshot = join(dir, key);
      if (!existsSync(source) || existsSync(snapshot) || await dependencyKey(cwd).catch(() => null) !== key) return;
      // The key reads the index, so a check that edited tracked files (manifests included) is never kept;
      // such a check is rejected as having changed its revision anyway.
      if (!await trackedFilesClean(cwd).catch(() => false)) return;
      mkdirSync(dir, { recursive: true });
      const scratch = join(dir, `.partial-${crypto.randomUUID()}`);
      try {
        await copyTree(source, scratch);
        renameSync(scratch, snapshot);
      } catch {
        // Another check stored the same key first, or the copy failed; either way nothing is kept.
        rmSync(scratch, { recursive: true, force: true });
        return;
      }
      const kept = readdirSync(dir).filter((name) => !name.startsWith(".")).map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs })).sort((a, b) => b.at - a.at);
      for (const { name } of kept.slice(MAX_DEPENDENCY_SNAPSHOTS)) rmSync(join(dir, name), { recursive: true, force: true });
    },
  };
}
