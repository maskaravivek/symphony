# Dashboard mock fixtures

Open the UI with `?mock=1` and every API call is answered from this folder
instead of the server. No EventSource is opened; the live indicator shows
"Mock data".

```sh
cd src/dashboard && python3 -m http.server 8765 --bind 127.0.0.1
open 'http://127.0.0.1:8765/ui/index.html?mock=1#/'
# a question: …?mock=1#/task/pantry/311   phone layout: any width ≤ 720px
```

Serve `src/dashboard` (not `src/dashboard/ui`), because the page references
`/ui/styles.css`, `/ui/app.js` and `/ui/mock/*.json`. Against the real dashboard
server, `http://127.0.0.1:<port>/?mock=1` works too.

## URL to fixture mapping

`lib/mock.js` (`mockCandidates`) tries each candidate in order and uses the
first one that exists. Any 404s you see in the console are those misses.

| API request | Fixture candidates |
| --- | --- |
| `/api/overview` (with or without `?github=1`) | `overview.json` |
| `/api/repos/:id` | `repo-<id>.json`, then `repo.json` |
| `/api/tasks/:repo/:issue` | `task-<repo>-<issue>.json`, then `task.json` |
| `/api/tasks/:repo/loop/:loopId` | `task-<repo>-loop-<loopId>.json`, then `task-loop.json` |
| `/api/history?days=N` | `history-<N>.json`, then `history.json` |
| `/api/events` (no `before`) | `events.json` |
| `/api/events?before=…` | `events-older.json` |
| `/api/agent-log?path=…` (no `after`, or `after=0`) | `agent-log.json` |
| `/api/agent-log?path=…&after=N` (N > 0) | `agent-log-more.json` |
| `/api/artifact?path=/…/<basename>…` | `artifact-<basename>.json`, then `artifact.json` |

Path segments are reduced to `[A-Za-z0-9._-]` (anything else becomes `_`).

## Timestamps

Every fixture is written relative to `MOCK_ANCHOR` (`2026-11-10T15:00:00.000Z`,
also the `generated_at` of each fixture). When a fixture loads, every ISO
timestamp in it is shifted by `now - MOCK_ANCHOR`, so "18m ago", elapsed timers
and "next run in 4m" stay realistic whenever you open the page.

## Actions in mock mode

The inbox's action buttons (reply, approve plan, retry, mark done) send nothing
in mock mode. After a short delay they show a plausible success message, and
the item is marked handled locally (it leaves the sidebar until you reload), so
the whole flow can be tried. Against a real server they `POST` to
`/api/actions/task` or `/api/actions/attention`.

"Since you last looked" on Home compares against the last visit stored in
`localStorage` (`symphony.lastVisit`). In mock mode, a first visit pretends the
previous one was two hours ago so the sentence shows; clear `sessionStorage`
to reset it.

## What the fixtures cover

- `overview.json`: 8 repositories (2 `bad`, 3 `warn`, 1 disabled `unknown`),
  3 running tasks with `last_activity` and usage, 4 coordinating epics, `today`
  counts, and 17 attention items carrying the inbox fields (`kind`, `question`,
  `context`, `actions`, `attention_id`, `required_action`,
  `telegram_notified_at`), one or more of every kind:
  - `question` with options (Quick pick): `pantry#311` (also sent to Telegram)
    and the `docs-site` loop `weekly-link-check`;
  - `question` without options: `atlas-api#88`;
  - `plan_approval` (`approve_plan` + `reply`): `mdedit#1180`;
  - `grooming_decision` with options: `ledger#47`;
  - `code_review` with no actions (link out): `atlas-api` PR #82;
    with `reply` (send back with feedback): `mdedit-web` PR #412;
  - `handoff`, no actions: `symphony#203`;
  - `failed` with `retry`: `mdedit#1144` and the `mdedit` loop `daily-steward`;
  - `attention` store items: `att_7f2c` (`resolve` + `retry`, repository
    `pantry`) and `att_80aa` (`resolve` only, no repository);
  - `system` notices: protected workspace and low disk (Stuck), a stalled run
    on `atlas-api#79` (stays under Running, tagged Stalled), a dispatch
    deferral and a provider backoff (Home's Limits only).
- `repo.json`: `mdedit` with a 5-slot pool (one protected, one retry-wait, one
  idle) plus a loop slot, a 2-entry retry queue (one setup failure), 2 loops,
  3 pull requests, 16 tasks (4 closed), 2 epics with children, and recent events.
- `task.json`: `mdedit#1144` (failed) with a 12-entry timeline, 2 sessions
  (grooming, then autonomous), a grooming result, verification and commands.
  It is also the fallback for any task without its own fixture, so the
  evidence under other items shows #1144's history.
- `task-pantry-311.json`, `task-mdedit-1180.json`, `task-atlas-api-88.json`:
  the paused question, plan and free-text question, with short timelines.
- `task-mdedit-1162.json`: a running task. Its Agent output opens on the Agent
  log; Follow appends `agent-log-more.json` after about 3s.
- `task-loop.json`: a paused loop that asked a question.
- `history.json`: 4 weeks for 3 repositories.
- `events.json` / `events-older.json`: two pages of events. The second page ends
  with `next_before: null`.
- `agent-log.json`: thread, turn, message, reasoning, command (exit 0 and exit 1),
  tool and error items.
- `artifact-*.json`: last message (markdown, including a `<script>` line that
  must render as text), prompt, stderr tail and verification JSON.

All fixtures are written by hand against `src/status/dashboardTypes.ts`; keep
shapes exact when editing them.

`overview.json` also carries `upcoming` (queued and retrying tasks across
repositories, retrying first), `recent_done` (tasks closed in the last
7 days, newest first) and `loops` (7 enabled loops across repositories,
soonest `next_due_at` first: one paused on a question, one overdue, one
running, one in retry-wait, one failed, two completed), which feed the
sidebar's "Up next" and "Done this week" and Home's "Scheduled" table.
