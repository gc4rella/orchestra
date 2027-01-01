import type { IntakeStatus, IssueIntake, RunIssue } from "../shared/types.ts";
import type { Db } from "./db.ts";
import { clip } from "./director.ts";
import { fetchBranch, publishRemote, WorkspaceError } from "./git.ts";
import { parseRemoteRepository, type GitHub, type GitHubIssue } from "./github.ts";
import type { Scheduler } from "./scheduler.ts";

export const INTAKE_INTERVAL_MS = 5 * 60_000;
/** Pages of 100 issues read per poll, so a long backlog of taken issues is bounded too. */
const MAX_PAGES = 20;
/** Runs that still hold the project's intake slot: one issue at a time per project, so runs don't race on the same base. */
const ACTIVE = new Set(["planning", "running", "pausing", "awaiting_approval"]);

export function issuePrompt(issue: RunIssue, body: string) {
  return `Resolve GitHub issue #${issue.number} in ${issue.repository}: ${issue.title}
${issue.url}

The issue as written on GitHub:

${clip(body.trim() || "(no description)", 12_000)}`;
}

/**
 * Issue intake: for each project that enabled it, takes the oldest open issue with the project's label that it hasn't
 * taken before and starts an autonomous run for it from the remote's default branch, which opens a pull request when
 * it finishes. Applying a label needs triage access on GitHub, so the label is the approval to work on an issue.
 */
export function createIntake({ db, scheduler, github, intervalMs = INTAKE_INTERVAL_MS, now = Date.now }: {
  db: Db; scheduler: Pick<Scheduler, "startRun">; github: GitHub; intervalMs?: number; now?: () => number;
}) {
  const polls = new Map<string, { lastPolledAt: number | null; error: string | null }>();
  const inflight = new Map<string, Promise<void>>();
  let timer: ReturnType<typeof setInterval> | null = null;

  /** The intake as saved now: a change made while a poll awaited GitHub wins over the settings it started with. */
  const unchanged = (workdir: string, intake: IssueIntake) => {
    const current = db.getIssueIntake(workdir);
    return !!current?.enabled && current.label === intake.label && current.teamId === intake.teamId;
  };

  async function take(workdir: string, intake: IssueIntake) {
    if (db.listRuns().some((r) => r.workdir === workdir && r.issue && ACTIVE.has(r.status))) return;
    const remote = await publishRemote(workdir);
    const repository = parseRemoteRepository(remote.url);
    if (!repository) throw new WorkspaceError(`Remote ${remote.name} is not a GitHub repository URL`);
    // Page past issues taken before, which stay open while their pull requests wait for review.
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { issues, full }: { issues: GitHubIssue[]; full: boolean } = await github.listIssues(workdir, repository, intake.label, page);
      for (const found of issues) {
        const issue: RunIssue = { repository, number: found.number, title: clip(found.title, 200), url: found.url };
        if (!db.claimIntakeIssue(workdir, issue)) continue;
        let baseCommit: string;
        try {
          // From the same URL the repository was read from (the push URL when set), not the remote's fetch URL.
          baseCommit = await fetchBranch(workdir, remote.name, remote.url, await github.defaultBranch(workdir, repository));
        } catch (e) {
          db.releaseIntakeIssue(workdir, repository, issue.number); // nothing started: take it again on the next poll
          throw e;
        }
        const latest = db.getIssueIntake(workdir);
        if (!latest || !unchanged(workdir, intake)) {
          db.releaseIntakeIssue(workdir, repository, issue.number);
          return;
        }
        try {
          const run = await scheduler.startRun({
            teamId: latest.teamId, prompt: issuePrompt(issue, found.body), workdir, autonomous: true, autoPublish: true,
            checkCommand: latest.checkCommand, limits: latest.limits, issue, baseCommit,
          });
          db.settleIntakeIssue(workdir, repository, issue.number, { runId: run.id });
        } catch (e) {
          db.settleIntakeIssue(workdir, repository, issue.number, { error: (e as Error).message });
          throw e;
        }
        return;
      }
      if (!full) return;
    }
  }

  /** Polls one project now; a poll already in progress for it is awaited instead of started twice. */
  function poll(workdir: string): Promise<void> {
    const running = inflight.get(workdir);
    if (running) return running;
    const intake = db.getIssueIntake(workdir);
    if (!intake?.enabled) return Promise.resolve();
    const work = take(workdir, intake)
      .then(() => { polls.set(workdir, { lastPolledAt: now(), error: null }); })
      .catch((e) => { polls.set(workdir, { lastPolledAt: now(), error: (e as Error).message }); })
      .finally(() => inflight.delete(workdir));
    inflight.set(workdir, work);
    return work;
  }

  const pollAll = () => Promise.all(db.listIssueIntakes().map(({ workdir }) => poll(workdir))).then(() => {});

  function status(workdir: string): IntakeStatus {
    const poll = polls.get(workdir);
    return { intake: db.getIssueIntake(workdir), issues: db.listIntakeIssues(workdir), lastPolledAt: poll?.lastPolledAt ?? null, error: poll?.error ?? null };
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => void pollAll(), intervalMs);
    timer.unref();
    setTimeout(() => void pollAll(), 5_000).unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { poll, pollAll, status, start, stop };
}

export type Intake = ReturnType<typeof createIntake>;
