import { useEffect, useState } from "react";
import type { IntakeStatus, IssueIntake, RunLimits, Team } from "../../shared/types.ts";
import { api } from "../api.ts";
import { Button, Notice } from "./UI.tsx";

const statusUrl = (workdir: string) => `/api/projects/intake?workdir=${encodeURIComponent(workdir)}`;

/**
 * The project's GitHub issue intake. It reuses the team, check command and budget chosen on this page, so saving
 * records those with the label.
 */
export function IssueIntakeEditor({ workdir, team, checkCommand, limits }: { workdir: string; team: Team | undefined; checkCommand: string; limits: RunLimits }) {
  const [status, setStatus] = useState<IntakeStatus | null>(null);
  const [label, setLabel] = useState("orchestra");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setStatus(null);
    setError(null);
    api<IntakeStatus>(statusUrl(workdir))
      .then((s) => { if (live) { setStatus(s); setLabel(s.intake?.label ?? "orchestra"); } })
      .catch((e) => live && setError((e as Error).message));
    return () => { live = false; };
  }, [workdir]);

  const call = async (path: string, body: unknown, method?: string) => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await api<IntakeStatus>(path, { body, ...(method && { method }) }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const save = () => {
    if (!team) { setError("Pick a team first: its Director plans each issue's run."); return; }
    const intake: IssueIntake = { enabled: true, label: label.trim(), teamId: team.id, checkCommand: checkCommand.trim(), limits };
    void call("/api/projects/intake", { workdir, intake }, "PUT");
  };

  const intake = status?.intake;
  const on = !!intake?.enabled;
  return <div className="issue-intake">
    <p className="issue-intake-head">
      <strong>Work from GitHub issues</strong>
      <span className={`status status-${on ? "done" : "blocked"}`}>{on ? `On · label “${intake.label}”` : "Off"}</span>
    </p>
    <p className="hint">
      Every few minutes Orchestra takes the oldest open issue with this label, one at a time, and starts an autonomous run for it from the repository’s default branch.
      The run opens a pull request that closes the issue when merged. Only people with triage access can label issues, so labeling is the approval to work on one; its text becomes the brief that agents follow unsandboxed.
      Uses the team, check command and run budget chosen on this page{team ? ` (${team.name})` : ""}. Needs the GitHub CLI (<code>gh</code>) signed in.
    </p>
    {/* Not a form: this sits inside the new-run form, and a nested submit would start a run. */}
    <div className="merge-readiness-form">
      <label>Issue label
        <input className="mono" maxLength={50} value={label} disabled={busy || !status} onChange={(e) => setLabel(e.target.value.replace(/[\r\n,]/g, ""))}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); save(); } }} />
      </label>
      <Button variant="small" type="button" disabled={busy || !status || !label.trim()} onClick={() => save()}>{on ? "Save" : "Turn on"}</Button>
      {on && <Button variant="small" type="button" disabled={busy} onClick={() => void call("/api/projects/intake/poll", { workdir })}>Check now</Button>}
      {/* Turning off keeps the saved settings, so it can't fail on unsaved edits elsewhere on the page. */}
      {on && <Button variant="small" type="button" disabled={busy} onClick={() => void call("/api/projects/intake", { workdir, intake: { ...intake, enabled: false } }, "PUT")}>Turn off</Button>}
    </div>
    {error && <Notice>{error}</Notice>}
    {status?.error && <p className="field-error" role="alert">Last check failed: {status.error}</p>}
    {status?.lastPolledAt && !status.error && <p className="hint" role="status">Last checked {new Date(status.lastPolledAt).toLocaleTimeString()}.</p>}
    {!!status?.issues.length && <ul className="issue-intake-issues" aria-label="Issues taken">
      {status.issues.map((issue) => <li key={`${issue.repository}#${issue.number}`}>
        <a href={issue.url} target="_blank" rel="noreferrer noopener">#{issue.number}</a> {issue.title}
        {issue.runId ? <> · <a href={`#/runs/${issue.runId}`}>run</a></> : issue.error ? <span className="field-error"> · couldn’t start: {issue.error}</span> : <span className="muted"> · run deleted</span>}
        {" "}<Button variant="small" type="button" disabled={busy} onClick={() => void call("/api/projects/intake/release", { workdir, repository: issue.repository, number: issue.number })}>Take again</Button>
      </li>)}
    </ul>}
  </div>;
}
