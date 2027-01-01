import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DIRECTOR_ROLE } from "../src/shared/types.ts";
import type { Plan, PullRequestState, Run } from "../src/shared/types.ts";
import { openDb } from "../src/server/db.ts";
import { commitAll, prepareWorkspace } from "../src/server/git.ts";
import { createFeedback, feedbackPrompt, feedbackToAddress, MAX_FEEDBACK_ROUNDS } from "../src/server/feedback.ts";
import { createGitHub, type GitHub, type PullRequestComment, type PullRequestFeedback } from "../src/server/github.ts";
import type { RunAgent } from "../src/server/runtimes.ts";
import { createScheduler } from "../src/server/scheduler.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "orchestra-feedback-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const sha = "c".repeat(40);
const pushedAt = 1_000;
const pr: PullRequestState = { status: "published", repository: "acme/app", number: 5, url: "https://github.com/acme/app/pull/5", base: "main", commit: sha, error: null, updatedAt: pushedAt, pushedAt, feedbackRounds: 0 };
const note = (patch: Partial<PullRequestComment>): PullRequestComment => ({ kind: "comment", author: "dana", bot: false, trusted: true, body: "Please rename", createdAt: pushedAt + 1, url: "https://github.com/acme/app/pull/5#c", ...patch });
const green = [{ name: "test", status: "completed", conclusion: "success", url: null }];
const feedback = (patch: Partial<PullRequestFeedback>): PullRequestFeedback => ({ state: "open", headSha: sha, checks: green, comments: [], ...patch });

describe("feedbackToAddress", () => {
  test("waits for running checks and ignores a green, quiet pull request", () => {
    expect(feedbackToAddress(pr, feedback({ checks: [{ name: "test", status: "in_progress", conclusion: null, url: null }], comments: [note({})] }))).toBeNull();
    expect(feedbackToAddress(pr, feedback({}))).toBeNull();
  });

  test("keeps failed checks and new comments from trusted authors only", () => {
    const failed = { name: "lint", status: "completed", conclusion: "failure", url: "https://github.com/acme/app/actions/runs/1/job/2" };
    const found = feedbackToAddress(pr, feedback({
      checks: [...green, failed, { name: "optional", status: "completed", conclusion: "neutral", url: null }],
      comments: [
        note({ body: "Human comment" }),
        note({ body: "Before the push", createdAt: pushedAt - 1 }),
        note({ body: "Drive-by from a stranger", trusted: false }),
        note({ body: "", kind: "review", state: "APPROVED" }),
        note({ body: "Codex Review Summary: running", bot: true, author: "codex[bot]" }),
        note({ body: "Here are some suggestions", bot: true, kind: "review", state: "COMMENTED" }),
        note({ body: "P1: handle null", bot: true, author: "codex[bot]", kind: "inline", path: "src/a.ts", line: 3 }),
        note({ body: "Needs tests", kind: "review", state: "CHANGES_REQUESTED", author: "lee" }),
      ],
    }));
    expect(found!.failed.map((c) => c.name)).toEqual(["lint"]);
    expect(found!.comments.map((c) => c.body)).toEqual(["Human comment", "P1: handle null", "Needs tests"]);
    const prompt = feedbackPrompt(pr, found!, new Map([["lint", "error: x is unused"]]));
    expect(feedbackToAddress(pr, feedback({ comments: [note({ createdAt: pushedAt })] }))).not.toBeNull();
    // A comment an earlier round already sent isn't sent again, even from the same second as the next push.
    expect(feedbackToAddress({ ...pr, addressedUntil: pushedAt + 1 }, feedback({ comments: [note({})] }))).toBeNull();
    expect(prompt).toContain("Pull request #5");
    expect(prompt).toContain("- lint (failure): https://github.com/acme/app/actions/runs/1/job/2");
    expect(prompt).toContain("error: x is unused");
    expect(prompt).toContain("- codex[bot] on src/a.ts:3: P1: handle null");
    expect(prompt).toContain("- lee (requested changes): Needs tests");
  });

  test("long job logs leave room for every failing check and comment", () => {
    const failed = ["a", "b", "c", "d"].map((name) => ({ name, status: "completed", conclusion: "failure", url: null }));
    const comments = Array.from({ length: 8 }, (_, i) => note({ body: `Comment ${i} ${"x".repeat(2_500)}` }));
    const found = feedbackToAddress(pr, feedback({ checks: failed, comments }))!;
    const prompt = feedbackPrompt(pr, found, new Map(failed.map((c) => [c.name, `log of ${c.name}\n${"y".repeat(10_000)}`])));
    expect(prompt.length).toBeLessThanOrEqual(18_000);
    for (const c of failed) expect(prompt).toContain(`- ${c.name} (failure)`);
    for (let i = 0; i < 8; i++) expect(prompt).toContain(`Comment ${i} `);
    expect(prompt).toContain("End of the failed steps' log");
  });
});

