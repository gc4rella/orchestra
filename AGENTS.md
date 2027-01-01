# AGENTS.md

Guidance for coding agents working on Orchestra. For what the product does from a user's point of view, read `README.md`.

## What this is

Orchestra is a local web app that directs AI coding agents. The user registers local agent CLIs (Claude Code, Codex) as a team of roles. One agent is the **Director**: it plans the work and assigns it to the rest of the team. Agents then work in parallel in git worktrees, and their work is merged into a branch for the user to review.

It is one Bun process: a REST API plus WebSocket (`Bun.serve`), SQLite (`bun:sqlite`), agent processes started with `Bun.spawn`, and a React UI bundled by Bun's HTML import.

## Commands

```sh
bun install
bun run dev          # http://127.0.0.1:4321 (PORT, ORCHESTRA_HOME to override)
bun test             # all tests; fake agent invocations, no model calls
bun run typecheck    # tsc --noEmit
```

Before you finish a change, `bun test` and `bun run typecheck` must both pass.

## Layout

| Path | Owns |
|---|---|
| `src/shared/types.ts` | Types shared by server and UI, `DIRECTOR_ROLE` / `isDirector`, `PLAN_STAGES` |
| `src/server/index.ts` | Entry point: wires the db, scheduler and HTTP server |
| `src/server/http.ts` | Routes, the request guard (`checkRequest`), zod body validation, the single-Director rule |
| `src/server/db.ts` | Schema and versioned migrations, row ↔ type mapping, all SQL |
| `src/server/runtimes.ts` | Capability/transport detection, batch CLI and Codex app-server adapters, sessions, steering, child events and usage |
| `src/server/director.ts` | Plan schema, `nextPlanning` (what the director plans next), director prompt per purpose, `validatePlan` |
| `src/server/review.ts` | Reviewer schema and prompt, `invokeReview` |
| `src/server/skills.ts` | skills.sh search, the skill library (`ensureSkills`: clone, find, copy), source manifests, compatibility notices and skill prompts |
| `src/server/checks.ts` | `runCheck`: a plan's verify command in a worktree, with a timeout |
| `src/server/dependencies.ts` | Per-run `node_modules` snapshots: kept after a passing check, copied into fresh checkouts whose committed manifests and lockfiles match (`dependencyKey` in `git.ts`) |
| `src/server/delivery.ts` | Requirement versions/freshness, profile policy, strategy recommendations and task resource/path overlap |
| `src/server/artifacts.ts` | Bounded evidence-file capture from disposable worktrees |
| `src/server/secrets.ts` | Secret validation, local encryption and bounded private preview credential reports |
| `src/server/github.ts` | The user's signed-in GitHub CLI (`gh`): default branch, labeled issues, find/open/update the run's pull request, GitHub remote URL parsing |
| `src/server/feedback.ts` | Follows auto-published runs' pull requests: failing checks and trusted review comments on the pushed revision revise the run, at most `MAX_FEEDBACK_ROUNDS` times |
| `src/server/intake.ts` | Issue intake: per project, polls labeled GitHub issues and starts one autonomous, auto-publishing run per issue, one at a time |
| `src/server/git.ts` | Workspace rules (`inspectWorkspace` decides, `prepareWorkspace` acts), worktrees, commits, candidate publication, input fingerprints and diffs |
| `src/server/scheduler.ts` | Plan → approve → DAG execution → checked integration candidates → detached acceptance; recovery, checkpoints, budgets and live controls |
| `scripts/benchmark.ts` | Versioned pinned-source comparisons, explicit paid/native opt-ins, fixed acceptance and retained JSON/CSV results |
| `src/web/` | React UI with hash routing (`App.tsx`), API client and WS hook (`api.ts`), pure view helpers (`model.ts`), shared components (`components/`), role presets (`roles.ts`), plain CSS |
| `test/` | `bun:test` suites, one per server module |

`src/web` may import `src/shared` but never `src/server`.

## Invariants (do not break)

