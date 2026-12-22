import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDependencyCache, MAX_DEPENDENCY_SNAPSHOTS } from "../src/server/dependencies.ts";
import { commitAll, dependencyKey, headCommit, openDetachedWorktree, prepareWorkspace } from "../src/server/git.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "orchestra-dependencies-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let sequence = 0;

async function project(files: Record<string, string>) {
  const dir = join(root, String(sequence++));
  const repo = join(dir, "project");
  await prepareWorkspace(repo);
  for (const [path, text] of Object.entries(files)) await Bun.write(join(repo, path), text);
  await commitAll(repo, "manifests");
  const cacheDir = join(dir, "cache");
  return { repo, dir, cache: createDependencyCache(() => cacheDir), cacheDir, checkout: async (name: string, commit?: string) => {
    const path = join(dir, name);
    await openDetachedWorktree(repo, path, commit ?? await headCommit(repo));
    return path;
  } };
}

const install = async (cwd: string, marker: string) => {
  mkdirSync(join(cwd, "node_modules", "pkg"), { recursive: true });
  await Bun.write(join(cwd, "node_modules", "pkg", "index.js"), marker);
};

test("a passing check's node_modules seeds later checkouts with identical manifests", async () => {
  const p = await project({ "package.json": '{"name":"app"}', "package-lock.json": "{}", ".gitignore": "node_modules/\n" });
  const first = await p.checkout("first");
  const key = await p.cache.seed("run", first);
  expect(key).toBeString();
  expect(existsSync(join(first, "node_modules"))).toBe(false);
  await install(first, "installed");
  await p.cache.store("run", first, key!);

  const second = await p.checkout("second");
  expect(await p.cache.seed("run", second)).toBe(key);
  expect(await Bun.file(join(second, "node_modules", "pkg", "index.js")).text()).toBe("installed");
  // The copy is private to the checkout.
  await Bun.write(join(second, "node_modules", "pkg", "index.js"), "changed");
  const third = await p.checkout("third");
  await p.cache.seed("run", third);
  expect(await Bun.file(join(third, "node_modules", "pkg", "index.js")).text()).toBe("installed");
  expect(await headCommit(third)).toBe(await headCommit(p.repo));
});

test("changed lockfiles, existing installs and unignored node_modules are never seeded", async () => {
  const p = await project({ "package.json": '{"name":"app"}', "yarn.lock": "a", ".gitignore": "node_modules/\n" });
  const first = await p.checkout("first");
  const key = (await p.cache.seed("run", first))!;
  await install(first, "installed");
  await p.cache.store("run", first, key);

  await Bun.write(join(p.repo, "yarn.lock"), "b");
  await commitAll(p.repo, "upgrade");
  const upgraded = await p.checkout("upgraded");
  expect(await p.cache.seed("run", upgraded)).not.toBe(key);
  expect(existsSync(join(upgraded, "node_modules"))).toBe(false);

  const kept = await p.checkout("kept", await headCommit(p.repo, "HEAD~1"));
  await install(kept, "own install");
  await p.cache.seed("run", kept);
  expect(await Bun.file(join(kept, "node_modules", "pkg", "index.js")).text()).toBe("own install");

  const plain = await project({ "package.json": '{"name":"app"}' });
  expect(await dependencyKey(await plain.checkout("first"))).toBeNull();
  const noPackage = await project({ "README.md": "docs", ".gitignore": "node_modules/\n" });
  expect(await dependencyKey(await noPackage.checkout("first"))).toBeNull();
});

test("a tree whose check changed manifests or tracked files is not kept, and old snapshots are pruned", async () => {
  const p = await project({ "package.json": '{"name":"app"}', ".gitignore": "node_modules/\n" });
  const first = await p.checkout("first");
  const key = (await p.cache.seed("run", first))!;
  await install(first, "installed");
  await Bun.write(join(first, "package.json"), '{"name":"edited"}');
  await commitAll(first, "edited during check");
  await p.cache.store("run", first, key);
  expect(existsSync(join(p.cacheDir, key))).toBe(false);

  // An unstaged manifest edit keeps the index key unchanged, so it must be rejected separately.
  const dirty = await p.checkout("dirty");
  const dirtyKey = (await p.cache.seed("run", dirty))!;
  await install(dirty, "installed");
  await Bun.write(join(dirty, "package.json"), '{"name":"unstaged"}');
  await p.cache.store("run", dirty, dirtyKey);
  expect(existsSync(join(p.cacheDir, dirtyKey))).toBe(false);

  for (let version = 0; version <= MAX_DEPENDENCY_SNAPSHOTS; version++) {
    await Bun.write(join(p.repo, "package.json"), `{"name":"app","version":"${version}"}`);
    await commitAll(p.repo, `v${version}`);
    const path = await p.checkout(`v${version}`);
    const current = (await p.cache.seed("run", path))!;
    await install(path, String(version));
    await p.cache.store("run", path, current);
    await Bun.sleep(5);
  }
  expect(readdirSync(p.cacheDir)).toHaveLength(MAX_DEPENDENCY_SNAPSHOTS);
});
