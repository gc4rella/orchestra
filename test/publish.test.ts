import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DIRECTOR_ROLE } from "../src/shared/types.ts";
import type { Plan, Run, RunStatus } from "../src/shared/types.ts";
import { openDb } from "../src/server/db.ts";
import { addWorktree, commitAll, headCommit, prepareWorkspace, removeWorktree } from "../src/server/git.ts";
import { createGitHub, parseRemoteRepository, type GitHub } from "../src/server/github.ts";
import { startServer } from "../src/server/http.ts";
import type { RunAgent } from "../src/server/runtimes.ts";
import { createScheduler } from "../src/server/scheduler.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "orchestra-publish-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
};

describe("parseRemoteRepository", () => {
  test("reads GitHub HTTPS, SSH and enterprise remotes", () => {
    expect(parseRemoteRepository("https://github.com/acme/app.git")).toBe("acme/app");
    expect(parseRemoteRepository("https://token@github.com/acme/app")).toBe("acme/app");
    expect(parseRemoteRepository("git@github.com:acme/my.app.git")).toBe("acme/my.app");
    expect(parseRemoteRepository("ssh://git@github.com/acme/app.git")).toBe("acme/app");
    expect(parseRemoteRepository("https://git.example.com/team/app.git")).toBe("git.example.com/team/app");
  });

  test("rejects paths and names that could be read as flags", () => {
    expect(parseRemoteRepository("/srv/git/app.git")).toBeNull();
    expect(parseRemoteRepository("https://github.com/-acme/app")).toBeNull();
    expect(parseRemoteRepository("https://github.com/acme/app/extra")).toBeNull();
  });
});

describe("GitHub CLI client", () => {
  const fakeGh = (existing: string) => {
    const dir = realpathSync(mkdtempSync(join(root, "gh-")));
    const log = join(dir, "calls.log");
    const script = join(dir, "gh");
    writeFileSync(script, `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$1 $2" in
  "repo view") echo trunk ;;
  "pr list") echo '${existing}' ;;
  "pr create") cat > "${dir}/body"; echo "Creating pull request"; echo "https://github.com/acme/app/pull/42" ;;
  "pr edit") cat > "${dir}/body"; echo "https://github.com/acme/app/pull/7" ;;
  *) echo "unexpected $*" >&2; exit 1 ;;
esac
`);
    chmodSync(script, 0o755);
    return { github: createGitHub(script), calls: () => readFileSync(log, "utf8").trim().split("\n"), body: () => readFileSync(join(dir, "body"), "utf8") };
  };

  test("opens a pull request with every value passed as --flag=value and the body on stdin", async () => {
    const gh = fakeGh("[]");
    expect(await gh.github.defaultBranch(root, "acme/app")).toBe("trunk");
    const pr = await gh.github.openPullRequest(root, { repository: "acme/app", branch: "orchestra/abc", base: "trunk", title: "--draft Build it", body: "Report\nline", draft: true });
    expect(pr).toEqual({ number: 42, url: "https://github.com/acme/app/pull/42", created: true });
    expect(gh.calls().at(-1)).toBe("pr create --repo=acme/app --head=orchestra/abc --base=trunk --title=--draft Build it --body-file=- --draft");
    expect(gh.body()).toBe("Report\nline");
  });

  test("updates the open pull request for the branch instead of opening another", async () => {
    const gh = fakeGh('[{"number":7,"url":"https://github.com/acme/app/pull/7"}]');
    const pr = await gh.github.openPullRequest(root, { repository: "acme/app", branch: "orchestra/abc", base: "main", title: "Build it", body: "New report", draft: false });
    expect(pr).toEqual({ number: 7, url: "https://github.com/acme/app/pull/7", created: false });
    expect(gh.calls()).toEqual(["pr list --repo=acme/app --head=orchestra/abc --state open --json number,url --limit 1", "pr edit 7 --repo=acme/app --body-file=-"]);
    expect(gh.body()).toBe("New report");
  });

  test("a missing gh binary explains how to install it", async () => {
    await expect(createGitHub(join(root, "no-such-gh")).defaultBranch(root, "acme/app")).rejects.toThrow("Install the GitHub CLI");
  });
});