**Git safety: never touch the user's checkout**
- All work happens in worktrees under `$ORCHESTRA_HOME/worktrees/<runId>/`.
- The integration branch is `orchestra/<runId>`.
- Task branches are `orchestra/<runId>-<taskKey>`. They are siblings of the integration branch, never nested under it, because git refs can't be both a file and a directory.
- The task key `integration` is reserved: it would collide with the accepted integration worktree. `validatePlan` must reject it before task paths are created.
- Orchestra never checks out, resets or merges into the user's branch.
- Publishing (`publishRun`) pushes only the run's exact accepted commit to `orchestra/<runId>` on the project's remote, never with force: commits on the remote branch the run doesn't have are reported, not overwritten. It then opens or updates that branch's one pull request with `gh`. Values that reach `gh` argv use `--flag=value`; the HTTP base branch is validated as a plain branch name.
- Issue intake bases its runs on the remote's default branch through `fetchBranch`, which fetches into `refs/orchestra/base/…` only (`--no-write-fetch-head`, `--no-tags`, `--refmap=`), so the user's branches, remote-tracking refs and FETCH_HEAD are untouched.
- Git's worktree commands (`worktree add/remove/prune`, `branch -D`) are not safe to run concurrently on one repository; candidates all share the basename `integration`. `git.ts` runs them one at a time per repository (`withWorktreeLock`). New worktree helpers must go through it.

**Orchestra commits, agents don't**
- Codex's `workspace-write` sandbox can't write the main repo's `.git` from inside a worktree.
- `commitAll` and `concludeMerge` commit with an explicit `-c user.name/-c user.email` identity.
- Worker prompts tell agents not to commit.

**Merges go through a per-run queue** (`integrate` in `scheduler.ts`). Each task builds a detached candidate under `.candidate/<taskKey>/integration`, leaving the accepted worktree unchanged, on top of the candidate ahead of it in the queue, so their checks run concurrently. Publication stays in queue order and only `publishCandidate` runs under `withMergeLock`. A result (pass or problem) counts only once its baseline is the accepted revision; otherwise the task rebuilds on the new tail. Speculative candidates never spend agent calls: conflicts and reviews wait until the baseline is accepted, and problem side effects (diagnosis, `contextVersions`) run in `IntegrationProblem.finish` after that. Conflicts go back to the task's own agent in the candidate; unresolved markers abort the merge. Resolved candidates need fresh verification and independent review. `publishCandidate` checks the expected baseline and exact checked revision before advancing the accepted branch; dependents start only after publication. Candidate checkpoints persist the baseline, candidate revision and check/review evidence. Diagnosis is bounded by `MAX_INTEGRATION_PROBES` and remaining run time.

**`execute()` marks the task `running` before its first `await`**, so a re-entrant `tick()` can't start the same task twice. Keep that line first.

**Tasks are checked before they merge.** After each pass the agent's work is committed, then the plan's `verify` command runs in the task worktree and the task's reviewer (if any) reviews the diff. Problems go back to the same agent session (`resume`); after `MAX_ITERATIONS` the task fails. A work call that ends without a usable result (crash, timeout, invalid handoff) is asked again in the same session with its files kept, `MAX_CALL_RETRIES` times per task run, before the task fails; rate limits and pauses keep their own paths. A failed task keeps its worktree and session so a retry continues where it stopped.

**Requirements and evidence are revision-specific.** Version 2 plans declare requirements and task contracts (`requirementIds`, explicit input/output paths and exclusive resources). Preserve old requirements when a later plan omits them. Automatic plans cannot amend existing requirements; explicit user plan edits may do so and increment their versions. Evidence is append-only and identifies the checked commit, requirement versions, producer and scope. Only current `acceptance` evidence satisfies a requirement; passing task/candidate checks cannot substitute for it. Final checks run in `.acceptance/integration`, a detached snapshot. Changes to committed files or HEAD during checks invalidate the result, and acceptance cannot reuse evidence for another revision. Artifacts are bounded copies retained outside disposable worktrees; missing requested artifacts fail their check.

**Coordination claims stay conservative.** Record declared input object ids when a task starts and compare them with accepted inputs before publication. A change returns exact revision/context to the worker for bounded rework and fresh checks. Observed changed files extend output claims. Resource/path claims constrain scheduling, not filesystem permissions. Respect profile parallelism plus global/runtime caps; Quality adds an available independent reviewer for build/fix tasks.

