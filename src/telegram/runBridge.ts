import { requestLoopRun, runNowMessage } from '../loops/runNow.js';
import { attentionDirFor } from '../attention/attention.js';
import { scanLoopStates, recordLoopInput, requestLoopResume } from '../loops/state.js';
import { EpisodeStore } from '../episodes/episodeStore.js';
import type { ActivityBatch, Activity } from './notifications.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { GithubIssueTrackerClient } from '../github/githubClient.js';
import { loadServerConfigFromFile } from '../server/loadServerConfig.js';
import { loadWorkflowFromFile } from '../workflow/loadWorkflow.js';
import { scanRunStates } from '../status/scanRunStates.js';
import { readRunState } from '../status/runState.js';
import { GROOMING_LABEL } from '../grooming/grooming.js';
import { acquireWorkflowLock } from '../orchestrator/workflowLock.js';
import { sleep } from '../utils/sleep.js';
import { loadAttachmentStorage } from './attachmentStorage.js';
import { TelegramMediaError } from './media.js';
import { intakeAliases } from './intakeRouting.js';
import { TelegramBotApi } from './api.js';
import { TelegramBridge, loadBridgeState, saveBridgeState, type BridgeBackend, type BridgeTask } from './bridge.js';
import { defaultChiefOfStaffConfig } from '../chiefOfStaff/config.js';
import { ChiefOfStaff } from '../chiefOfStaff/runner.js';
import { ensureChiefOfStaffWorkspace, inboxDirectory } from '../chiefOfStaff/workspace.js';
import { PROTECTED_PATHS_ENV } from '../chiefOfStaff/guard.js';
import { symphonyCliPath } from '../utils/runtimePaths.js';

export interface TelegramBridgeOptions {
  attachmentConfig?: string;
  config?: string;
  workflow?: string;
  tokenFile?: string;
  chatId?: string;
  userId?: string;
  stateDir: string;
  briefHour?: string;
  briefTimezone?: string;
}

function telegramId(raw: string, name: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`${name} must be a positive integer (private chats only)`);
  return id;
}

