import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DIRECTOR_ROLE } from "../src/shared/types.ts";
import type { IntakeStatus, IssueIntake, Plan, Run } from "../src/shared/types.ts";
import { openDb } from "../src/server/db.ts";
import { commitAll, prepareWorkspace } from "../src/server/git.ts";
import { ISSUE_PAGE, type GitHub, type GitHubIssue } from "../src/server/github.ts";
import { startServer } from "../src/server/http.ts";
import { createIntake, issuePrompt } from "../src/server/intake.ts";
import type { RunAgent } from "../src/server/runtimes.ts";
import { createScheduler, type Scheduler } from "../src/server/scheduler.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "orchestra-intake-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
};

const db = openDb(":memory:");
const hire = (name: string, role: string) => db.createAgent({ name, role, runtime: "codex", model: null, effort: null, expertise: "", skills: [], instructions: null });
const director = hire("Director", DIRECTOR_ROLE);
const worker = hire("Worker", "Engineer");
const team = db.createTeam({ name: "Factory", directorId: director.id, memberIds: [worker.id] });
const limits = { maxDurationMs: 600_000, maxAgentCalls: 20 };
const intakeFor = (label = "orchestra"): IssueIntake => ({ enabled: true, label, teamId: team.id, checkCommand: "bun test", limits });

let sequence = 0;
/** A local checkout behind its GitHub remote (a local bare repository that git reaches through `insteadOf`). */
async function project() {
  const id = ++sequence;
  const repo = join(root, `project-${id}`);
  const bare = join(root, `remote-${id}.git`);
  await prepareWorkspace(repo);
  writeFileSync(join(repo, "README.md"), "base\n");
  await commitAll(repo, "base");
  git(root, "init", "--bare", "--quiet", "-b", "main", bare);
  const url = `https://github.com/acme/app${id}.git`;
  git(repo, "remote", "add", "origin", url);
  git(repo, "config", `url.${bare}.insteadOf`, url);
  git(repo, "push", "--quiet", "origin", "HEAD:refs/heads/main");
  const other = join(root, `other-${id}`);
  git(root, "clone", "--quiet", bare, other);
  writeFileSync(join(other, "upstream.txt"), "merged elsewhere\n");
  git(other, "add", ".");
  git(other, "-c", "user.name=Someone", "-c", "user.email=s@example.com", "commit", "--quiet", "-m", "upstream change");
  git(other, "push", "--quiet", "origin", "HEAD:refs/heads/main");
  return { repo, bare, repository: `acme/app${id}`, remoteMain: git(bare, "rev-parse", "refs/heads/main"), localHead: git(repo, "rev-parse", "HEAD") };
}

function fakeGitHub(issues: GitHubIssue[]) {
  const opened: { repository: string; body: string }[] = [];
  const labels: string[] = [];
  const github: GitHub = {
    defaultBranch: async () => "main",
    listIssues: async (_cwd, _repository, label, page = 1) => {
      labels.push(label);
      const all = [...issues].sort((a, b) => a.number - b.number).slice((page - 1) * ISSUE_PAGE, page * ISSUE_PAGE);
      // A labeled pull request takes a place on the page but isn't an issue.
      const pulls = all.filter((i) => i.title.startsWith("PR"));
      return { issues: all.filter((i) => !pulls.includes(i)), full: all.length >= ISSUE_PAGE };
    },
    findPullRequest: async () => null,
    pullRequestFeedback: async () => { throw new Error("not followed here"); },
    failedJobLog: async () => null,
    openPullRequest: async (_cwd, input) => { opened.push(input); return { number: 10, url: "https://github.com/acme/app/pull/10", created: true }; },
  };
  return { github, opened, labels };
}

const issue = (number: number, title = `Issue ${number}`, repository = "acme/app"): GitHubIssue => ({ number, title, body: `Body of ${number}`, url: `https://github.com/${repository}/issues/${number}` });

