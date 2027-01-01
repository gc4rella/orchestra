/**
 * Pull requests through the GitHub CLI (`gh`), signed in by the user. The push itself is `pushCommit` in git.ts.
 * Values that reach argv use `--flag=value` so a title or branch can't be read as another flag.
 */

export class PublishError extends Error {}

type Result = { code: number; stdout: string; stderr: string };

const GH_TIMEOUT_MS = 60_000;

async function exec(argv: string[], cwd: string, { input, timeout }: { input?: string; timeout: number }): Promise<Result> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      cwd, stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe", timeout,
      // Never wait on an interactive prompt: fail with the CLI's message instead.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
    });
  } catch (e) {
    throw new PublishError(`Install the GitHub CLI (gh) and sign in with \`gh auth login\` to open pull requests (${(e as Error).message})`);
  }
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text(), proc.exited]);
  if (proc.signalCode) throw new PublishError("The GitHub CLI timed out");
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

export const failure = (what: string, r: Result) => new PublishError(`${what}: ${(r.stderr || r.stdout).split("\n").slice(-6).join("\n") || `exit code ${r.code}`}`);

/** `owner/name` for github.com, `host/owner/name` otherwise (the form `gh --repo` accepts). */
export function parseRemoteRepository(url: string): string | null {
  const match = url.trim().match(/^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/\s]+@)([^/:\s]+)(?::\d+)?[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  if (!match) return null;
  const [, host, owner, name] = match;
  if (!/^[\w.-]+$/.test(owner!) || !/^[\w.-]+$/.test(name!) || host!.startsWith("-") || owner!.startsWith("-") || name!.startsWith("-")) return null;
  return host!.toLowerCase() === "github.com" ? `${owner}/${name}` : `${host!.toLowerCase()}/${owner}/${name}`;
}

export type PullRequestRef = { number: number; url: string };
export const ISSUE_PAGE = 100;
export type GitHubIssue = { number: number; title: string; body: string; url: string };

function pullRequestFrom(url: string): PullRequestRef {
  const match = url.match(/https?:\/\/\S+\/pull\/(\d+)/);
  if (!match) throw new PublishError(`The GitHub CLI didn't return a pull request link: ${url.slice(0, 200)}`);
  return { number: Number(match[1]), url: match[0] };
}

export function createGitHub(gh = "gh") {
  const run = (cwd: string, args: string[], input?: string) => exec([gh, ...args], cwd, { input, timeout: GH_TIMEOUT_MS });

  async function defaultBranch(cwd: string, repository: string): Promise<string> {
    const r = await run(cwd, ["repo", "view", repository, "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"]);
    if (r.code !== 0) throw failure(`The GitHub CLI couldn't read ${repository}. Check \`gh auth status\``, r);
    if (!r.stdout) throw new PublishError(`${repository} has no default branch. Choose the base branch to open the pull request against.`);
    return r.stdout;
  }

  async function findPullRequest(cwd: string, repository: string, branch: string): Promise<PullRequestRef | null> {
    const r = await run(cwd, ["pr", "list", `--repo=${repository}`, `--head=${branch}`, "--state", "open", "--json", "number,url", "--limit", "1"]);
    if (r.code !== 0) throw failure(`The GitHub CLI couldn't list pull requests on ${repository}`, r);
    const [found] = JSON.parse(r.stdout || "[]") as { number: number; url: string }[];
    return found ? { number: found.number, url: found.url } : null;
  }

  /** Opens a pull request for `branch`, or refreshes the description of the open one. */
  async function openPullRequest(cwd: string, input: { repository: string; branch: string; base: string; title: string; body: string; draft: boolean }): Promise<PullRequestRef & { created: boolean }> {
    const existing = await findPullRequest(cwd, input.repository, input.branch);
    if (existing) {
      const r = await run(cwd, ["pr", "edit", String(existing.number), `--repo=${input.repository}`, "--body-file=-"], input.body);
      if (r.code !== 0) throw failure(`The GitHub CLI couldn't update pull request #${existing.number}`, r);
      return { ...existing, created: false };
    }
    const r = await run(cwd, ["pr", "create", `--repo=${input.repository}`, `--head=${input.branch}`, `--base=${input.base}`, `--title=${input.title}`, "--body-file=-", ...(input.draft ? ["--draft"] : [])], input.body);
    if (r.code !== 0) throw failure(`The GitHub CLI couldn't open a pull request on ${input.repository}`, r);
    return { ...pullRequestFrom(r.stdout.split("\n").at(-1) ?? ""), created: true };
  }

  /** `gh api` for `owner/name` or `host/owner/name`. */
  async function rest<T>(cwd: string, repository: string, path: string): Promise<T> {
    const parts = repository.split("/");
    const [host, slug] = parts.length === 3 ? [parts[0]!, `${parts[1]}/${parts[2]}`] : [null, repository];
    const r = await run(cwd, ["api", ...(host ? [`--hostname=${host}`] : []), `repos/${slug}/${path}`]);
    if (r.code !== 0) throw failure(`The GitHub CLI couldn't read ${path.split("?")[0]} on ${repository}`, r);
    return JSON.parse(r.stdout) as T;
  }

  /**
   * One page (from 1) of open issues carrying `label`, oldest first. Pull requests are left out of `issues`, so `full`
   * (the API returned a whole page) is what says whether another page may follow.
   */
  async function listIssues(cwd: string, repository: string, label: string, page = 1): Promise<{ issues: GitHubIssue[]; full: boolean }> {
    const query = new URLSearchParams({ labels: label, state: "open", sort: "created", direction: "asc", per_page: String(ISSUE_PAGE), page: String(page) });
    const items = await rest<{ number: number; title: string | null; body: string | null; html_url: string; pull_request?: unknown }[]>(cwd, repository, `issues?${query}`);
    const issues = items.filter((i) => !i.pull_request && Number.isInteger(i.number) && i.number > 0 && typeof i.html_url === "string")
      .map((i) => ({ number: i.number, title: String(i.title ?? ""), body: String(i.body ?? ""), url: i.html_url }));
    return { issues, full: items.length >= ISSUE_PAGE };
  }

  return { defaultBranch, findPullRequest, openPullRequest, listIssues };
}

export type GitHub = ReturnType<typeof createGitHub>;