export async function createBridgeBackend(options: { config?: string; workflow?: string; attachmentConfig?: string }): Promise<BridgeBackend> {
  const attachments = options.attachmentConfig ? await loadAttachmentStorage(options.attachmentConfig) : null;
  const repos = options.config
    ? (await loadServerConfigFromFile(path.resolve(options.config))).repos.filter((repo) => repo.enabled)
    : [{ id: 'default', workflow: path.resolve(options.workflow ?? 'WORKFLOW.md') }];
  const entries = await Promise.all(repos.map(async (repo) => {
    const { config } = await loadWorkflowFromFile(repo.workflow);
    return { id: repo.id, workflow:repo.workflow, config, github: new GithubIssueTrackerClient(config.tracker) };
  }));
  function entryFor(task: BridgeTask) {
    const entry = entries.find((candidate) => task.key === `${candidate.id}#${task.state.loop_id ? `loop:${task.state.loop_id}` : task.state.issue_number}`);
    if (!entry) throw new Error('Task repository is no longer configured');
    return entry;
  }
  function intakeEntry(repoId: string) {
    const entry = entries.find(entry => entry.id === repoId);
    if (!entry) throw new Error('Intake repository is no longer configured');
    return entry;
  }
  return {
    async activity(cursors) {
      return Promise.all(entries.map(async entry => {
        const batch: ActivityBatch = {repo:entry.id,cursor:cursors[entry.id] ?? 0,activities:[]};
        const file = path.join(entry.config.workspace.root,'.symphony','episodes.sqlite');
        if (!(await fs.access(file).then(() => true, () => false))) return batch;
        const store = new EpisodeStore(file);
        try {
          const repoIds = [entry.id,`${entry.config.tracker.owner}/${entry.config.tracker.repo}`];
          // Old single-workflow installations use owner/repo while the multi-repo server uses id.
          const events = store.list({after_sequence:batch.cursor,limit:1000});
          if (cursors[entry.id] === undefined) {
            batch.cursor = store.latest()?.sequence ?? 0;
            return batch; // Baseline existing history when enabling briefs; never replay old notifications.
          }
          for (const event of events) {
            batch.cursor = event.sequence;
            if (!repoIds.includes(event.repo_id)) continue;
            const payload = event.payload;
            const isEpicHandoff = event.event === 'epic.ready_for_human';
            if (isEpicHandoff || event.event === 'pr.feedback_exhausted') {
              const number = isEpicHandoff ? payload.issue_number : payload.pr_number;
              if (typeof number !== 'number') continue;
              const issue = await new GithubIssueTrackerClient(entry.config.tracker).fetchIssueOrPullRequestByNumber(number);
              if (!issue || issue.state !== 'open' || !issue.labels.includes('ready-for-human')) continue;
              if (!isEpicHandoff && !issue.labels.includes('symphony-review:blocking')) continue;
              const url = `https://github.com/${entry.config.tracker.owner}/${entry.config.tracker.repo}/${isEpicHandoff ? 'issues' : 'pull'}/${number}`;
              const detail = isEpicHandoff
                ? 'The epic is ready for human review. Open GitHub to review the child issue outcomes.'
                : 'Automatic PR feedback rounds are exhausted. Open GitHub to review the remaining blockers.';
              (batch.handoffs ??= []).push({ key: String(event.sequence), text: `${entry.id}#${number}\n${url}\n\n${detail}` });
              continue;
            }
            if (event.event.startsWith('loop.') && typeof payload.loop_id==='string') {
              const kind:Activity['kind']|undefined = ({'loop.completed':'loop_completed','loop.failed':'loop_failed','loop.paused':'loop_paused','loop.retry_scheduled':'loop_retrying'} as Record<string,Activity['kind']>)[event.event];
              if (kind) batch.activities.push({repo:entry.id,key:`${entry.id}#loop:${payload.loop_id}`,kind,detail:payload.loop_id});
              if (kind==='loop_completed' && Array.isArray(payload.result_urls)) for (const url of payload.result_urls) {
                if (typeof url==='string' && /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/.test(url)) batch.activities.push({repo:entry.id,key:url,kind:'followup',url});
              }
              continue;
            }
            const number = event.event === 'merge.merged' ? payload.pr_number : payload.issue_number;
            const kind: Activity['kind'] | null = event.event === 'merge.merged' ? 'merged'
              : event.event === 'workflow.completed' ? 'completed' : event.event === 'workflow.failed' ? 'failed'
              : event.event === 'workflow.paused' ? 'paused' : null;
            if (!kind || typeof number !== 'number') continue;
            batch.activities.push({repo:entry.id,key:`${entry.id}#${number}`,kind,
              url:`https://github.com/${entry.config.tracker.owner}/${entry.config.tracker.repo}/${kind === 'merged' ? 'pull' : 'issues'}/${number}`});
            if (kind === 'completed' && Array.isArray(payload.followup_urls)) {
              for (const url of payload.followup_urls) if (typeof url === 'string' && /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/.test(url)) {
                batch.activities.push({repo:entry.id,key:url,kind:'followup',url});
              }
            }
          }
          return batch;
        } finally {store.close();}
      }));
    },
    async chiefOfStaffRepos() {
      return entries.map(entry => ({
        id: entry.id,
        repository: `${entry.config.tracker.owner}/${entry.config.tracker.repo}`,
        aliases: intakeAliases(entry.config.tracker.repo),
        workflow: entry.workflow,
        checkout: path.dirname(entry.workflow),
        workspaceRoot: entry.config.workspace.root,
        providers: Object.keys(entry.config.agents.providers),
        defaultProvider: entry.config.agents.default,
        requiredLabels: entry.config.tracker.required_labels,
      }));
    },
    async repositories() {
      return entries.map(entry => ({ id: entry.id, repository: `${entry.config.tracker.owner}/${entry.config.tracker.repo}`, aliases: intakeAliases(entry.config.tracker.repo) }));
    },
    async findIntake(repoId, marker, since) {
      return intakeEntry(repoId).github.findTelegramIntake(marker, since);
    },
    async createIntake(repoId, text, marker, images) {
      return intakeEntry(repoId).github.createTelegramIntake(text, marker, images);
    },
    async storeImage(repoId, key, image) {
      intakeEntry(repoId);
      if (!attachments) throw new TelegramMediaError('Image uploads are not configured. Configure the shared TaskDrop attachment service and resend.');
      return attachments.store(key, image);
    },
    async capturedComment(repoId, number, marker, text) {
      return (await intakeEntry(repoId).github.upsertStatusComment(number, marker, `${marker}\n${text}`)).id;
    },
    async storageAlerts() {
      const alerts = await Promise.all(entries.map(async entry => {
        const status = await fs.readFile(path.join(entry.config.workspace.root, '.symphony', 'storage-status.json'), 'utf8')
          .then(raw => JSON.parse(raw) as { blocked: boolean; minimum_free_gib: number }).catch(() => null);
        return status && typeof status.blocked === 'boolean' && Number.isFinite(status.minimum_free_gib)
          ? { key: entry.id, ...status } : null;
      }));
      return alerts.filter((alert): alert is NonNullable<typeof alert> => alert !== null);
    },
    async tasks() {
      const all = await Promise.all(entries.map(async (entry) => {
        const states = [...await scanRunStates(entry.config.workspace.root),...await scanLoopStates(entry.config)];
        return Promise.all(states.filter((state) => (state.issue_number !== null || Boolean(state.loop_id)) &&
          (!state.owner || state.owner === entry.config.tracker.owner) &&
          (!state.repo || state.repo === entry.config.tracker.repo)).map(async (state) => ({
          key: `${entry.id}#${state.loop_id ? `loop:${state.loop_id}` : state.issue_number}`,
          state,
          automaticMerge: entry.config.merge.enabled && !entry.config.merge.dry_run,
          lastMessage: state.last_message_path
            ? await fs.readFile(state.last_message_path, 'utf8').catch(() => '') : '',
        })));
      }));
      const latest = new Map<string, BridgeTask>();
      for (const task of all.flat()) {
        if (!latest.has(task.key) || task.state.updated_at > latest.get(task.key)!.state.updated_at) latest.set(task.key, task);
      }
      return [...latest.values()];
    },
    async comment(task, marker, text) {
      if (task.state.loop_id) return recordLoopInput(entryFor(task).config,task.state.loop_id,task.state.session_id,marker,text);
      return (await entryFor(task).github.upsertStatusComment(task.state.issue_number!, marker, `${marker}\n${text}`)).id;
    },
    async closeIssue(repoId, number) {
      const entry = intakeEntry(repoId);
      // The GitHub client caches issue reads; use a fresh client for each decision.
      const github = new GithubIssueTrackerClient(entry.config.tracker);
      const issue = await github.fetchIssueByNumber(number);
      if (!issue || !entry.config.tracker.active_states.includes(issue.state)) return false;
      await github.buildWatch().closeIssue(number);
      return true;
    },
    async queueIssue(repoId, number) {
      const entry = intakeEntry(repoId);
      const github = new GithubIssueTrackerClient(entry.config.tracker);
      const issue = await github.fetchIssueByNumber(number);
      if (!issue || !entry.config.tracker.active_states.includes(issue.state) ||
          issue.labels.some((label) => ['interactive', 'blocked', 'wontfix', 'agent-running'].includes(label))) return false;
      await github.transitionLabels(number, {
        add: ['ready-for-agent', ...entry.config.tracker.required_labels, ...(entry.config.tracker.any_required_labels?.slice(0, 1) ?? [])],
      });
      return true;
    },
    async runLoopNow(repoId, loopId) {
      const result = await requestLoopRun((await loadWorkflowFromFile(intakeEntry(repoId).workflow)).config, loopId);
      return { ok: result === 'requested' || result === 'already_requested', message: runNowMessage(result, loopId) };
    },
    async awaitingHuman(task) {
      const entry = entryFor(task);
      const issue = await new GithubIssueTrackerClient(entry.config.tracker).fetchIssueOrPullRequestByNumber(task.state.issue_number!);
      return Boolean(issue && entry.config.tracker.active_states.includes(issue.state) &&
        issue.labels.includes('ready-for-human') && !issue.labels.includes('agent-running'));
    },
    async resume(task, options) {
      const entry = entryFor(task);
      if (task.state.loop_id) return requestLoopResume((await loadWorkflowFromFile(entry.workflow)).config,task.state.loop_id,task.state.session_id);
      const current = await readRunState(task.state.workspace_path);
      // Never requeue a newer session or a worker which is still running/finalizing.
      if (!current || current.session_id !== task.state.session_id ||
          !['paused', 'completed', 'failed'].includes(current.status) ||
          (current.status === 'paused' && current.pause_reason !== 'needs-info')) return false;
      // The GitHub client caches issue reads; use a fresh client for each resume decision.
      const github = new GithubIssueTrackerClient(entry.config.tracker);
      const issue = await github.fetchIssueOrPullRequestByNumber(task.state.issue_number!);
      if (!issue || !entry.config.tracker.active_states.includes(issue.state) ||
          issue.labels.some((label) => ['interactive', 'blocked', 'wontfix', 'agent-running'].includes(label))) return false;
      if (options?.handoff && (current.status !== 'completed' || !issue.labels.includes('ready-for-human'))) return false;
      const removable = ['needs-info', 'ready-for-human', 'symphony-failed'];
      if (issue.labels.some((label) => entry.config.tracker.ignored_labels.includes(label) && !removable.includes(label))) return false;
      if (options?.approvePlan && current.agent_mode === 'planning') {
        await github.transitionLabels(issue.number!, { remove: ['planning', 'task:spec'] });
      }
      if (current.agent_mode === 'grooming' && current.grooming_result?.outcome === 'human' && issue.labels.includes('ready-for-human')) {
        await github.addLabels(issue.number!, [GROOMING_LABEL]);
      }
      await github.transitionLabels(issue.number!, {
        add: ['ready-for-agent', ...entry.config.tracker.required_labels, ...(entry.config.tracker.any_required_labels?.slice(0, 1) ?? [])],
        remove: removable,
      });
      return true;
    },
  };
}

