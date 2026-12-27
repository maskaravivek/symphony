# Operating Symphony

Start with the [README](../README.md) to set up a repository. See the [Telegram bridge guide](telegram.md) to configure issue intake, private replies, and notifications.

## Dashboard

`yarn cli dashboard --config symphony.config.yml` serves the dashboard on `127.0.0.1` as a standalone process. It shows live status and lets you answer an agent's question, approve a plan, retry a stopped task, close an issue whose work was done elsewhere, queue or close an untriaged high-priority issue, or dismiss an attention item (dismissing removes the reminder only and changes nothing on GitHub); those actions post on GitHub and requeue the task the same way a Telegram reply does. A note sent while an agent is mid-run is saved straight away and the task is queued again when that run ends; such notes wait in `.symphony/dashboard-pending.json` next to the config. The dashboard opens in light mode; the header's Dark mode / Light mode button switches it and the choice is remembered per browser. `yarn dev` starts both the dashboard and the orchestrator. For macOS background operation, adapt [`ops/com.mangoappstudio.symphony-dashboard.plist.example`](../ops/com.mangoappstudio.symphony-dashboard.plist.example) the same way as the orchestrator service and load it with `launchctl bootstrap gui/$(id -u) /absolute/path/to/the.plist`; it keeps the dashboard on port 3766 across reboots. To reach the dashboard from other devices, [`ops/com.mangoappstudio.symphony-tunnel.plist.example`](../ops/com.mangoappstudio.symphony-tunnel.plist.example) runs a Cloudflare quick tunnel (`brew install cloudflared`) in front of it; `ops/symphony-tunnel-url.sh` prints the current `trycloudflare.com` URL, which changes on every restart. The quick tunnel has no authentication, so anyone holding the URL can read agent prompts and logs. Dashboard actions are refused through a tunnel unless you start the dashboard with `--allowed-origin https://your-hostname`, because the browser's origin no longer matches the local Host; only do that behind Cloudflare Access, never on a quick tunnel.

For a permanent, private address, use a named tunnel behind Cloudflare Access (free on the Zero Trust Free plan):

1. `cloudflared tunnel login`, then `cloudflared tunnel create symphony-dashboard` and `cloudflared tunnel route dns symphony-dashboard dash.example.com`.
2. In Cloudflare One, add a self-hosted Access application for that hostname with an Allow policy for your email, and copy its AUD tag.
3. Write `~/.cloudflared/symphony-dashboard.yml` with an ingress rule for the hostname to `http://127.0.0.1:3766`, `originRequest.httpHostHeader: localhost` (the dashboard only answers local Host headers), and `originRequest.access` (`required: true`, your `teamName`, the `audTag`) so cloudflared itself rejects requests without an Access token.
4. Point the tunnel service at `cloudflared tunnel --config ~/.cloudflared/symphony-dashboard.yml run symphony-dashboard`.

The dashboard reads local state:

- each slot's `.symphony/run.json` and `.symphony/runs/*/` session artifacts, preparation leases in `.symphony/preparations/`, and loop state under `_loops/`;
- `.symphony/epics.json`, `.symphony/episodes.sqlite` (opened read-only, bounded queries), `.symphony/storage-status.json`, and `.symphony/storage-maintenance.json` in each workspace root;
- heartbeats: `<workspace.root>/.symphony/heartbeat.json`, written by each repository tick (poll counts, capacity, deferrals, protected workspaces, backoffs), and `.symphony/heartbeat.json` beside `symphony.config.yml` (or `WORKFLOW.md` in single-workflow mode), written by the orchestrator process. The orchestrator is shown as down when that file is missing or older than twice the polling interval. Without a repository heartbeat (older orchestrators), poll time and protected workspaces fall back to today's structured log.

GitHub is used only to enrich titles, labels, and open PRs; results are cached per repository for five minutes and refreshed in the background, so a slow or rate-limited GitHub never blocks the page (it appears as a GitHub backoff flag instead). The page updates through `/api/stream`, which watches those directories with `fs.watch`. Artifact and agent-log views read only recognized Symphony files inside configured workspace roots. The legacy `/api/board` JSON remains available.

## Reading workflows from the default branch