**Dependency reuse is keyed, never assumed.** `runCheckFor` seeds `node_modules` only into checkouts without one, only when git ignores it, and only from a snapshot whose committed package manifests and lockfiles are identical. Only passing checks that left every tracked file unchanged (the key reads the index, so unstaged edits need this separate check) and whose manifests did not change are stored. The check's own install still runs. Don't extend reuse to other directories without an equally exact key.

**Timings go on the timeline.** `runCheckFor` and `metered()` log each check's and agent call's duration (and a noticeable slot wait) to the task's or run's log; durations use `formatDuration` from `src/shared/format.ts`.

**Pipeline capacity and evidence sharing.** Live agent calls and check commands have separate bounded slots. Running tasks retain path/resource claims through integration, while tasks past the work phase release worker admission capacity. Single/Economy remains one task at a time. Only share an identical generic/requirement command result explicitly within the same checked snapshot and scope; retain separate artifact validation, requirement receipts and mutation detection. Never reuse integration evidence as acceptance. Batch review criteria only when the same eligible independent reviewer can inspect each, with exact per-requirement verdict coverage.

**Task skill and UI contracts.** New Director structured output requires contract `skillIds` and `ui`; compatible input parsing permits older plans to omit them. Selected skills must belong to the task's current assignee. Declared UI tasks need selected skills and linked required screenshot-command and independent-review requirements. Keep the generated schema strict and required; use the compatible schema for stored/HTTP inputs. Worker structured handoffs retain decisions/interfaces/blockers/verification/skill claims, with bounded prompt excerpts; worker claims cannot establish acceptance.

**Loop caps are constants in `scheduler.ts`:** `MAX_ITERATIONS` per task attempt, `MAX_RECOVERIES` automatic re-plans per autonomous run, `MAX_FIX_ROUNDS` automatic verification fix rounds per cycle. `MAX_PLAN_RETRIES` extra Director calls when an answer is unusable (failed call, invalid JSON, a plan `validatePlan` rejects); the retry tells the Director why, and a pause or cancel requested meanwhile still wins. Keep every automatic loop bounded. Exhaustion pauses with preserved work; never label unresolved work completed. Explicit user continuation must not reset consumed budgets or counters.

**Pull request feedback is bounded and filtered** (`feedback.ts`). Only runs with `autoPublish` whose pull request shows the exact accepted commit are followed. Act only once every check run and commit status on that head has finished (every page is read, and too many to read is an error, not a partial answer), and only on feedback made from the second the push started (`pushedAt`, taken before the push so comments during the pull request update count). Comments reach agents only from authors with write access (OWNER, MEMBER, COLLABORATOR) or GitHub Apps; from apps, only inline comments and change requests, never status summaries. Re-read the run after the GitHub calls and act only if it still follows the same pushed revision. Each round's prompt fits its share of `MAX_GUIDANCE`; when the guidance is full, stop instead of failing. Count the round before calling `revise`, stop at `MAX_FEEDBACK_ROUNDS`, stop for good once the pull request is merged or closed, and leave it alone when someone else pushed to its branch.

**Director output is untrusted**
- `validatePlan` is the gate. It checks the schema, known agents, unknown or self dependencies, duplicate or finished ids, branch-safe ids, the expected stage, and cycles.
- `PlanSchema` stays types-only and strict, because Codex structured output needs `additionalProperties: false` and every field required. `$schema` is stripped. Semantic rules belong in `validatePlan`, not in the JSON schema.

**Teams: one Director each**
- Agents are a hiring pool; any number may have the `DIRECTOR_ROLE` role, which only marks them as natural Directors in the UI.
- A team (`teams`, `team_members`) names exactly one Director (`director_id`) plus the members it staffs. An agent can be in several teams. `assertTeam` in `http.ts` keeps the Director out of its own members.
- A run picks a team (`RunBody.teamId`); `scheduler.startRun` fixes the team's Director as the run's `directorAgentId`. The UI preselects the team the project last used (`defaultTeamId`).
- The roster is the team's current members minus the run's Director (`rosterOf`), so the Director never gets a task. Team edits apply to later plans of active runs.
- A team used by a run, or an agent that directs a team, can't be deleted.

