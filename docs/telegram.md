# Telegram communication bridge

TaskDrop creates GitHub captures with `requires-grooming`. Symphony grooms them before implementation. Telegram can also create captures with `/new <repo> <task>`. This optional bridge sends action-required alerts and a concise daily activity brief to a private Telegram chat. Replies become GitHub issue comments and eligible tasks are requeued. It runs alongside Symphony on the **same host**, using the same workflows and workspace roots; it does not start coding agents itself.

## Setup

1. Create a bot through Telegram's official [@BotFather](https://t.me/BotFather), using `/newbot`.
2. Save its token in an owner-readable file outside the repository, for example `~/.config/symphony/telegram-token`. Set its permissions with `chmod 600`. Alternatively, set `SYMPHONY_TELEGRAM_BOT_TOKEN` in the bridge process environment. Do not put tokens in command arguments, Git, screenshots, or chat messages.
3. Build Symphony with `yarn install --frozen-lockfile && yarn build`.
4. Pair your Telegram account. Run this on the Symphony host (expand paths for your installation):

```sh
node bin/symphony.js telegram-pair \
  --token-file "$HOME/.config/symphony/telegram-token" \
  --state-dir "$HOME/.config/symphony/telegram-state"
```

Open the bot link printed in the terminal and send the exact `/start <one-time-code>` message it prints. Pairing expires after five minutes. This saves your numeric chat/user IDs locally; only that user in that private chat will be accepted. Keep the code private. Pair before starting the bridge, and run only one polling process per bot. Bots configured with a webhook must have that webhook removed before long polling can work.

5. Start the bridge alongside your existing orchestrator:

```sh
node bin/symphony.js telegram \
  --config /absolute/path/to/symphony.config.yml \
  --token-file "$HOME/.config/symphony/telegram-token" \
  --state-dir "$HOME/.config/symphony/telegram-state"
```

For a single repository, replace `--config` with `--workflow /absolute/path/to/WORKFLOW.md`. Workflows use the same GitHub credentials as Symphony. Explicit `--chat-id` and `--user-id` can replace pairing. The state directory is bound to the bot, authorized account, and config path. Retain it across restarts; use a different directory for another bot/configuration. Restart the bridge after changing repository configuration.

For macOS background operation, adapt [`ops/com.mangoappstudio.symphony-telegram.plist.example`](../ops/com.mangoappstudio.symphony-telegram.plist.example) with absolute paths. Install it on the host running Symphony, under `~/Library/LaunchAgents/`, then load it with `launchctl bootstrap gui/$(id -u) /absolute/path/to/the.plist`. Create its log directory first. Keep the existing Symphony service running.

## Use

- `/repos` lists enabled repository IDs, their GitHub repositories, and aliases.
- `/new taskdrop Improve the capture screen` creates a GitHub issue in that configured repository. Replace `taskdrop` with a name or alias from `/repos`. Names are case-insensitive. Unique substrings also work; ambiguous matches list the candidates without creating an issue. Exact names take precedence. Multiword aliases need no quotes, for example `/new camera coach Improve framing tips`. Multiline requests are supported, up to 8000 characters; the first line becomes the title (up to 180 characters), and the entire request is preserved in the body.
- Short names: `mdedit`, `pdfkit` → `pdfkit.app`, `camera coach` → `ai-photographer`, `taskdrop`, `ratelens`, `aarti` → `myaarti`, and `calculator` → `freecalculator`. Aliases only apply to enabled, configured repositories. `markdownlist` remains available.
- Captures receive only `requires-grooming`. When the orchestrator runs, it gathers context, asks clarification questions if necessary, and adds readiness/routing labels through the existing grooming flow. The bridge itself does not launch agents. Reply to the capture confirmation with more text or images, even before grooming starts.
- `/intakes` shows the last ten Telegram captures and checks any unconfirmed creations again.