By default Symphony reads each `WORKFLOW.md` from the file on disk, so the branch a checkout happens to be on, or an uncommitted edit, changes what runs. Set `workflow_ref` in the central config to read the committed file on a ref instead:

```yaml
workflow_ref: origin/main   # all repositories
repos:
  - id: example
    workflow: ../example/WORKFLOW.md
    workflow_ref: origin/release   # or `false` to read this one from disk
```

The orchestrator fetches that ref before loading a workflow (at most once a minute per repository; it updates the remote-tracking ref only and never touches the working tree or the checked-out branch). The dashboard, the Telegram bridge and the CLI read whatever was last fetched. A workflow change therefore takes effect once it is merged, within one poll, and local edits to `WORKFLOW.md` have no effect until then. If the ref or the file on it does not exist, Symphony logs `workflow_ref_unavailable` once and reads the file on disk. Relative paths in the workflow still resolve against the checkout's folder.

## Primary checkout sync

In multi-repository mode, optional primary-checkout sync keeps local workflows and other files current with remote `main`.

```yaml
repository_sync:
  enabled: true
  interval_ms: 43200000 # 12 hours
```

When enabled, Symphony runs a sync pass before polling repository agents, initially at startup and then every 12 hours. The last attempt is saved in `.symphony/repository-sync.json` beside the central config, so restarts do not reset the interval. Each enabled workflow's containing Git checkout is deduplicated and fetched from `origin/main`, then updated only by a fast-forward. Dirty or divergent checkouts, other branches, Git operations in progress, linked task worktrees, and repositories with active agents are skipped until the next scheduled pass. Local and ignored files are preserved; sync never resets, cleans, stashes, or switches branches. Outcomes are logged, and a failed repository does not block the others or normal task polling. This does not update or restart Symphony itself. New task workspaces continue fetching their base branch before each run independently of this schedule. The feature is disabled by default.

## TaskDrop intake and grooming

TaskDrop GitHub captures automatically receive `requires-grooming`; a selected `ready-for-agent` label is replaced by the intake gate. Symphony polls intake alongside its normal five-minute queue, using the default provider's read-only handoff command and shared/specialized issue planner guidance. Grooming consumes normal concurrency and usage/disk limits, inspects the repo and issue conversation, and requires a short scope and observable acceptance criteria. Clear tasks can omit a separate verification plan and evidence. For broad or risky work, add only the checks and findings that materially help implementation. Ready results require exactly one configured priority; human-attention results can omit priority and preserve existing classification. Multiple or conflicting priorities remain invalid. It preserves the raw capture and attachments and posts the enriched brief as an idempotent issue comment, so implementation receives it through normal run context. Grooming does not implement, create PRs/epics, or run the PR finalization hook.

Clear bounded work is labeled for the normal workflow, with the intake gate removed last. Existing unrelated, risk and explicit agent labels remain intact. Required user decisions use the normal pause protocol; the paired Telegram bridge sends the question, records your answer, and requeues grooming. Duplicate/large/unsupported work can be marked for human attention. The intake label blocks implementation and auto-merge even if readiness is accidentally also present; removing it manually opts out of grooming. Invalid output, stale input or operational failures do not make an issue ready, and retry limits still apply. Restarts recover durable finalization before dispatch. GitHub issues created outside TaskDrop can opt into the same pipeline by adding the intake label. Linear destinations are unchanged.

## Issue planning

Use [`$symphony-plan-issues`](../.agents/skills/symphony-plan-issues/SKILL.md) to turn plans and findings into repo-aware GitHub issues or native epics. The shared skill reads the target workflow for priorities, agent routing, validation and readiness. Portable copies are installed in the seven smaller repositories; mdedit retains its specialized issue planner. The canonical shared definition lives here, and onboarding installs it for new repos without a specialized planner. Creating issues does not queue them unless execution is authorized.

## Label routing

Routes use the first matching rule. In the example workflow, explicit `agent:codex` comes first (and wins if both overrides are present). `agent:claude` selects Claude, or `claude-fable` for high/critical complexity, before any task-based rule. High/critical UX work selects `claude-fable`; tiny/docs/chore tasks use regular Codex; other UX work, including low/medium complexity, uses Claude. Everything else uses Codex. No Spark provider is configured.