**Every plan goes through one path:** `plan()` → `invokeDirector` → `validatePlan`, then `approve()`, which validates again. `nextPlanning(tasks)` derives why the director plans next from the current cycle's tasks; the scheduler adds dependencies and taken keys from all cycles:
- no tasks: the first plan, `definition` or `build`
- failed or blocked tasks: a recovery plan in the same stage; approving it marks those tasks (and pending ones) `superseded`. Their worktree files are committed to their task branches, which stay until the run completes or is deleted, and the replacing tasks' first prompt lists them (`keptWork`) as unchecked work to reuse. Their authors join the replacing task's `previousAgentIds`, and work by the replacing task's reviewer is not offered, so reviews stay independent
- the latest batch is `definition`: the `build` plan
- the latest batch is `build` or `fix`: verification, a `fix` plan. Orchestra runs `verify` on the merged build first. A fix plan with no tasks accepts the build (its summary becomes `run.report`); it is the only plan allowed to be empty. An empty fix plan cannot accept a failed merged-build check.
New plans may depend on done task keys only and may not reuse any existing key (`UNIQUE(run_id, key)`). An autonomous run approves its own plans; an empty fix plan is approved in either mode. Continuous runs then use the improvement purpose: a nonempty build plan, or an empty fix plan when no worthwhile improvement remains. The Director stays within the original brief and its non-goals.

**Run checkpoints and budgets**
- Every agent call, including conflict resolution and review, goes through `metered()`. Reserve its call count before awaiting so parallel tasks cannot exceed the run cap.
- Persist task phases and evidence before advancing. Pause/resume preserves files, sessions, completed phases, active time and call counts. Repeat interrupted phases safely; never merge unchecked work.
- Only mark a run paused after its in-flight operations settle. Deadline cancellation stops the whole subprocess group. A restart requires explicit resume.
- Keep handoff evidence authoritative: files and automatic check/review results come from Orchestra; worker suggestions never schedule work directly.
- Normal runs disable native delegation because descendant calls cannot yet be reserved against persistent budgets. Reject the native strategy until accounting is enforceable; observed child events alone do not establish complete usage.

**Security boundary: agents run without permission prompts** (Claude `bypassPermissions`, Codex `workspace-write` with network)
- Every API route goes through `route()` → `checkRequest`: loopback `Host`, same-origin `Origin`, JSON content type for mutations. The `/ws` upgrade goes through the same check in `fetch`.
- Never add a route that bypasses this check, and never bind to anything other than `127.0.0.1`.
- Validate every request body with zod.
- Any user value that reaches CLI argv must be validated so it can't be read as a flag (see `model` in `AgentBody`).

**Workspace rules live in one place.** `inspectWorkspace` is read-only and is what both the picker's live check (`GET /api/workspace`) and `prepareWorkspace` use, so the UI and run creation can't disagree. `GET /api/folders` lists directory names only, never file contents.

**Skills come from Orchestra's own library**
- An agent has free-text `expertise` (stored in the old `skills` column) and marketplace `skills` (`skills_json`: id, name, description).
- Skill ids are skills.sh `owner/repo/skill`, validated by `SKILL_ID` before they become a GitHub URL or a library path.
- Saving an agent runs `ensureSkills`: a shallow clone per repository, the skill folder found by frontmatter name, copied without symlinks into `$ORCHESTRA_HOME/skills/<id>/`. Installed skills are never updated silently.
- `.orchestra-skill.json` records source revision, bundled files and compatibility notices. Older entries remain usable with unknown provenance. Copying a skill never activates repository hooks, plugin settings or native agent definitions; Superpowers/ECC notices must retain that distinction.
- Skills never go into worktrees or the CLIs' own skill folders. `skillsPrompt` lists each skill's description and SKILL.md path in the director, worker and reviewer prompts; both CLIs can read those paths in every mode.
- Skill content is third-party text that unsandboxed agents follow, like a plan's verify command. The UI says so where skills are added.

**Batch prompts go to the CLIs on stdin, and stdin is then closed.** Codex exec blocks otherwise. Codex app-server instead keeps stdio open for JSON-RPC: initialize, acknowledge `initialized`, start/resume the thread, then start the turn. `preferredTransport` uses a cached free help probe; select batch only before work starts, never replay a failed paid app-server invocation. Live steering acknowledgements establish delivery, not compliance; saved guidance still reaches subsequent calls.

**Migrations are additive and versioned.** `MIGRATIONS` in `db.ts` runs on top of the v0 `SCHEMA`, tracked in `PRAGMA user_version`, one transaction each. Only add columns with defaults (so an older build still runs on a migrated database) and normalize old JSON in the row mappers (see `normalizePlan`). Never edit a shipped migration; append a new one.