describe("issue intake", () => {
  test("takes the oldest labeled issue, one at a time, from the remote's default branch", async () => {
    const { repo, repository, remoteMain, localHead } = await project();
    const { github, labels } = fakeGitHub([issue(3), issue(1, "Fix login")]);
    const started: Parameters<Scheduler["startRun"]>[0][] = [];
    const scheduler = {
      startRun: async (input: Parameters<Scheduler["startRun"]>[0]) => {
        started.push(input);
        return db.createRun({ id: `intake-${started.length}-${sequence}`, prompt: input.prompt, workdir: input.workdir, teamId: input.teamId, directorAgentId: director.id, baseCommit: input.baseCommit!, branch: `orchestra/x${started.length}`, warning: null, issue: input.issue });
      },
    };
    const intake = createIntake({ db, scheduler, github });
    db.setIssueIntake(repo, intakeFor("needs: orchestra"));
    const refsBefore = git(repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/remotes", "refs/tags");

    await intake.poll(repo);
    expect(labels).toEqual(["needs: orchestra"]);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      teamId: team.id, workdir: repo, autonomous: true, autoPublish: true, checkCommand: "bun test", limits, baseCommit: remoteMain,
      issue: { repository, number: 1, title: "Fix login", url: "https://github.com/acme/app/issues/1" },
    });
    expect(started[0]!.prompt).toBe(issuePrompt(started[0]!.issue!, "Body of 1"));
    expect(started[0]!.prompt).toContain(`Resolve GitHub issue #1 in ${repository}: Fix login`);
    expect(git(repo, "rev-parse", "HEAD")).toBe(localHead);
    expect(git(repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/remotes", "refs/tags")).toBe(refsBefore);

    // Its run still holds the project's slot.
    await intake.poll(repo);
    expect(started).toHaveLength(1);

    db.updateRun(`intake-1-${sequence}`, { status: "completed" });
    await intake.poll(repo);
    expect(started.map((s) => s.issue?.number)).toEqual([1, 3]);
    db.updateRun(`intake-2-${sequence}`, { status: "failed" });
    await intake.poll(repo);
    expect(started).toHaveLength(2);
    expect(intake.status(repo)).toMatchObject({ intake: intakeFor("needs: orchestra"), error: null, issues: [{ number: 3, runId: `intake-2-${sequence}` }, { number: 1, runId: `intake-1-${sequence}` }] });
    expect(intake.status(repo).lastPolledAt).toBeNumber();
  });

  test("records an issue whose run couldn't start and doesn't retry it until it's released", async () => {
    const { repo, repository } = await project();
    const { github } = fakeGitHub([issue(4)]);
    let attempts = 0;
    const intake = createIntake({ db, github, scheduler: { startRun: async () => { attempts++; throw new Error("Team has no members"); } } });
    db.setIssueIntake(repo, intakeFor());
    await intake.poll(repo);
    expect(intake.status(repo)).toMatchObject({ error: "Team has no members", issues: [{ number: 4, runId: null, error: "Team has no members" }] });
    await intake.poll(repo);
    expect(attempts).toBe(1);
    db.releaseIntakeIssue(repo, repository, 4);
    await intake.poll(repo);
    expect(attempts).toBe(2);
  });

  test("pages past issues it has already taken", async () => {
    const { repo, repository } = await project();
    const { github } = fakeGitHub(Array.from({ length: ISSUE_PAGE + 1 }, (_, i) => issue(i + 1, i === 0 ? "PR with the label" : undefined)));
    for (let n = 2; n <= ISSUE_PAGE; n++) db.claimIntakeIssue(repo, { repository, number: n, title: "", url: "" });
    const started: number[] = [];
    const intake = createIntake({ db, github, scheduler: { startRun: async (input) => { started.push(input.issue!.number); throw new Error("stop here"); } } });
    db.setIssueIntake(repo, intakeFor());
    await intake.poll(repo);
    expect(started).toEqual([ISSUE_PAGE + 1]);
  });

  test("fetches the base from the push URL's repository when origin pushes to a fork", async () => {
    const { repo, remoteMain } = await project();
    const fork = join(root, `fork-${sequence}.git`);
    git(root, "init", "--bare", "--quiet", "-b", "main", fork);
    git(repo, "remote", "set-url", "--push", "origin", `https://git.example.com/me/fork${sequence}.git`);
    git(repo, "config", `url.${fork}.insteadOf`, `https://git.example.com/me/fork${sequence}.git`);
    git(repo, "push", "--quiet", fork, "HEAD:refs/heads/main");
    const forkMain = git(fork, "rev-parse", "refs/heads/main");
    expect(forkMain).not.toBe(remoteMain);
    const { github, labels } = fakeGitHub([issue(1)]);
    const repositories: string[] = [];
    github.listIssues = async (_cwd, repository) => { repositories.push(repository); labels.push("x"); return { issues: [issue(1)], full: false }; };
    let base = "";
    const intake = createIntake({ db, github, scheduler: { startRun: async (input) => { base = input.baseCommit!; throw new Error("stop here"); } } });
    db.setIssueIntake(repo, intakeFor());
    await intake.poll(repo);
    expect(repositories).toEqual([`git.example.com/me/fork${sequence}`]);
    expect(base).toBe(forkMain);
  });

  test("turning intake off while a poll waits on GitHub starts nothing and frees the issue", async () => {
    const { repo, repository } = await project();
    const { github } = fakeGitHub([issue(2)]);
    github.defaultBranch = async () => { db.setIssueIntake(repo, { ...intakeFor(), enabled: false }); return "main"; };
    const intake = createIntake({ db, github, scheduler: { startRun: async () => { throw new Error("must not start"); } } });
    db.setIssueIntake(repo, intakeFor());
    await intake.poll(repo);
    expect(intake.status(repo)).toMatchObject({ error: null, issues: [] });
    expect(db.claimIntakeIssue(repo, { repository, number: 2, title: "", url: "" })).toBe(true);
  });

  test("a failed fetch frees the issue for the next poll", async () => {
    const { repo } = await project();
    const { github } = fakeGitHub([issue(8)]);
    github.defaultBranch = async () => "no-such-branch";
    const intake = createIntake({ db, github, scheduler: { startRun: async () => { throw new Error("must not start"); } } });
    db.setIssueIntake(repo, intakeFor());
    await intake.poll(repo);
    expect(intake.status(repo).error).toContain("no-such-branch");
    expect(intake.status(repo).issues).toEqual([]);
  });

  test("does nothing while turned off, and explains a project without a GitHub remote", async () => {
    const { repo } = await project();
    const { github, labels } = fakeGitHub([issue(1)]);
    const intake = createIntake({ db, github, scheduler: { startRun: async () => { throw new Error("must not start"); } } });
    db.setIssueIntake(repo, { ...intakeFor(), enabled: false });
    await intake.poll(repo);
    expect(labels).toEqual([]);
    git(repo, "remote", "remove", "origin");
    db.setIssueIntake(repo, intakeFor());
    await intake.poll(repo);
    expect(intake.status(repo).error).toContain("no git remote");
  });

  test("an issue run ends in a pull request that closes the issue", async () => {
    const { repo, bare, repository, remoteMain } = await project();
    const { github, opened } = fakeGitHub([issue(7, "Add upstream notes", repository)]);
    const plan: Plan = { summary: "One task", stage: "build", verify: "", lessons: "", tasks: [{ id: "fix", title: "Fix", description: "Fix it", agentId: worker.id, reviewerId: "", dependsOn: [], acceptanceCriteria: "" }] };
    const runAgent: RunAgent = async (inv) => {
      if (inv.mode === "readonly") return { ok: true, text: "", structured: inv.prompt.includes("## Verification") ? { summary: "Issue resolved.", stage: "fix", verify: "", lessons: "", tasks: [] } : plan };
      expect(await Bun.file(join(inv.cwd, "upstream.txt")).exists()).toBe(true);
      await Bun.write(join(inv.cwd, `${basename(inv.cwd)}.txt`), "fixed\n");
      return { ok: true, text: "done" };
    };
    const scheduler = createScheduler({ db, runAgent, worktreeRoot: join(root, "worktrees"), publish: () => {}, github });
    const intake = createIntake({ db, scheduler, github });
    db.setIssueIntake(repo, intakeFor());
    await intake.poll(repo);
    const runId = intake.status(repo).issues[0]!.runId!;
    let run: Run = db.getRun(runId)!;
    for (let i = 0; i < 400 && run.pullRequest?.status !== "published" && run.pullRequest?.status !== "failed" && run.status !== "failed"; i++) {
      await Bun.sleep(25);
      run = db.getRun(runId)!;
    }
    expect(run).toMatchObject({ status: "completed", baseCommit: remoteMain, issue: { repository, number: 7 }, pullRequest: { status: "published", repository } });
    expect(opened.at(-1)!.body).toContain("Closes #7");
    expect(git(bare, "rev-parse", `refs/heads/${run.branch}`)).toBe(run.acceptedCommit!);
    await scheduler.waitForCleanup();
    await scheduler.shutdownPreviews();
  });
});

describe("issue intake API", () => {
  const { github } = fakeGitHub([]);
  const scheduler = createScheduler({ db, runAgent: async () => { throw new Error("no agents"); }, worktreeRoot: join(root, "api-worktrees"), publish: () => {}, github });
  const intake = createIntake({ db, scheduler, github });
  const server = startServer({ db, scheduler, intake, runAgent: async () => { throw new Error("no agents"); }, port: 0, ensureSkills: async () => [], searchSkills: async () => [] });
  afterAll(async () => {
    await scheduler.shutdownPreviews();
    server.stop(true);
  });
  const call = (path: string, method: string, body?: unknown) => fetch(`http://127.0.0.1:${server.port}${path}`, { method, headers: { "Content-Type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) });

  test("saves, validates and reports a project's intake", async () => {
    const { repo } = await project();
    const get = await call(`/api/projects/intake?workdir=${encodeURIComponent(repo)}`, "GET");
    expect(await get.json()).toEqual({ intake: null, issues: [], lastPolledAt: null, error: null });

    expect((await call("/api/projects/intake", "PUT", { workdir: repo, intake: { ...intakeFor(), label: "a,b" } })).status).toBe(400);
    expect((await call("/api/projects/intake", "PUT", { workdir: repo, intake: { ...intakeFor(), teamId: "missing" } })).status).toBe(409);
    expect((await call("/api/projects/intake", "PUT", { workdir: join(root, "not-a-repo"), intake: intakeFor() })).status).toBe(400);

    const saved = await call("/api/projects/intake", "PUT", { workdir: repo, intake: intakeFor() });
    expect(saved.status).toBe(200);
    expect((await saved.json() as IntakeStatus).intake).toEqual(intakeFor());
    const polled = await (await call("/api/projects/intake/poll", "POST", { workdir: repo })).json() as IntakeStatus;
    expect(polled).toMatchObject({ error: null, issues: [] });
    expect(polled.lastPolledAt).toBeNumber();
    expect((await call("/api/projects/intake/release", "POST", { workdir: repo, repository: "acme/app", number: 1 })).status).toBe(404);
    expect((await (await call("/api/projects/intake", "PUT", { workdir: repo, intake: null })).json() as IntakeStatus).intake).toBeNull();
  });
});
