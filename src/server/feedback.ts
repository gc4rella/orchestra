import type { PullRequestState, Run } from "../shared/types.ts";
import type { Db } from "./db.ts";
import { clip } from "./director.ts";
import type { GitHub, PullRequestComment, PullRequestFeedback } from "./github.ts";
import { MAX_GUIDANCE, type Scheduler } from "./scheduler.ts";

/** Automatic rounds per run on its pull request's failing checks and review comments; then it waits for the user. */
export const MAX_FEEDBACK_ROUNDS = 3;
export const FEEDBACK_INTERVAL_MS = 2 * 60_000;
const FAILED = new Set(["failure", "timed_out", "action_required", "startup_failure"]);
const MAX_LOG = 6_000;
const MAX_FEEDBACK = 18_000;
const MIN_FEEDBACK = 2_000;

/**
 * What needs work on the pushed revision: failed checks once every check has finished, and comments made after the
 * push by people with write access (from bots, only inline comments and change requests, not status summaries).
 * Null while checks are running, or when nothing needs work.
 */
export function feedbackToAddress(pr: PullRequestState, feedback: PullRequestFeedback) {
  if (feedback.checks.some((c) => c.status !== "completed")) return null;
  const failed = feedback.checks.filter((c) => c.conclusion && FAILED.has(c.conclusion));
  const since = pr.pushedAt ?? pr.updatedAt;
  const addressed = pr.addressedUntil ?? -Infinity;
  const comments = feedback.comments.filter((c) => c.trusted && c.createdAt >= since && c.createdAt > addressed && c.body.trim()
    && (c.kind === "inline" || (c.kind === "review" ? c.state === "CHANGES_REQUESTED" || !c.bot : !c.bot)));
  return failed.length || comments.length ? { failed, comments } : null;
}

const where = (c: PullRequestComment) => c.kind === "inline" ? ` on ${c.path}${c.line ? `:${c.line}` : ""}` : c.kind === "review" && c.state === "CHANGES_REQUESTED" ? " (requested changes)" : "";

/**
 * Every failing check and comment gets its line first; job logs share what room is left, so long logs can't push
 * feedback out of the prompt (the round counts as addressing all of it, and it predates the next push).
 */
export function feedbackPrompt(pr: PullRequestState, found: NonNullable<ReturnType<typeof feedbackToAddress>>, logs: Map<string, string>, max = MAX_FEEDBACK) {
  const header = `Pull request #${pr.number} (${pr.url}) got feedback on the pushed revision ${pr.commit}. Address every point below, then verify again. If a comment is wrong or out of scope, say so in your report instead of changing the code.`;
  const perComment = Math.min(3_000, Math.floor(max / 2 / Math.max(1, found.comments.length)));
  const comments = found.comments.map((c) => `- ${c.author}${where(c)}: ${clip(c.body.trim(), perComment)}`);
  const checkLine = (c: (typeof found.failed)[number]) => `- ${c.name} (${c.conclusion})${c.url ? `: ${c.url}` : ""}`;
  const fixed = [header, ...found.failed.map(checkLine), ...comments].join("\n\n").length + 100;
  const withLogs = found.failed.filter((c) => logs.has(c.name)).length;
  const perLog = withLogs ? Math.min(MAX_LOG, Math.floor(Math.max(0, max - fixed) / withLogs) - 60) : 0;
  const parts = [header];
  if (found.failed.length) {
    parts.push("## Failing checks", ...found.failed.map((c) => {
      const log = logs.get(c.name);
      return `${checkLine(c)}${log && perLog > 200 ? `\n\nEnd of the failed steps' log:\n\`\`\`\n${log.slice(-perLog)}\n\`\`\`` : ""}`;
    }));
  }
  if (comments.length) parts.push("## Review comments", ...comments);
  return clip(parts.join("\n\n"), max);
}

/**
 * Follows the pull requests of runs that publish automatically: when checks fail or reviewers comment on the pushed
 * revision, the run is revised with that feedback (which publishes the fix to the same pull request), at most
 * `MAX_FEEDBACK_ROUNDS` times. A merged or closed pull request ends it.
 */