Migration v9 appends project delivery preferences, immutable evidence, invocation events and proposed/accepted/retired lesson records. Run/task delivery checkpoints remain compatible JSON additions with mapper defaults. Preserve migrated history and consumed budgets when changing their shapes.

Migration v14 adds `projects.issue_intake_json` and `project_issues`, the record of every issue intake has taken. A taken issue is never started again unless the user releases it; deleting its run clears `run_id` but keeps the row. Intake starts at most one run per project while an issue run is planning, running, pausing or awaiting approval. The label is the approval: on GitHub only people with triage access can label issues, and the issue text becomes a brief that unsandboxed agents follow.

Migration v12 adds the append-only audit ledger and marks legacy tasks conservatively. Record invocation actor/configuration, purpose, attempt, input revision, prompt/guidance digests, registered/selected skills and actual reported usage. Preserve every task author on retry and capacity transfer; every previous author is excluded from independent reviews. Record task phases, assignments and all review verdicts before advancing. Never credit legacy mixed task usage to the final owner or reset lifetime first-pass history. Missing runtime metrics stay unknown, including gaps in cumulative sessions. First-ready/first-accepted milestones are compatible run-control additions, measured in active time and never backfilled from guesses.

**Sessions and usage.** Claude sessions get an id Orchestra chooses (`--session-id`, later `--resume`); Codex announces its thread id. Session ids must match `SESSION_ID` (a UUID) before they reach argv. Claude reports cost as a running total per session and Codex reports tokens that way, so `settleUsage` turns reports into per-invocation usage. Every agent call goes through `metered()` in the scheduler, which adds usage to the run and task.

**Verify commands run unsandboxed** through `sh` with the user's privileges, like the agents themselves. They may come from the director's output, so the same trust note applies; `validatePlan` only bounds their length and keeps them to one line. The user's optional `checkCommand` (stored in `RunControl`) is only a suggestion in the director prompt; it reaches `sh` only as a plan's `verify`, through `validatePlan`.

**Guidance accumulates per run** through `appendGuidance` in `scheduler.ts` (20k cap), whether it comes from `revise`, `resume` or a note while running (`addGuidance`). `metered()` appends it to every agent prompt.

**Project memory outlives runs.** `projects.memory` is keyed by the run's `workdir` (the key the UI groups projects by), capped at `MAX_MEMORY`, and `metered()` puts it before the run's guidance in every agent prompt. Only the user writes it. Accepted-build plans can propose lessons with their source run/commit and saved evidence references. Remembering adds text to memory; retiring stops proposing a lesson and does not remove saved wording. Keep provenance when updating lesson status.

**Secrets stay separate from run state and prompts.** Saved secrets are project-scoped, encrypted in `project_secrets` with a separate owner-only database key. Only explicit reveal responses contain values; list responses and WebSocket events contain no values. Environment-enabled values go to preview startup only, never agent/check processes. Preview login reports use the private `ORCHESTRA_SECRETS_FILE` outside the worktree and are scoped to their run. Read only bounded regular files, never arbitrary paths printed by an app. A failed replacement must not overwrite the active preview's credentials. Run deletion removes reported credentials and retains project secrets. Never silently replace a missing encryption key while encrypted records exist.

**Deleting a run** (`scheduler.deleteRun`) is refused while it plans, runs or pauses. It removes the run's rows, its worktree dir and its task branches; `orchestra/<runId>` only on explicit request. Branches git refuses to delete are reported back, never forced.

**In-flight agent processes exist only in memory.** On startup `db.failInterrupted()` marks interrupted tasks and active runs as failed, retaining checkpoints and settling active time so they can be resumed explicitly. That's why `dev` does not use `bun --hot`: a reload would orphan the agent processes.

## Conventions

**TypeScript and imports**
- TypeScript is `strict` with `noUncheckedIndexedAccess` and `verbatimModuleSyntax`.
- Use `import type` for types and keep the explicit `.ts`/`.tsx` extensions on imports.
- The only runtime dependencies are `react`, `react-dom` and `zod`. Prefer Bun and Node built-ins; adding a dependency needs a clear reason.