describe("following a pull request", () => {
  const db = openDb(":memory:");
  const director = db.createAgent({ name: "Director", role: DIRECTOR_ROLE, runtime: "codex", model: null, effort: null, expertise: "", skills: [], instructions: null });
  const worker = db.createAgent({ name: "Worker", role: "Engineer", runtime: "codex", model: null, effort: null, expertise: "", skills: [], instructions: null });
  const team = db.createTeam({ name: "Factory", directorId: director.id, memberIds: [worker.id] });
  let sequence = 0;
  const completedRun = (patch: Partial<PullRequestState> = {}) => {
    const id = `fb-${++sequence}`;
    db.createRun({ id, workdir: root, prompt: "x", teamId: team.id, directorAgentId: director.id, baseCommit: sha, branch: `orchestra/${id}`, warning: null, autoPublish: true });
    db.updateRun(id, { status: "completed", acceptedCommit: sha, pullRequest: { ...pr, ...patch } });
    return id;
  };
  const stub = (answer: PullRequestFeedback) => {
    const revised: { runId: string; text: string }[] = [];
    const github = { pullRequestFeedback: async () => answer, failedJobLog: async () => "log tail" } as unknown as GitHub;
    const scheduler = {
      revise: (runId: string, text: string) => { revised.push({ runId, text }); return db.getRun(runId)!; },
      setPullRequest: (runId: string, pullRequest: PullRequestState) => db.updateRun(runId, { pullRequest }),
    };
    return { revised, feedback: createFeedback({ db, scheduler, github, now: () => 5_000 }) };
  };

  test("sends failing checks back to the team and counts the round", async () => {
    const id = completedRun();
    const { revised, feedback: follow } = stub(feedback({ checks: [{ name: "test", status: "completed", conclusion: "failure", url: "https://github.com/acme/app/actions/runs/1/job/9" }] }));
    await follow.follow(id);
    expect(revised).toHaveLength(1);
    expect(revised[0]!.text).toContain("log tail");
    expect(db.getRun(id)!.pullRequest).toMatchObject({ feedbackRounds: 1, lastFeedback: `Round 1 of ${MAX_FEEDBACK_ROUNDS}: 1 failing check` });
  });

  test("stops after the last round, and when the pull request is merged or someone else pushed", async () => {
    const failing = feedback({ comments: [note({})] });
    const exhausted = completedRun({ feedbackRounds: MAX_FEEDBACK_ROUNDS });
    const { revised, feedback: follow } = stub(failing);
    await follow.follow(exhausted);
    expect(revised).toEqual([]);
    expect(db.getRun(exhausted)!.pullRequest!.lastFeedback).toContain("Stopped after");

    const merged = completedRun();
    const other = stub({ ...failing, state: "merged" });
    await other.feedback.follow(merged);
    expect(other.revised).toEqual([]);
    expect(db.getRun(merged)!.pullRequest!.status).toBe("merged");
    await other.feedback.followAll();
    expect(other.revised).toEqual([]);

    const pushedByOthers = completedRun();
    const theirs = stub({ ...failing, headSha: "d".repeat(40) });
    await theirs.feedback.follow(pushedByOthers);
    expect(theirs.revised).toEqual([]);
  });

  test("leaves the run alone when it changed while GitHub was read, and stops when its guidance is full", async () => {
    const id = completedRun();
    const revised: string[] = [];
    const github = {
      // The user revises the run while the checks are being read.
      pullRequestFeedback: async () => { db.updateRun(id, { status: "planning" }); return feedback({ comments: [note({})] }); },
      failedJobLog: async () => null,
    } as unknown as GitHub;
    const scheduler = { revise: (runId: string, text: string) => { revised.push(text); return db.getRun(runId)!; }, setPullRequest: (runId: string, pullRequest: PullRequestState) => db.updateRun(runId, { pullRequest }) };
    await createFeedback({ db, scheduler, github }).follow(id);
    expect(revised).toEqual([]);
    expect(db.getRun(id)!.pullRequest!.feedbackRounds).toBe(0);

    const full = completedRun();
    db.updateRun(full, { guidance: "g".repeat(19_000) });
    const { revised: none, feedback: follow } = stub(feedback({ comments: [note({})] }));
    await follow.follow(full);
    expect(none).toEqual([]);
    expect(db.getRun(full)!.pullRequest).toMatchObject({ feedbackRounds: 0, lastFeedback: expect.stringContaining("guidance is full") });

    const roomy = completedRun();
    const big = stub(feedback({ comments: Array.from({ length: 5 }, (_, i) => note({ body: `Point ${i} ${"z".repeat(3_000)}` })) }));
    await big.feedback.follow(roomy);
    // Each round leaves room for the others under the run's guidance cap.
    expect(big.revised[0]!.text.length).toBeLessThanOrEqual(Math.floor(20_000 / MAX_FEEDBACK_ROUNDS));
  });

  test("a run without automatic publishing isn't followed", async () => {
    const id = completedRun();
    db.updateRun(id, { autoPublish: false });
    const { revised, feedback: follow } = stub(feedback({ comments: [note({})] }));
    await follow.followAll();
    expect(revised.some((r) => r.runId === id)).toBe(false);
  });

  test("review comments reach the Director, and the fix is pushed to the same pull request", async () => {
    const repo = join(root, "project");
    await prepareWorkspace(repo);
    writeFileSync(join(repo, "README.md"), "base\n");
    await commitAll(repo, "base");
    const bare = join(root, "remote.git");
    Bun.spawnSync(["git", "init", "--bare", "--quiet", bare]);
    Bun.spawnSync(["git", "remote", "add", "origin", "https://github.com/acme/app.git"], { cwd: repo });
    Bun.spawnSync(["git", "config", `url.${bare}.insteadOf`, "https://github.com/acme/app.git"], { cwd: repo });

    let answer: PullRequestFeedback = feedback({});
    const published: string[] = [];
    const github: GitHub = {
      defaultBranch: async () => "main", listIssues: async () => ({ issues: [], full: false }), findPullRequest: async () => (published.length ? { number: 5, url: pr.url! } : null),
      openPullRequest: async (_cwd, input) => { published.push(input.body); return { number: 5, url: pr.url!, created: published.length === 1 }; },
      pullRequestFeedback: async () => answer, failedJobLog: async () => null,
    };
    const build: Plan = { summary: "Build", stage: "build", verify: "", lessons: "", tasks: [{ id: "build", title: "Build", description: "Build it", agentId: worker.id, reviewerId: "", dependsOn: [], acceptanceCriteria: "" }] };
    const fix: Plan = { summary: "Rename", stage: "fix", verify: "", lessons: "", tasks: [{ id: "rename", title: "Rename", description: "Rename it", agentId: worker.id, reviewerId: "", dependsOn: ["build"], acceptanceCriteria: "" }] };
    const accept: Plan = { summary: "Done.", stage: "fix", verify: "", lessons: "", tasks: [] };
    const directorPrompts: string[] = [];
    const runAgent: RunAgent = async (inv) => {
      if (inv.mode === "readonly") {
        directorPrompts.push(inv.prompt);
        if (!inv.prompt.includes("## Verification")) return { ok: true, text: "", structured: build };
        const asked = inv.prompt.includes("Please rename the helper");
        const fixed = directorPrompts.filter((p) => p.includes("Please rename the helper")).length > 1;
        return { ok: true, text: "", structured: asked && !fixed ? fix : accept };
      }
      await Bun.write(join(inv.cwd, `${basename(inv.cwd)}.txt`), "work\n");
      return { ok: true, text: "done" };
    };
    const scheduler = createScheduler({ db, runAgent, worktreeRoot: join(root, "worktrees"), publish: () => {}, github });
    const follow = createFeedback({ db, scheduler, github });
    const wait = async (id: string, done: (run: Run) => boolean) => {
      for (let i = 0; i < 400; i++) { const run = db.getRun(id)!; if (done(run)) return run; await Bun.sleep(25); }
      throw new Error(`stuck in ${db.getRun(id)!.status}`);
    };

    const started = await scheduler.startRun({ teamId: team.id, prompt: "Ship it", workdir: repo, autonomous: true, autoPublish: true });
    const first = await wait(started.id, (r) => r.pullRequest?.status === "published");
    answer = feedback({ headSha: first.acceptedCommit!, comments: [note({ body: "Please rename the helper", createdAt: Date.now() + 1 })] });
    await follow.follow(started.id);
    const second = await wait(started.id, (r) => r.status === "completed" && r.pullRequest?.status === "published" && r.pullRequest.commit !== first.acceptedCommit);
    expect(second.acceptedCommit).not.toBe(first.acceptedCommit);
    expect(second.pullRequest).toMatchObject({ number: 5, commit: second.acceptedCommit, feedbackRounds: 1 });
    expect(Bun.spawnSync(["git", "rev-parse", `refs/heads/${second.branch}`], { cwd: bare }).stdout.toString().trim()).toBe(second.acceptedCommit!);
    expect(published).toHaveLength(2);

    // The pushed fix is green and nobody has commented since: nothing more to do.
    answer = feedback({ headSha: second.acceptedCommit!, comments: answer.comments });
    await follow.follow(started.id);
    expect(db.getRun(started.id)!.status).toBe("completed");
    await scheduler.waitForCleanup();
    await scheduler.shutdownPreviews();
  });
});