All execution modes still require `ready-for-agent` and respect blocking/human-attention labels. `planning` or `task:spec` requests a planning-only run. Epic coordination uses native GitHub sub-issues; provider/complexity labels do not inherit from the parent. With `auto_label_children: false`, label each child `ready-for-agent` explicitly. Legacy aliases such as `agent-ready` do not queue work. The seven configured side projects route `ui`, `ux`, `design`, and `user-experience` to Claude and default to Codex. The `agent:codex` and `agent:claude` labels take precedence, with Codex winning if both are present. Intake grooming uses the repository default.

## Review and auto-merge

By default, autonomous merging requires one fresh passing review for both standard and elevated changes. With PR shepherding enabled, a fresh Codex review bot approval can supply that review even when Symphony's own post-run review is disabled. Elevated changes still require any additional verification evidence configured in the workflow. Blocking findings, human pauses, prohibited changes, and unsuccessful checks continue to prevent automatic merging.

For projects that ship without code review, set `review.enabled: false` and `review.shepherd_pull_requests: false`, then configure local validation.

```yaml
merge:
  enabled: true
  required_reviews: 0
  require_checks: false
  validation_command: |
    yarn install --frozen-lockfile
    yarn test
    yarn build
```

Use the project's actual check commands. Symphony runs them after successful PR finalization, requires a clean workspace with matching local and remote head/base commits, and records validation evidence without inventing a review approval. A failed or interrupted rerun invalidates the previous success. Eligible PRs merge on a subsequent polling cycle; pending or failing GitHub checks still block merging even when checks are optional. Paused, blocked, closed, and actively running linked issues are excluded. Recovery revalidates interrupted runs. An agent's successful exit alone is insufficient, and repositories using the default review policy are unaffected.

When the local validation command fails, Symphony gives the check one retry on the same PR. If it still fails, the PR records the failure and stays available for human review. After fixing the cause, run `symphony validate-pr <PR-number> --workflow <path-to-WORKFLOW.md>` to rerun the check in an isolated checkout. A passing retry restores eligibility for automatic merging, including for issues previously marked `symphony-failed`.

## Daily storage maintenance

Symphony runs storage maintenance on the first eligible tick and every 24 hours afterward, in both single- and multi-repository mode. Each workspace root saves its completed pass in `.symphony/storage-maintenance.json`, so restarting does not reset the schedule. Maintenance holds the workflow lock and defers while the repository has active workers. It does not need GitHub to be available. No separate scheduled job is needed; Symphony must be running.

Defaults can be overridden in each repository's `WORKFLOW.md`:

```yaml
workspace:
  storage_maintenance:
    enabled: true
    interval_ms: 86400000
    min_free_gib: 20
    idle_days: 7
    retention_days: 30
    max_artifact_gib: 2
    max_pool_slots: 8
    # Optional, exclusively owned Symphony cache; never point at a primary checkout.
    cache_root: ~/.symphony/cache/my-repo
    max_cache_gib: 10
```

- Archives expire after 30 days and have a 2 GiB budget per repository. Archiving moves artifacts within the same filesystem instead of temporarily duplicating them.
- Session evidence is limited to 50 sessions and 2 GiB per workspace, across issues sharing a pool. The current/latest session is protected even if it exceeds the budget. Daily pruning covers completed, failed and cancelled runs; dispatch also prunes before starting another session. Active, paused, retrying and finalizing evidence is preserved.
- After seven idle days, completed, failed and cancelled workspaces may be reclaimed even if their issue is still open, when `clean_on_terminal` is enabled. Maintenance requires a clean checkout, no stashes or Git operation in progress, and all local branch/tag/HEAD commits reachable from remote-tracking refs. Unknown ignored files prevent removal; only `.symphony`, root dependency folders and known root build outputs are disposable. Run evidence is archived first. Linked worktrees, symlinks, invalid/missing run state and recoverable local work are preserved.
- Pool growth is capped at eight slots or configured agent concurrency, whichever is larger. Existing reserved slots above the cap can still resume. Exhaustion leaves tasks queued without spending retry attempts.
- Hook logs expire after 30 days, with 100 MiB per workspace's hook-log directory. Persistent application logs are pruned during runtime writes as dates change and rotate at 25 MiB, retaining three rotated files per day.
- An explicitly configured cache keeps at most three dependency snapshots, up to 10 GiB total, expiring after 14 days without use. Yarn v6 package entries have a separate 10 GiB / 30-day limit. Cache locks prevent cache pruning. Git mirrors are preserved because clones can reference their objects through alternates. Hooks that reuse dependency snapshots should touch their snapshot directory to record use; mdedit does this.

