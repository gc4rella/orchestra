import { useState } from "react";
import type { Run } from "../../shared/types.ts";
import { api } from "../api.ts";
import { Button } from "./UI.tsx";

/** Opens or updates the run's GitHub pull request for its accepted build. The run event carries the result. */
export function PullRequest({ run }: { run: Run }) {
  const [base, setBase] = useState("");
  const [draft, setDraft] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pr = run.pullRequest;
  const publishing = sending || pr?.status === "publishing";
  const published = pr?.number && pr.url ? pr : null;
  const ended = pr?.status === "merged" || pr?.status === "closed";
  const behind = !!published && !ended && !!run.acceptedCommit && published.commit !== run.acceptedCommit;

  const send = async () => {
    setSending(true);
    setError(null);
    try {
      await api<Run>(`/api/runs/${run.id}/publish`, { body: { ...(base.trim() && { base: base.trim() }), ...(!published && { draft }) } });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  };

  return <div className="pull-request">
    {published && <p className="pull-request-status" role="status">
      <span className={`status status-${behind ? "blocked" : "done"}`}>{pr?.status === "merged" ? "Merged" : pr?.status === "closed" ? "Closed" : behind ? "Earlier revision" : "Pull request open"}</span>
      <a href={published.url!} target="_blank" rel="noreferrer noopener">{published.repository} #{published.number}</a>
      {published.base && <span>into <code>{published.base}</code></span>}
    </p>}
    {published && !ended && run.autoPublish && <p className="hint">Orchestra follows this pull request: failing checks and review comments from people with write access (and installed GitHub Apps) go back to the team, up to three rounds.{pr?.lastFeedback ? ` ${pr.lastFeedback.replace(/\.$/, "")}.` : ""}</p>}
    {behind && <p className="hint">The run has accepted a newer build since this pull request was last pushed.</p>}
    {pr?.status === "failed" && !error && <p className="field-error" role="alert">Publishing failed: {pr.error}</p>}
    {error && <p className="field-error" role="alert">{error}</p>}
    {!ended && (!published || behind || pr?.status === "failed") && <form className="merge-readiness-form" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      {!published && <>
        <label>Merge into branch (optional)
          <input className="mono" maxLength={200} autoComplete="off" spellCheck={false} placeholder="Repository default branch" value={base} disabled={publishing} onChange={(e) => setBase(e.target.value)} />
        </label>
        <label className="autonomy-option">
          <input type="checkbox" checked={draft} disabled={publishing} onChange={(e) => setDraft(e.target.checked)} />
          <span>Open as a draft</span>
        </label>
      </>}
      <Button variant="small" type="submit" disabled={publishing} aria-busy={publishing}>
        {publishing ? "Publishing…" : published ? "Update pull request" : "Open pull request"}
      </Button>
    </form>}
    {!published && <p className="hint">Pushes the accepted revision to <code>{run.branch}</code> on the project’s GitHub remote and opens a pull request. Needs the GitHub CLI (<code>gh</code>) signed in. Your checkout and other branches are not changed.</p>}
  </div>;
}