export function createFeedback({ db, scheduler, github, now = Date.now }: {
  db: Db; scheduler: Pick<Scheduler, "revise" | "setPullRequest">; github: GitHub; now?: () => number;
}) {
  const inflight = new Map<string, Promise<void>>();
  const followed = (run: Run) => run.autoPublish && run.status === "completed" && run.pullRequest?.status === "published"
    && !!run.pullRequest.number && !!run.pullRequest.repository && run.pullRequest.commit === run.acceptedCommit;

  async function check(run: Run) {
    const pr = run.pullRequest!;
    const feedback = await github.pullRequestFeedback(run.workdir, pr.repository!, pr.number!);
    if (feedback.state !== "open") {
      scheduler.setPullRequest(run.id, { ...pr, status: feedback.state, updatedAt: now() });
      return;
    }
    // Someone else pushed to the branch: their commits are theirs to follow up, and the next publish won't overwrite them.
    if (feedback.headSha !== pr.commit) return;
    const found = feedbackToAddress(pr, feedback);
    if (!found) return;
    const rounds = pr.feedbackRounds ?? 0;
    if (rounds >= MAX_FEEDBACK_ROUNDS) {
      if (!pr.lastFeedback?.startsWith("Stopped")) scheduler.setPullRequest(run.id, { ...pr, lastFeedback: `Stopped after ${MAX_FEEDBACK_ROUNDS} automatic rounds. Review the pull request, then send the team feedback from Changes.`, updatedAt: now() });
      return;
    }
    const logs = new Map<string, string>();
    for (const c of found.failed) {
      const log = await github.failedJobLog(run.workdir, pr.repository!, c.url).catch(() => null);
      if (log) logs.set(c.name, log);
    }
    // The GitHub calls took a while: the user may have revised or published the run meanwhile.
    const latest = db.getRun(run.id);
    const current = latest && followed(latest) ? latest.pullRequest! : null;
    if (!current || current.commit !== pr.commit || current.pushedAt !== pr.pushedAt || (current.feedbackRounds ?? 0) !== rounds) return;
    // Feedback joins the run's guidance, which is capped: leave the rest of the rounds their share rather than fail.
    const room = Math.min(MAX_FEEDBACK, MAX_GUIDANCE - latest!.guidance.length - 2);
    if (room < MIN_FEEDBACK) {
      scheduler.setPullRequest(run.id, { ...current, lastFeedback: "Stopped: the run's guidance is full. Review the pull request, then send the team feedback from Changes.", updatedAt: now() });
      return;
    }
    const summary = [found.failed.length && `${found.failed.length} failing check${found.failed.length === 1 ? "" : "s"}`, found.comments.length && `${found.comments.length} review comment${found.comments.length === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
    // Count the round before revising, so a failure to revise can't turn into an unbounded retry loop.
    scheduler.setPullRequest(run.id, { ...current, feedbackRounds: rounds + 1, addressedUntil: Math.max(current.addressedUntil ?? 0, ...found.comments.map((c) => c.createdAt)), lastFeedback: `Round ${rounds + 1} of ${MAX_FEEDBACK_ROUNDS}: ${summary}`, updatedAt: now() });
    scheduler.revise(run.id, feedbackPrompt(current, found, logs, Math.min(room, Math.floor(MAX_GUIDANCE / MAX_FEEDBACK_ROUNDS))));
  }

  function follow(runId: string): Promise<void> {
    const running = inflight.get(runId);
    if (running) return running;
    const run = db.getRun(runId);
    if (!run || !followed(run)) return Promise.resolve();
    const work = check(run).catch((e) => {
      const note = `Couldn't read the pull request's checks and comments: ${(e as Error).message}`;
      const latest = db.getRun(runId)?.pullRequest;
      if (latest && latest.lastFeedback !== note) scheduler.setPullRequest(runId, { ...latest, lastFeedback: note, updatedAt: now() });
    }).finally(() => inflight.delete(runId));
    inflight.set(runId, work);
    return work;
  }

  const followAll = () => Promise.all(db.listRuns().filter(followed).map((run) => follow(run.id))).then(() => {});

  let timer: ReturnType<typeof setInterval> | null = null;
  function start(intervalMs = FEEDBACK_INTERVAL_MS) {
    if (timer) return;
    timer = setInterval(() => void followAll(), intervalMs);
    timer.unref();
  }
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { follow, followAll, start, stop };
}

export type Feedback = ReturnType<typeof createFeedback>;