Before new issue/review/conflict/loop work, Symphony checks for at least 20 GiB free. Low space or an unavailable filesystem pauses dispatch while reconciliation and active jobs continue. Dispatch resumes automatically when space returns. The Telegram bridge alerts once when storage needs intervention; recovery appears in the daily brief. It reads `.symphony/storage-status.json` without changing task lifecycle labels. This guard remains enabled when periodic maintenance is disabled.

Maintenance intentionally leaves removed repositories, unknown directories, episode history, Git mirrors, shared system caches, and launchd stdout/stderr logs untouched. It does not promise a hard total disk cap: protected work and an active build can exceed retention budgets or consume the free-space reserve. Outcomes and failures are logged; the completion record includes removed workspace counts and artifact/cache bytes, excluding bytes removed with a checkout.

## Persistent linked workspaces

Managed repositories can use a Symphony-owned bare repository and a persistent pool of linked worktrees:

```yaml
workspace:
  root: ~/.symphony/workspaces/your-repo
  checkout:
    kind: linked_worktree
    source: .
    base_branch: main
  clean_on_terminal: true
  strategy:
    implementation: pooled_isolated
  storage_maintenance:
    enabled: true
    interval_ms: 86400000
    warm_pool_slots: 1
    max_pool_slots: 4
```

`source` resolves relative to WORKFLOW.md and must be an existing checkout outside the workspace root. Its origin supplies the remote. Symphony seeds its own bare repository locally (sharing immutable Git object files where Git supports it), fetches the remote base, and creates detached linked worktrees before repository hooks run. The primary checkout's files, branch and index are not changed. Per-task branches stay isolated in the worktrees; hooks must start from a detached base instead of trying to check out main in multiple slots. Use `git rev-parse --git-path` for Git metadata paths, because `.git` is a file in a linked worktree.

Terminal cleanup archives run artifacts and releases managed pool slots while preserving dependencies, install fingerprints, tracked configuration within `.symphony`, and generated caches. Ignored Symphony artifact files remain disposable even when tracked configuration prevents Git from listing their parent directory as wholly ignored. Slots with paused/retry/running work, uncommitted changes, unpushed commits, stashes or unknown ignored files remain protected. New slots use linked worktrees. Clean standalone clones with remotely accounted-for commits migrate on preparation, moving dependencies and artifacts without copying them. Dirty/unpublished legacy clones remain intact for recovery. Daily maintenance keeps the configured number of idle warm slots, unregisters excess slots after the idle period, and prunes stale/over-budget ignored build output. Installed dependencies in retained slots are preserved; the cache limit is not a hard cap on all dependency trees or protected work. Unknown worktrees and the shared Git repository are not automatically deleted.

For native linked-worktree workflows, PR feedback first reuses its previous PR workspace or the original task's idle worktree, then falls back to an available warm pool slot. Active or reserved work is deferred; local edits and unpublished commits remain protected. PR preparation fetches the PR head directly, skipping implementation hooks that reset to main and install dependencies. Feedback checkouts may be detached; code changes must use `git push origin HEAD:<PR-head-branch>`. Code-changing feedback still runs the normal post-run validation and merge gates; the agent must use the shared dependency helper against the current PR manifests before builds/tests.

Pending feedback that contains only configured non-blocking priorities uses the provider's read-only handoff command when available. That pass creates or updates linked GitHub follow-up issues without dependency installation or build/test hooks. Completion requires an initially clean checkout, unchanged local and remote PR head/base, and no newer recorded feedback. It records external review evidence only, preserving the existing validation requirements. Interrupted finalization rechecks the same conditions before acknowledging feedback. Legacy hook-based workflows and providers without a handoff command retain the normal review path.