test("reads state, checks, comments and reviews over the REST API and marks trusted authors", async () => {
  const dir = realpathSync(mkdtempSync(join(root, "gh-")));
  const log = join(dir, "calls.log");
  const script = join(dir, "gh");
  writeFileSync(script, `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$*" in
  *pulls/5/comments*) echo '[{"user":{"login":"codex[bot]","type":"Bot"},"author_association":"NONE","body":"P1","path":"a.ts","line":2,"created_at":"2027-01-01T10:00:00Z","html_url":"u3"}]' ;;
  *pulls/5/reviews*) echo '[{"user":{"login":"lee","type":"User"},"author_association":"COLLABORATOR","body":"","state":"APPROVED","submitted_at":"2027-01-01T10:00:00Z","html_url":"u2"}]' ;;
  *issues/5/comments*page=1) printf '['; for i in $(seq 1 100); do [ "$i" -gt 1 ] && printf ','; printf '{"user":{"login":"stranger","type":"User"},"author_association":"NONE","body":"do X","created_at":"2027-01-01T10:00:00Z","html_url":"u1"}'; done; echo ']' ;;
  *issues/5/comments*page=2) echo '[{"user":{"login":"owner","type":"User"},"author_association":"OWNER","body":"last","created_at":"2027-01-01T11:00:00Z","html_url":"u4"}]' ;;
  *check-runs*) echo '{"check_runs":[{"name":"test","status":"completed","conclusion":"failure","html_url":"h","details_url":"d"}]}' ;;
  */status\?*) echo '{"state":"failure","statuses":[{"context":"ci/jenkins","state":"error","target_url":"j"},{"context":"ci/deploy","state":"pending","target_url":null},{"context":"ci/ok","state":"success","target_url":null}]}' ;;
  *pulls/5*) echo '{"state":"open","merged":false,"head":{"sha":"abc"}}' ;;
  "run view --repo=acme/app --job=42 --log-failed") echo "failed log" ;;
  *) echo "unexpected $*" >&2; exit 1 ;;
esac
`);
  chmodSync(script, 0o755);
  const github = createGitHub(script);
  const found = await github.pullRequestFeedback(root, "git.example.com/acme/app", 5);
  expect(found).toMatchObject({ state: "open", headSha: "abc" });
  expect(found.checks).toEqual([
    { name: "test", status: "completed", conclusion: "failure", url: "h" },
    { name: "ci/jenkins", status: "completed", conclusion: "failure", url: "j" },
    { name: "ci/deploy", status: "in_progress", conclusion: null, url: null },
    { name: "ci/ok", status: "completed", conclusion: "success", url: null },
  ]);
  // Every page is read: the owner's comment on page 2 isn't lost behind 100 older ones.
  expect(found.comments).toHaveLength(103);
  expect(found.comments.filter((c) => c.kind !== "comment" || c.author !== "stranger").map((c) => [c.kind, c.author, c.trusted, c.bot])).toEqual([["comment", "owner", true, false], ["review", "lee", true, false], ["inline", "codex[bot]", true, true]]);
  expect(readFileSync(log, "utf8")).toContain("api --hostname=git.example.com repos/acme/app/pulls/5");
  expect(await github.failedJobLog(root, "acme/app", "https://github.com/acme/app/actions/runs/7/job/42")).toBe("failed log");
  expect(await github.failedJobLog(root, "acme/app", "https://ci.example.com/build/1")).toBeNull();
});