export async function runTelegramBridge(options: TelegramBridgeOptions): Promise<void> {
  const pairing = !options.chatId && !options.userId
    ? JSON.parse(await fs.readFile(path.join(path.resolve(options.stateDir), 'pairing.json'), 'utf8')) as { chatId: string; userId: string }
    : null;
  const chatId = telegramId(options.chatId ?? pairing?.chatId ?? '', '--chat-id');
  const userId = telegramId(options.userId ?? pairing?.userId ?? '', '--user-id');
  const token = options.tokenFile ? (await fs.readFile(options.tokenFile, 'utf8')).trim() : process.env.SYMPHONY_TELEGRAM_BOT_TOKEN?.trim();
  if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new Error('Provide a valid bot token through --token-file or SYMPHONY_TELEGRAM_BOT_TOKEN');
  const stateDir = path.resolve(options.stateDir);
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const lockResult = await acquireWorkflowLock({ workspaceRoot: stateDir, workflowPath: options.config ?? options.workflow ?? 'WORKFLOW.md', repoId: 'telegram', owner: null, repo: null });
  if (!lockResult.acquired) throw new Error('A Telegram bridge already owns this state directory');
  let stopped = false;
  let chiefOfStaff: ChiefOfStaff | null = null;
  // Stop the chief of staff's agent right away: it runs in its own process group and would outlive the bridge.
  const stop = () => { stopped = true; void chiefOfStaff?.stop('shutdown').catch(() => {}); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const statePath = path.join(stateDir, 'telegram.json');
    // Bind durable routing and update cursors to one bot/chat/user identity.
    const { createHash } = await import('node:crypto');
    const identity = createHash('sha256').update(`${token.split(':')[0]}:${chatId}:${userId}:${path.resolve(options.config ?? options.workflow ?? 'WORKFLOW.md')}`).digest('hex');
    const identityPath = path.join(stateDir, 'identity');
    const existing = await fs.readFile(identityPath, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
      return null;
    });
    if (existing !== null && existing !== identity) throw new Error('Use a different --state-dir for a different bot/chat/user');
    await fs.writeFile(identityPath, identity, { mode: 0o600 });
    const state = await loadBridgeState(statePath);
    const backend = await createBridgeBackend({ ...options, attachmentConfig: options.attachmentConfig ?? path.join(stateDir, 'attachments.json') });
    const api = new TelegramBotApi(token, chatId);
    const timeZone = options.briefTimezone ?? 'America/Toronto';
    const configPath = options.config ? path.resolve(options.config) : null;
    const cosConfig = configPath ? (await loadServerConfigFromFile(configPath)).chief_of_staff : defaultChiefOfStaffConfig();
    let bridge: TelegramBridge | null = null;
    if (cosConfig.enabled) {
      const cosRepos = await backend.chiefOfStaffRepos?.() ?? [];
      await ensureChiefOfStaffWorkspace({
        workspace: cosConfig.workspace,
        repos: cosRepos,
        configPath,
        workflowPath: configPath ? null : path.resolve(options.workflow ?? 'WORKFLOW.md'),
        stateDir,
        node: process.execPath,
        cli: symphonyCliPath(),
        timeZone,
      });
      chiefOfStaff = await ChiefOfStaff.open({
        config: cosConfig,
        stateDir,
        telegram: api,
        timeZone,
        env: {
          ...(configPath ? { SYMPHONY_CONFIG: configPath } : { SYMPHONY_WORKFLOW: path.resolve(options.workflow ?? 'WORKFLOW.md') }),
          PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ''}`,
          [PROTECTED_PATHS_ENV]: cosRepos.map((repo) => repo.checkout).join(':'),
        },
        onSent: async (ids) => { await bridge?.rememberChiefOfStaffMessages(ids); },
        log: (message) => console.error(message),
      });
    }
    const cos = chiefOfStaff;
    bridge = new TelegramBridge(api, backend, state, { chatId, userId }, () => saveBridgeState(statePath, state), identity, {hour:Number(options.briefHour ?? 9),timeZone},
      cos ? { inbox: inboxDirectory(cosConfig.workspace), enqueue: (message) => cos.enqueue(message), stop: () => cos.stop(), reset: () => cos.reset(), describe: () => cos.describe() } : undefined,
      attentionDirFor(configPath ?? path.resolve(options.workflow ?? 'WORKFLOW.md')));
    console.log(`Telegram bridge started. Only the configured private chat and user are authorized.${cos ? ' Chief of staff is on.' : ''}`);
    let lastNotify = 0;
    while (!stopped) {
      try {
        // While the chief of staff works, poll quickly so its progress messages go out promptly.
        if (!cos?.busy || Date.now() - lastNotify > 30_000) {
          await bridge.notify();
          lastNotify = Date.now();
        }
        await cos?.pump();
        for (const update of await api.updates(state.offset, cos?.busy ? 3 : 30)) {
          if (stopped) break;
          await bridge.receive(update);
        }
        await cos?.pump();
      } catch {
        // Do not log provider errors: they can contain tokens or private task content.
        console.error('Telegram bridge cycle failed; retrying in 10 seconds. Check connectivity, bot configuration, and GitHub access.');
        await sleep(10_000);
      }
    }
  } finally {
    await chiefOfStaff?.stop('shutdown').catch(() => {});
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await lockResult.lock.release();
  }
}