Workflow prompt templates receive `symphony.followup_only` and `symphony.agent_mode`. Use the follow-up flag to omit implementation, commit, and verification-manifest instructions from read-only feedback runs. These agents must not write `.symphony/verification.json`, even with empty evidence; the orchestrator records external review evidence and leaves the existing validation requirements in place.

Hooks, validation commands and agents receive `SYMPHONY_DEPENDENCY_HELPER`. Run `node "$SYMPHONY_DEPENDENCY_HELPER" -- npm ci` or `node "$SYMPHONY_DEPENDENCY_HELPER" -- yarn install --frozen-lockfile --non-interactive --prefer-offline`. The helper fingerprints manifests, lockfiles, package-manager configuration, repository install scripts, install arguments, Node/package-manager versions, platform and architecture. It reuses an installation only when the fingerprint and package-manager integrity marker match. Failed installs invalidate the stamp. `SYMPHONY_FORCE_INSTALL=1` forces a reinstall. Each concurrent slot owns its mutable dependencies; no node_modules symlink is shared between agents. Preserve dependencies/caches in checkout hooks, and never clean unknown user files to obtain a free slot.

Regular issue setup and scheduled-loop setup reserve their global/repository/provider capacity immediately, then prepare in the background. A slow checkout or install does not block polling other repositories. Status shows `preparing` until the agent starts. Coordinator-owned preparation leases live outside the checkout, protecting pooled slots and cleanup without breaking clone hooks. When a task branch is still attached to another owned, clean idle slot, preparation detaches that slot at its existing commit before checkout. Active, paused, retrying and protected work remains untouched. Cancelling setup terminates its hook process group; interrupted setup retries the preparation phase without spending an agent attempt.

For installed Yarn Classic 1.22.x (including 1.22.19 and 1.22.22), the dependency helper creates a verified Symphony-local runner that replaces the quadratic front-removal file-copy queue with an indexed queue. Global Yarn and Corepack packages are left unchanged, and normal lifecycle scripts, lockfile checks and dependency validation still run. Other Yarn versions use their normal runner. A complete first install is still required for each cold slot; subsequent matching installs reuse the validated dependencies.

Codex handoff/grooming commands use an explicit `symphony-readonly-network` permission profile (Codex CLI 0.165.0 or newer): project files are read-only, public network access is enabled for GitHub and attachments, and only system temporary directories are writable for downloaded context. Legacy `-s read-only` also disables networking and prevents these investigations; do not combine that flag with the profile. This profile is passed per command. When the global Codex configuration still uses `sandbox_mode`, migrate that key to the equivalent `default_permissions` built-in first; legacy sandbox settings override permission profiles. For example, `sandbox_mode = "danger-full-access"` becomes `default_permissions = ":danger-full-access"`, preserving the global access level.

Hooks and workers receive `SYMPHONY_NODE_EXECUTABLE`, defaulting to the Node executable running Symphony. Run the service with the intended supported LTS version. The dependency helper re-executes under that exact executable before version checks or fingerprinting, then prepends a Node-only shim directory so install/lifecycle scripts inherit it without replacing the repo's package-manager executable. A login shell selecting another Node therefore cannot silently change install behavior. Worker prompts also instruct build/test shells to select that executable explicitly. Installed Yarn 1.22.x versions retain their pinned version and use the optimized queue only after source-shape verification; other release lines use their normal runner.

Setup failures (checkout, dependency installation and preparation hooks) use durable retries with a separate consecutive-failure backoff counter; they do not consume coding-agent attempts. After three setup retries fail in a row (four failures in all), Symphony stops: it labels the issue `symphony-failed`, removes `ready-for-agent` and posts the reason on the issue. Remove `symphony-failed` and add `ready-for-agent` to try again with a fresh setup budget. Resource deferrals and shutdowns also preserve the attempt and do not count toward that limit. A corrected environment within those retries is picked up automatically; setup failures never queue implementation before setup succeeds. Normal agent failures still honor `agent.max_attempts`. Setup status is posted on the issue, and Telegram stays quiet for automatic setup retries and recovery. Credential failures or exhausted agent retries that need intervention produce a short alert; routine outcomes go into the daily brief.