- `/questions` shows current questions and issue handoffs.
- Reply directly to a question to record your answer and requeue the paused issue.
- Reply to an outcome with follow-up instructions to request another run of an open, eligible issue.
- `/status` lists known task statuses. `/help` explains the available commands.
- Anything else goes to your [chief of staff](#chief-of-staff).
- Questions, human handoffs, and failures that need intervention notify promptly. Completed epics and exhausted PR feedback rounds link to GitHub for review. Routine completions, cancellations, automatic retries, and recovery are collected for the daily brief. Existing historical outcomes are baselined on first observation. Completed runs and merged PRs are reported separately.

The repository ID and issue number are attached to every task message. Replies use persisted message IDs, so identical issue numbers in different repositories cannot be confused. Unknown replies and stale question replies are rejected. Only the explicit `/new` command creates issues directly; ordinary unthreaded messages go to the chief of staff, which decides what to do with them.

Instructions sent while an agent runs are saved immediately and queued after the active run finishes. They are **not live steering**. The next run continues the agent's previous conversation (`codex exec resume` for Codex, `claude -p --resume` for Claude) when that session still exists, so it keeps what it already read and decided. The bridge checks the agent's last-consumed GitHub comment ID before requesting another run. Closed, blocked, ignored, and interactive tasks are not automatically resumed. Existing workflow concurrency, dependencies, retry limits, and review policies still apply. A queued task may therefore wait or require manual attention.

Grooming automatically queues bounded work once the brief is ready. When grooming needs a decision, reply to the Telegram alert to send the decision back through grooming. If you explicitly requested a planning pass, Symphony posts the plan and alerts you. Reply `implement` to approve implementation, or send feedback to request a revised plan.

## Chief of staff

Anything you send that isn't a command and isn't a reply to a task message goes to your **chief of staff**: one
ongoing Claude Code conversation that runs on the Symphony host with full permissions. Use it to work from
Telegram: "what's stuck?", "start on the export bug in mdedit", "deploy ratelens to staging", "reproduce the crash
from this screenshot", or anything else.

- It decides what to do: answers status questions, creates GitHub issues for code changes (with
  `requires-grooming` unless you say to start right away), starts [background jobs](#background-jobs) for longer
  hands-on work, and does short tasks (deploy scripts, tests, checks) itself.
- When you ask for a release, deploy or store submission, it does it end to end without asking again. If something
  is missing (a credential, an account step) it raises an attention item and ships what it can. It still asks
  before doing those on its own initiative, deleting data or branches, spending money, or messaging anyone else.
- Photos and files (up to 20 MB) you send are saved locally and given to it. Replies to its messages continue the
  conversation; messages sent while it works are handled together in its next turn.
- 👀 on your message means it was picked up. Its final message is the reply; longer work sends progress updates.
- `/cos` shows its status, `/stop` ends the current turn, and `/cos reset` starts a new conversation.

It runs `claude -p` turns one at a time in `~/.symphony/chief-of-staff/`, resuming the same Claude session each
turn. A new conversation starts weekly (or on `/cos reset`); `NOTES.md` in that folder is its long-term memory and
carries over. `CLAUDE.md` there is regenerated from your repositories each time the bridge starts. Each turn's
prompt and output are kept in `.turns/`. A turn has a 30-minute limit. If the bridge restarts mid-turn, the turn
is retried and the agent is told to check what already happened.

A guard hook (`symphony cos-guard`) blocks a short list of catastrophic or credential-leaking commands: `sudo`,
recursive deletes of the home folder, top-level folders, project roots or repository checkouts, reading SSH keys,
keychain secrets or Symphony's Telegram token and state, force-pushing or deleting `main`/`master`, deleting
GitHub repositories, and raw disk writes. Everything else is allowed.

The agent never sees the bot token. It sends progress messages and files through `symphony telegram-send`, which
queues them in the bridge's state directory for the bridge to deliver.

Configure it in `symphony.config.yml` under `chief_of_staff` (see `symphony.config.example.yml`): `enabled`,
`command` (a `claude -p … --output-format stream-json` invocation), `workspace`, `turn_timeout_ms` and
`session_max_age_ms`. The default command uses Haiku, which is enough for triage and delegation; heavy work
runs as jobs or issue runs with each repo's own `WORKFLOW.md` command. It needs a signed-in Claude Code on the host; for launchd, `claude setup-token` with
`CLAUDE_CODE_OAUTH_TOKEN` in the service environment is the most reliable.

## Needs your attention

Some things only you can fix: a missing or expired connection, a tool that isn't installed, a command that needs
sudo, a deadline, or a Symphony run that is stuck. Each becomes an attention item, delivered on Telegram:

```text
Needs your attention · Connection
PostHog isn't connected, so browser errors weren't checked
From: mdedit weekly-observability

What to do: Authorize the PostHog connector in claude.ai → Settings → Connectors.

Reply "done" when it's handled, or reply with a question.
```

- **Agents raise them without stopping.** Every issue, loop and job prompt includes the protocol: when something
  outside the task needs you, the agent does what it can and ends with a `SYMPHONY_ATTENTION` block (`kind`,
  `topic`, `summary`, `action`, optional `deadline`). `SYMPHONY_PAUSE` remains the way to stop and ask a question.
- **Symphony raises them itself** when a repository's `WORKFLOW.md` fails to load three ticks in a row, or a
  scheduled loop or job uses up its retries. These close on their own when the problem clears.
- **One message per problem.** Connection and permission items are keyed by topic across all repositories, so ten
  tasks missing the same connection send one message. An open item is sent again once a day.
- **Replies:** `done` closes the item, `retry` reruns the loop or job that raised it, and anything else goes to
  the chief of staff with the item quoted. `/attention` resends everything still open.
- Items are files under `.symphony/attention/` next to `symphony.config.yml`. From a shell:
  `symphony attention list`, `symphony attention resolve <id>`, and
  `symphony attention raise --kind <kind> --topic <name> --summary "..." --action "..."`.

### Untriaged high-priority issues

With `triage_alerts.enabled: true` in `symphony.config.yml`, Symphony checks every 15 minutes for open issues with one
of a repository's top two priority labels (p0/p1, or urgent/high) that aren't queued for an agent, running, paused
with a question, in grooming, blocked or closed out. Each is sent once, 30 minutes after it was filed, so loops,
grooming and people get a chance to label it first. Reply "queue it" or "groom it" and the chief of staff labels the
issue; reply "done" to dismiss. The item closes on its own once the issue is queued, closed or lowered in priority.

## Background jobs

A job is one-off agent work in a fresh checkout of a repository, without a GitHub issue: reproduce a bug, test
something, investigate a failure. The chief of staff starts them, and you can too:

```sh
node bin/symphony.js job start -c symphony.config.yml --repo mdedit --title "Reproduce export crash" --prompt-file brief.md
node bin/symphony.js job list -c symphony.config.yml
node bin/symphony.js job show job-1a2b3c4d -c symphony.config.yml
node bin/symphony.js job cancel job-1a2b3c4d -c symphony.config.yml
```

Jobs run through the scheduled-loop machinery in `<workspace root>/_loops/<job id>`, within the orchestrator's
concurrency and usage limits. The orchestrator picks a new job up within seconds rather than at its next poll.
When a job finishes, its result is sent to Telegram straight away; reply to it to continue the job with more
instructions. A job can ask a question with `SYMPHONY_PAUSE` like any loop. Jobs appear on the dashboard as tasks.
Finished jobs and their checkouts are removed after seven days.

## Images

Send a photo (or a JPEG, PNG, GIF, or WebP image file) with a caption such as `/new pdfkit Fix this layout`. The issue includes the caption text and embedded image links. For multiple screenshots, send an album with one `/new` caption: the bridge buffers the album before creating one issue. Album processing may take roughly one polling cycle after the last photo (about 30 seconds). A delayed album photo is appended as an issue comment.

Reply with images to a capture confirmation, agent question, or task outcome to add context to that exact issue. A photo-only reply is supported; a caption can provide instructions. Replies to running tasks follow the existing deferred-follow-up behavior. A photo without `/new` or a known task reply is rejected before downloading or uploading it. Unsupported files and images larger than **8 MiB each** are rejected. Albums support up to ten images.

Images use TaskDrop's shared Cloudflare Worker/R2 service. The R2 bucket stays private; the Worker serves public, high-entropy image URLs so GitHub can render them. This also means images linked from private issues are publicly accessible to anyone who has the image URL, matching TaskDrop's attachment model. New uploads do not create GitHub branches or commits, and the bridge only needs GitHub issue permissions for publishing issue context.

The bridge reads `attachments.json` inside `--state-dir`, or the path supplied through `--attachment-config`. For the current host:

```json
{"url":"https://taskdrop-api.maskaravivek.workers.dev","tokenFile":"../taskdrop-upload-token"}
```

The upload token is shared only between the Worker secret and an owner-only local file (`chmod 600`); it is never posted to GitHub or embedded in an image URL. The TaskDrop apps authenticate using their GitHub user tokens instead. Server deployment is documented in TaskDrop's `backend/README.md`. When attachment configuration is absent, text commands continue working and image uploads report that configuration is needed.

The bridge downloads files through Telegram's [getFile API](https://core.telegram.org/bots/api#getfile), checks image signatures and size, and uploads with stable hashed IDs. The Worker verifies byte content on replay and prevents overwriting existing image paths with different data. The bridge verifies the public image bytes before publishing the issue/comment. Telegram bot-token URLs are never posted or persisted, and Cloudflare image URLs remain usable after Telegram download links expire. An interrupted publication can leave an unreferenced object; retry reuses the same ID. Pending albums and intake preparation survive restarts.

Stored images are durable issue context and are not automatically expired. Historical image links remain unchanged. The old Supabase project's images cannot currently be copied or verified because the project is inactive; new uploads have no Supabase dependency.

## Recovery and delivery

The bridge persists Telegram update cursors, message-to-task mappings, outcome fingerprints, and deferred follow-ups with owner-only file permissions. GitHub comments have stable update-specific markers, allowing retry without creating duplicate comments. Issue creation records a durable intent before posting, using an opaque marker in the issue body. On replay, the bridge searches GitHub's issue listing across open and closed issues for that marker. An interrupted or ambiguous issue POST is never automatically repeated. Interrupted image preparation can retry safely before issue posting starts. If creation remains unconfirmed, use `/intakes` to reconcile and check GitHub before submitting a new command. Keep the marker in the issue body for recovery. The bridge does not modify agent run-state files.

Run only one bridge per bot and state directory; a local process lock prevents duplicate instances using the same directory. Telegram sends and local state writes are not transactional: a crash after sending but before saving can duplicate a notification. Use `/questions` to recover question routing. Do not delete state to fix connectivity problems, since doing so loses routing and replay protection. GitHub/Telegram outage cycles retry after ten seconds without logging private message bodies or token-bearing URLs.

Telegram receives the task titles, links, questions, and final summaries sent through this bridge. Keep it limited to a bot and private account you control.


## Notification policy

The bridge sends immediate, concise messages only when you need to act: agent questions, interactive handoffs/decisions, credential failures, exhausted agent retries, and low/unavailable storage. Questions include a GitHub link and up to three short choices; reply as before to answer and resume. Credential alerts are deduplicated across automatic retries. Automatic setup retries, setup recovery, ordinary completions, cancellations, and storage recovery no longer generate individual messages. Commands and intake/reply acknowledgments still respond immediately to your requests.

At **9 a.m. America/Toronto** the bridge sends one brief grouped by repository, containing only repositories with new activity since the previous brief: merged PRs, completed runs, linked follow-ups, new failures or questions, setup retries, and storage updates. Quiet days produce no message. The message contains counts and a small number of GitHub links, never full agent output or logs. Use `/status` and `/questions` for on-demand detail.

Brief cursors and pending activity persist in the private Telegram state. Symphony's durable episode history preserves completion/merge activity even after workspace cleanup. Existing history is baselined when this policy is first enabled, rather than replayed as a backlog. If the bridge is offline at the scheduled hour, it sends one catch-up brief when it returns; Toronto calendar handling follows daylight saving changes. A failed send keeps the pending brief for retry. As with Telegram updates generally, a crash after Telegram accepts a message but before the state write can duplicate that message.

Override the schedule with `--brief-hour 9 --brief-timezone America/Toronto` on the `telegram` command. The hour must be 0–23 and the time zone a valid IANA zone. This schedule runs inside the existing Telegram bridge; keep that service running.

Successful replies that are saved on GitHub and requeued receive a 👍 reaction on your reply instead of a new acknowledgment message. Replies that cannot resume a task still receive the explanation, and follow-ups to an active worker still explain that the instruction has not reached the running agent yet. A failed reaction does not undo or repeat the successful resume.

## Scheduled loop questions and outcomes

Scheduled invocations appear as `<repo>#loop:<id>` in `/status` and `/questions`. A loop can pause with `SYMPHONY_PAUSE`; answer its Telegram message to queue the same invocation with your reply included in its next prompt. Successful resumes receive the same 👍 acknowledgment. Replies are stored privately on the Symphony host because a scheduled loop has no backing GitHub issue. Old questions cannot resume a newer session, and disabled loops cannot be requeued. Agent failures and setup failures retry with separate bounded budgets; exhausted failures ask for intervention. Ordinary retries stay silent and appear in the daily brief alongside loop completions, failures, questions and linked follow-ups.