describe("publishing a run", () => {
  const db = openDb(":memory:");
  const hire = (name: string, role: string) => db.createAgent({ name, role, runtime: "codex", model: null, effort: null, expertise: "", skills: [], instructions: null });
  const director = hire("Director", DIRECTOR_ROLE);
  const worker = hire("Worker", "Engineer");
  const team = db.createTeam({ name: "Ship", directorId: director.id, memberIds: [worker.id] });
  const opened: { repository: string; branch: string; base: string; title: string; body: string; draft: boolean }[] = [];
  let existing: { number: number; url: string } | null = null;
  const github: GitHub = {
    defaultBranch: async () => "main",
    listIssues: async () => ({ issues: [], full: false }),
    findPullRequest: async () => existing,
    pullRequestFeedback: async () => { throw new Error("not followed here"); },
    failedJobLog: async () => null,
    openPullRequest: async (_cwd, input) => {
      opened.push(input);
      if (existing) return { ...existing, created: false };
      existing = { number: 5, url: `https://github.com/acme/app/pull/5` };
      return { ...existing, created: true };
    },
  };
  const plan: Plan = { summary: "One task", stage: "build", verify: "", lessons: "", tasks: [{ id: "build", title: "Build", description: "Build it", agentId: worker.id, reviewerId: "", dependsOn: [], acceptanceCriteria: "" }] };
  const runAgent: RunAgent = async (inv) => {
    if (inv.mode === "readonly") return { ok: true, text: "", structured: inv.prompt.includes("## Verification") ? { summary: "Checked everything; the goal is met.", stage: "fix", verify: "", lessons: "", tasks: [] } : plan };
    await Bun.write(join(inv.cwd, `${basename(inv.cwd)}.txt`), "work\n");
    return { ok: true, text: "done" };
  };
  const scheduler = createScheduler({ db, runAgent, worktreeRoot: join(root, "worktrees"), publish: () => {}, github });
  const server = startServer({ db, scheduler, runAgent, port: 0, ensureSkills: async () => [], searchSkills: async () => [] });
  const request = (id: string, body: unknown = {}) => fetch(`http://127.0.0.1:${server.port}/api/runs/${id}/publish`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let sequence = 0;

  afterAll(async () => {
    await scheduler.shutdownPreviews();
    await scheduler.waitForCleanup();
    server.stop(true);
    db.close();
  });

  const waitFor = async (id: string, done: (run: Run) => boolean) => {
    for (let i = 0; i < 400; i++) {
      const run = db.getRun(id)!;
      if (done(run)) return run;
      await Bun.sleep(25);
    }
    throw new Error(`run stuck in ${db.getRun(id)!.status}`);
  };

  /** A project whose origin names a GitHub repository, which git rewrites to a local bare repository when pushing. */
  const project = async (remote = true) => {
    const repo = join(root, `project-${++sequence}`);
    await prepareWorkspace(repo);
    writeFileSync(join(repo, "README.md"), "base\n");
    await commitAll(repo, "base");
    const bare = join(root, `remote-${sequence}.git`);
    git(root, "init", "--bare", "--quiet", bare);
    if (remote) {
      git(repo, "remote", "add", "origin", "https://github.com/acme/app.git");
      git(repo, "config", `url.${bare}.insteadOf`, "https://github.com/acme/app.git");
    }
    return { repo, bare };
  };

  const completedRun = async (remote = true, status: RunStatus = "completed") => {
    const { repo, bare } = await project(remote);
    const id = `pub-${sequence}`;
    const baseCommit = await headCommit(repo);
    const branch = `orchestra/${id}`;
    const worktree = join(root, `${id}-worktree`);
    await addWorktree(repo, worktree, branch, baseCommit);
    writeFileSync(join(worktree, "feature.txt"), "accepted\n");
    await commitAll(worktree, "accepted build");
    const accepted = await headCommit(worktree);
    await removeWorktree(repo, worktree);
    db.createRun({ id, workdir: repo, prompt: "# Add a feature\n\nMore detail", teamId: team.id, directorAgentId: director.id, baseCommit, branch, warning: null });
    db.updateRun(id, { status, acceptedCommit: accepted, report: "Feature checked end to end." });
    return { id, repo, bare, branch, accepted };
  };

  test("pushes exactly the accepted revision and opens a pull request, leaving the checkout alone", async () => {
    existing = null;
    const { id, repo, bare, branch, accepted } = await completedRun();
    const before = { head: git(repo, "rev-parse", "HEAD"), branch: git(repo, "branch", "--show-current"), status: git(repo, "status", "--porcelain") };
    const response = await request(id, { draft: true });
    expect(response.status).toBe(200);
    const run = await response.json() as Run;
    expect(run.pullRequest).toMatchObject({ status: "published", repository: "acme/app", number: 5, url: "https://github.com/acme/app/pull/5", base: "main", commit: accepted, error: null });
    expect(git(bare, "rev-parse", `refs/heads/${branch}`)).toBe(accepted);
    expect(git(bare, "for-each-ref", "--format=%(refname)")).toBe(`refs/heads/${branch}`);
    expect(opened.at(-1)).toMatchObject({ repository: "acme/app", branch, base: "main", title: "Add a feature", draft: true });
    expect(opened.at(-1)!.body).toContain("Feature checked end to end.");
    expect(opened.at(-1)!.body).toContain(accepted);
    expect({ head: git(repo, "rev-parse", "HEAD"), branch: git(repo, "branch", "--show-current"), status: git(repo, "status", "--porcelain") }).toEqual(before);
    expect(db.listLogs(id, null).some((log) => log.text.includes("Opened pull request #5"))).toBe(true);
  });

  test("publishes to the push URL's repository and pushes no tags, even with push.followTags", async () => {
    existing = null;
    const { id, repo, bare, branch, accepted } = await completedRun();
    const fork = join(root, `fork-${id}.git`);
    git(root, "init", "--bare", "--quiet", fork);
    git(repo, "remote", "set-url", "--push", "origin", "git@git.example.com:me/app-fork.git");
    git(repo, "config", `url.${fork}.insteadOf`, "git@git.example.com:me/app-fork.git");
    git(repo, "config", "push.followTags", "true");
    git(repo, "tag", "-a", "-m", "unreleased", "v9.9.9", accepted);
    const response = await request(id);
    expect(await response.text()).toContain("git.example.com/me/app-fork");
    expect(db.getRun(id)!.pullRequest).toMatchObject({ status: "published", repository: "git.example.com/me/app-fork" });
    expect(opened.at(-1)).toMatchObject({ repository: "git.example.com/me/app-fork", branch });
    expect(git(fork, "for-each-ref", "--format=%(refname)")).toBe(`refs/heads/${branch}`);
    expect(git(bare, "for-each-ref", "--format=%(refname)")).toBe("");
  });

  test("a later accepted build updates the same pull request", async () => {
    existing = null;
    const { id, repo, bare, branch, accepted } = await completedRun();
    expect((await request(id)).status).toBe(200);
    const worktree = join(root, `${id}-next`);
    await addWorktree(repo, worktree, `${branch}-next`, accepted);
    writeFileSync(join(worktree, "feature.txt"), "improved\n");
    await commitAll(worktree, "improvement");
    const next = await headCommit(worktree);
    await removeWorktree(repo, worktree);
    git(repo, "update-ref", `refs/heads/${branch}`, next);
    db.updateRun(id, { acceptedCommit: next });
    const run = await (await request(id)).json() as Run;
    expect(run.pullRequest).toMatchObject({ status: "published", number: 5, commit: next });
    expect(git(bare, "rev-parse", `refs/heads/${branch}`)).toBe(next);
  });

  test("never overwrites commits on the remote branch that the run doesn't have", async () => {
    existing = null;
    const { id, repo, bare, branch } = await completedRun();
    const other = join(root, `${id}-other`);
    git(root, "clone", "--quiet", bare, other);
    git(other, "commit", "--allow-empty", "--quiet", "-m", "someone else", "--author", "Someone <s@example.com>");
    git(other, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
    const theirs = git(bare, "rev-parse", `refs/heads/${branch}`);
    const response = await request(id);
    expect(response.status).toBe(400);
    expect((await response.json() as { error: string }).error).toContain("has commits this run doesn't have");
    expect(git(bare, "rev-parse", `refs/heads/${branch}`)).toBe(theirs);
    expect(db.getRun(id)!.pullRequest).toMatchObject({ status: "failed", number: null });
  });

  test("explains a missing remote and refuses runs without an accepted build", async () => {
    const { id } = await completedRun(false);
    const response = await request(id);
    expect(response.status).toBe(400);
    expect((await response.json() as { error: string }).error).toContain("no git remote");
    expect(db.getRun(id)!.pullRequest?.error).toContain("no git remote");

    const paused = await completedRun(true, "paused");
    expect((await request(paused.id)).status).toBe(409);
    expect(db.getRun(paused.id)!.pullRequest).toBeNull();
    expect((await request(paused.id, { base: "--force" })).status).toBe(400);
    expect((await request(paused.id, { base: "a..b" })).status).toBe(400);
  });

  test("a run started with autoPublish opens its pull request when it completes", async () => {
    existing = null;
    const { repo, bare } = await project();
    const run = await scheduler.startRun({ teamId: team.id, prompt: "Ship it", workdir: repo, autonomous: true, autoPublish: true });
    const done = await waitFor(run.id, (r) => r.pullRequest?.status === "published" || r.pullRequest?.status === "failed" || r.status === "failed");
    expect(done.status).toBe("completed");
    expect(done.pullRequest).toMatchObject({ status: "published", commit: done.acceptedCommit });
    expect(git(bare, "rev-parse", `refs/heads/${done.branch}`)).toBe(done.acceptedCommit!);
    expect(opened.at(-1)).toMatchObject({ title: "Ship it", draft: false });
  });

  test("a restart marks an interrupted publication as failed so it can be published again", () => {
    const id = `pub-restart`;
    db.createRun({ id, workdir: root, prompt: "x", teamId: team.id, directorAgentId: director.id, baseCommit: "0".repeat(40), branch: `orchestra/${id}`, warning: null });
    db.updateRun(id, { status: "completed", pullRequest: { status: "publishing", repository: null, number: null, url: null, base: null, commit: null, error: null, updatedAt: 1 } });
    db.failInterrupted();
    expect(db.getRun(id)!.pullRequest).toMatchObject({ status: "failed", error: expect.stringContaining("interrupted") });
  });
});