Warm-slot reuse recognizes ignored OpenNext, Playwright/test output and Yarn error logs as generated artifacts. Daily cache retention/budget pruning covers these outputs while preserving dependencies. Modified tracked `.symphony/verification.json` is releasable only for a terminal run when its bytes match the session's archived verification snapshot and its head SHA matches the checkout. The evidence is archived and the tracked original restored. Staged changes, other source edits, unarchived evidence, stashes, unpublished commits and unknown ignored files remain protected.

Cleanup uses Git status as its first gate, with a narrow exception for unstaged TypeScript incremental caches (`*.tsbuildinfo`), ESLint/Stylelint caches and `.DS_Store` in owned linked worktrees. Tracked cache files are restored from the index when releasing the slot; staged changes still block release. Ignored cache files stay warm and are eligible for daily age/budget pruning. Common Vite, Parcel, Nuxt/Svelte, Python, test/coverage reports and package-manager debug logs are recognized as generated output too. Unknown ignored files, credentials (`.env*`, `.npmrc`), local database state, stashes and unpublished commits remain protected: a clean `git status` alone does not establish that deleting a worktree would preserve them.

## Scheduled loop recovery and questions

Repository `loops` run on elapsed intervals, share normal concurrency/provider/storage limits, and keep an invocation state under `_loops/<id>/.symphony/run.json`. Each attempt gets retained prompts, logs and last-message artifacts; retention uses the normal 50-session/30-day/artifact-budget policy. A restart preserves cadence, pending retries, questions and authorized replies. An orphaned invocation is retried only after its recorded worker/coordinator is no longer alive.

Loop agent failures retry with exponential backoff (10 seconds initially, capped by `agent.max_retry_backoff_ms`), subject to the normal polling interval. They stop after `agent.max_attempts`, or three attempts when that setting is unset. Setup failures have a separate budget of the same size and do not consume implementation attempts. Interrupted preparation and provider quota backoff preserve attempts. An incomplete setup is retried before launching an agent; resuming an already prepared invocation preserves its workspace and skips reset/install hooks. Exhausted failures stop for human attention rather than silently waiting for another daily/weekly invocation.

Loop agents may end with the normal `SYMPHONY_PAUSE` block. The paired Telegram bridge immediately sends the question and accepts a reply to resume that specific invocation. Because loops have no backing GitHub issue, their replies are stored idempotently in the loop's private local run state, not posted as issue comments. Old question replies cannot resume newer sessions, and the bridge rechecks that the loop is still enabled. Resuming a failed invocation explicitly resets its retry budget. `/questions` and `/status` include scheduled loops.

The dashboard overview lists every enabled loop in a Scheduled panel beside the repositories, soonest next run first, with its interval and last outcome; a loop that is paused on a question or stopped after a failure shows no next run because the orchestrator will not retrigger it until you act. The daily Telegram brief reports scheduled completions, failures, waiting questions and retries separately from implementation work, with loop names and linked follow-ups. These summaries read durable episode events, so they survive workspace cleanup and bridge restarts. Routine loop outcomes do not create individual Telegram messages; questions and exhausted failures that need your action do.

## Side-project native validation

All seven managed side projects prioritize merging after available checks. Missing native SDKs, JDK/Xcode, devices, development builds, native dependencies or native-only configuration authorize documented skips. Workers perform a bounded preflight with `scripts/symphony-native-check.mjs`, avoid repairing the host during feature work, and include skipped checks in PR/issue verification. Native command wrappers preserve genuine compilation/test failures; web/static/unit checks remain required when available. mdedit retains its existing verification requirements. Merging does not assert a native release or deployment.

Completed implementation is pushed and opened as a non-draft PR after available checks. A genuine unresolved human decision uses a draft PR before pausing, so completed work stays visible. Dependency installation remains fingerprinted per warm slot: a cold slot needs its first install; the validation-only native wrapper does not invalidate install fingerprints, and the helper reports the cache-miss reason and elapsed time to distinguish that cost from repeated installs.