**Pinned Bun types**
- `@types/bun` is pinned to the runtime version (1.2.15). Don't upgrade it on its own.
- The HTML route needs one cast in `http.ts`, because those types leave HTML bundles out of `RouteValue`.

**Where logic lives**
- Keep logic in the module that owns it: SQL in `db.ts`, git in `git.ts`, CLI specifics in `runtimes.ts`, prompts in `director.ts`/`scheduler.ts`.
- Errors that map to HTTP statuses (in `api()` in `http.ts`) are `HttpError`, `NotFoundError` (404), `ConflictError` (409) and `WorkspaceError` (400). Throw these instead of building responses in the business logic. `PlanError` stays inside the scheduler: planning failures become a failed run, and `approve` rethrows them as `ConflictError`.

**UI**
- Plain CSS in `styles.css` using the existing custom properties.
- Status is always shown as text, never by color alone.
- No browser dialogs (`alert`/`confirm`); use inline two-step confirms.

**Comments and naming**
- Keep comments sparse and explain *why*.
- Match the surrounding naming. User-facing copy says "Director", "team", "run" and "task".

## Testing

- Tests never spawn real agents. `createScheduler` takes a `runAgent` function; the tests pass a fake that writes files into the worktree. Git tests use real git in temp dirs (`mkdtempSync` + `realpathSync`; on macOS `/tmp` is a symlink).
- Use `openDb(":memory:")` and isolated `worktreeRoot`/`ORCHESTRA_HOME` paths. Never touch `~/.orchestra` from tests.
- The fixtures in `test/runtimes.test.ts` were recorded from claude 2.1.280/2.1.288 and codex 0.157.1/0.160.0.
  - If a CLI's output format changes, re-probe with a trivial prompt plus schema, then update `parseLine`, `buildArgs` and the fixtures together.
  - Example probes: `claude -p --output-format stream-json --verbose --json-schema …` and `codex exec --json --output-schema … - </dev/null`.
  - Resume probes: `claude -p --resume <id> …` and `codex exec resume <id> --json -c 'sandbox_mode="read-only"' -`. `codex exec resume` has no `-s` or `-C`.
- `test/db.test.ts` migrates a hand-built v0 database; add a case there for every migration.
- `bun run test:autonomy [codex|claude-code] [model]` is an opt-in scratch-project handoff demonstration with a five-minute/12-call budget and retained inspection artifacts.
- `bun run test:benchmark manifest.json` defaults to a non-mutating dry run. Execution requires `--allow-paid`; the separately labeled native baseline additionally requires `--allow-unmetered-native` and reports descendant accounting unknown. Tests use injected agents and temp Git repositories. Keep benchmark results tied to full pinned source commits, fixed external checks and exact delivered commits; never turn absent usage into zero or unchecked budget exhaustion into acceptance.
- A manual end-to-end run with real agents costs money.
  - Use a throwaway `ORCHESTRA_HOME=/tmp/...`, a scratch project dir and a cheap model.
  - Afterwards, verify with `git log --graph orchestra/<runId>` that the user's `main` is unchanged.

## Common changes

**Add an agent runtime**
- Extend `RUNTIMES` in `shared/types.ts`.
- In `runtimes.ts`, add it to `BINARIES` and add `buildArgs` and `parseLine` branches for both director (read-only) and worker modes.
- Add the label to `RUNTIME_LABEL` in `web/pages/Agents.tsx`.
- Add argv and parse tests.

**Change the plan shape**
- Update `PlanSchema` in `director.ts`, `Plan` in `shared/types.ts` and `PlanBody` in `http.ts` together, and default the new field for stored plans in `normalizePlan`.
- Keep the schema strict. Extend `validatePlan` and the strict-schema test in `test/director.test.ts`.

**Change roles**
- Presets live in `web/roles.ts`, with skills.sh skill ids that are installed when a preset is hired. Pick skills an agent can use on its own; skip ones with `disable-model-invocation` or ones that interview the user.
- The definition-stage document paths (`docs/product/spec.md`, `docs/design/ux.md`, `docs/engineering/design.md`, `docs/engineering/decisions.md`) are named in the director prompt in `director.ts`. Keep the prompt and the presets consistent.

**Add a route**
- Register it in `startServer` through `route(...)` and give it a zod body schema.
- Map new failure cases to the existing error classes.
