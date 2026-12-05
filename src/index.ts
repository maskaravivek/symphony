import { enableWorkflowRefFetch } from './workflow/workflowSource.js';
import { attentionDirFor } from './attention/attention.js';
import { Command } from 'commander';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { Orchestrator } from './orchestrator/orchestrator.js';
import { MultiRepoOrchestrator } from './orchestrator/multiRepoOrchestrator.js';
import { GithubIssueTrackerClient } from './github/githubClient.js';
import { configurePersistentLogging, log } from './utils/log.js';
import { resolveWorkflowPath } from './workflow/resolveWorkflowPath.js';
import { loadWorkflowFromFile } from './workflow/loadWorkflow.js';
import { scanRunStates } from './status/scanRunStates.js';
import { readEpicStates, type EpicState } from './status/epicState.js';
import { loadServerConfigFromFile } from './server/loadServerConfig.js';
import { selectRunState } from './status/selectRunState.js';
import type { RunState } from './status/runState.js';
import type { LoadedWorkflow } from './workflow/types.js';
import { DEFAULT_DASHBOARD_REFRESH_MS, startDashboardServer } from './dashboard/server.js';
import { SymphonyConfigError } from './utils/errors.js';
import { requiredToolsForWorkflow } from './doctor/requiredTools.js';
import { labelsForWorkflow, routingProblems } from './doctor/labels.js';
import { runTelegramBridge, type TelegramBridgeOptions } from './telegram/runBridge.js';
import { pairTelegram } from './telegram/pair.js';
import { registerChiefOfStaffCommands } from './jobs/cli.js';
import { registerAttentionCommands } from './attention/cli.js';
import { writeOrchestratorHeartbeat } from './status/heartbeat.js';
import type { OrchestratorHeartbeat } from './status/dashboardTypes.js';

const execFileAsync = promisify(execFile);

async function loadConfigFromWorkflowPath(workflowPath: string) {
  const loaded = await loadWorkflowFromFile(workflowPath);
  return loaded.config;
}

const MAX_HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * Process-level heartbeat for `symphony run`. Static facts come from one config read at startup;
 * the orchestrator's last good config takes over once it has polled.
 */
async function createOrchestratorHeartbeat(
  orchestrator: Orchestrator | MultiRepoOrchestrator,
  controlPath: string,
  mode: OrchestratorHeartbeat['mode'],
) {
  const controlDir = path.dirname(controlPath);
  const startedAt = new Date().toISOString();
  const initial: { polling_interval_ms: number; max_concurrent_agents: number; repo_ids: string[] } = {
    polling_interval_ms: 30_000,
    max_concurrent_agents: 0,
    repo_ids: mode === 'config' ? [] : ['default'],
  };
  try {
    if (mode === 'config') {
      const config = await loadServerConfigFromFile(controlPath);
      const enabled = config.repos.filter((r) => r.enabled);
      initial.polling_interval_ms = config.polling.interval_ms;
      initial.max_concurrent_agents = config.agent.max_concurrent_agents
        ?? enabled.reduce((sum, repo) => sum + (repo.max_concurrent_agents ?? 0), 0);
      initial.repo_ids = enabled.map((r) => r.id);
    } else {
      const config = await loadConfigFromWorkflowPath(controlPath);
      initial.polling_interval_ms = config.polling.interval_ms;
      initial.max_concurrent_agents = config.agent.max_concurrent_agents;
    }
  } catch {
    // The orchestrator logs config load failures itself; keep defaults until it has a good config.
  }
  let timer: NodeJS.Timeout | null = null;
  let shuttingDown = false;
  const write = async (finalWrite = false): Promise<void> => {
    if (finalWrite) shuttingDown = true;
    const summary: { polling_interval_ms: number | null; max_concurrent_agents: number | null; repo_ids?: string[] | null } = orchestrator.getHeartbeatSummary();
    const repoIds = summary.repo_ids ?? null;
    const record: OrchestratorHeartbeat = {
      version: 1,
      pid: process.pid,
      started_at: startedAt,
      updated_at: new Date().toISOString(),
      mode,
      source_path: controlPath,
      polling_interval_ms: summary.polling_interval_ms ?? initial.polling_interval_ms,
      max_concurrent_agents: summary.max_concurrent_agents ?? initial.max_concurrent_agents,
      repo_ids: repoIds ?? initial.repo_ids,
      shutting_down: shuttingDown,
    };
    await writeOrchestratorHeartbeat(controlDir, record);
  };
  const schedule = (): void => {
    if (shuttingDown) return;
    const interval = Math.min(orchestrator.getHeartbeatSummary().polling_interval_ms ?? initial.polling_interval_ms, MAX_HEARTBEAT_INTERVAL_MS);
    timer = setTimeout(() => {
      void write().finally(schedule);
    }, Math.max(1_000, interval));
    timer.unref();
  };
  return {
    write,
    start: schedule,
    stop: (): void => {
      shuttingDown = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

function resolveConfigPath(configPath: string): string {
  return path.resolve(configPath);
}

async function scanStatesFromServerConfig(configPath: string): Promise<RunState[]> {
  const serverConfig = await loadServerConfigFromFile(configPath);
  const states: RunState[] = [];
  for (const repo of serverConfig.repos.filter((r) => r.enabled)) {
    const workflowConfig = await loadConfigFromWorkflowPath(repo.workflow);
    const repoStates = await scanRunStates(workflowConfig.workspace.root);
    states.push(
      ...repoStates.map((state) => ({
        ...state,
        repo_id: state.repo_id ?? repo.id,
        owner: state.owner ?? workflowConfig.tracker.owner,
        repo: state.repo ?? workflowConfig.tracker.repo,
      })),
    );
  }
  return states;
}

async function scanStates(options: { config?: string; workflow?: string }): Promise<RunState[]> {
  if (options.config) return scanStatesFromServerConfig(resolveConfigPath(options.config));
  const workflowPath = await resolveWorkflowPath(options.workflow ?? 'WORKFLOW.md');
  const config = await loadConfigFromWorkflowPath(workflowPath);
  return scanRunStates(config.workspace.root);
}

async function scanEpicsFromServerConfig(configPath: string): Promise<EpicState[]> {
  const serverConfig = await loadServerConfigFromFile(configPath);
  const states: EpicState[] = [];
  for (const repo of serverConfig.repos.filter((r) => r.enabled)) {
    const workflowConfig = await loadConfigFromWorkflowPath(repo.workflow);
    const repoStates = await readEpicStates(workflowConfig.workspace.root);
    states.push(
      ...repoStates.map((state) => ({
        ...state,
        repo_id: state.repo_id ?? repo.id,
        owner: state.owner ?? workflowConfig.tracker.owner,
        repo: state.repo ?? workflowConfig.tracker.repo,
      })),
    );
  }
  return states;
}

async function scanEpics(options: { config?: string; workflow?: string }): Promise<EpicState[]> {
  if (options.config) return scanEpicsFromServerConfig(resolveConfigPath(options.config));
  const workflowPath = await resolveWorkflowPath(options.workflow ?? 'WORKFLOW.md');
  const config = await loadConfigFromWorkflowPath(workflowPath);
  return readEpicStates(config.workspace.root);
}

async function commandExists(command: string): Promise<boolean> {
  try {
    await execFileAsync('bash', ['-lc', `command -v ${command}`], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

async function loadDoctorWorkflows(options: { config?: string; workflow?: string }): Promise<Array<{ id: string; workflowPath: string; loaded: LoadedWorkflow }>> {
  if (options.config) {
    const serverConfig = await loadServerConfigFromFile(resolveConfigPath(options.config));
    const entries = [];
    for (const repo of serverConfig.repos.filter((r) => r.enabled)) {
      entries.push({ id: repo.id, workflowPath: repo.workflow, loaded: await loadWorkflowFromFile(repo.workflow) });
    }
    return entries;
  }

  const workflowPath = await resolveWorkflowPath(options.workflow ?? 'WORKFLOW.md');
  return [{ id: 'default', workflowPath, loaded: await loadWorkflowFromFile(workflowPath) }];
}

async function runDoctor(options: { config?: string; workflow?: string }): Promise<number> {
  const entries = await loadDoctorWorkflows(options);
  let failures = 0;

  const tools = ['git', 'gh'];
  for (const tool of tools) {
    const ok = await commandExists(tool);
    // eslint-disable-next-line no-console
    console.log(`${ok ? 'ok' : 'fail'} tool ${tool}`);
    if (!ok) failures += 1;
  }

  for (const entry of entries) {
    const config = entry.loaded.config;
    const prefix = `${entry.id} (${config.tracker.owner}/${config.tracker.repo})`;
    if (!config.agents.providers[config.agents.default]?.handoff_command) {
      failures++;
      console.log('fail grooming requires a read-only handoff_command on the default provider');
    }
    for (const problem of routingProblems(config.agents)) {
      failures++;
      console.log(`fail routing: ${problem}`);
    }
    for (const tool of requiredToolsForWorkflow(config).filter((candidate) => !tools.includes(candidate))) {
      const ok = await commandExists(tool);
      // eslint-disable-next-line no-console
      console.log(`${ok ? 'ok' : 'fail'} configured tool ${tool}`);
      if (!ok) failures += 1;
    }
    // eslint-disable-next-line no-console
    console.log(`\n${prefix}`);
    // eslint-disable-next-line no-console
    console.log(`ok workflow ${entry.workflowPath}`);

    try {
      await fs.mkdir(config.workspace.root, { recursive: true });
      // eslint-disable-next-line no-console
      console.log(`ok workspace root ${config.workspace.root}`);
      const stats = await fs.statfs(config.workspace.root);
      const freeBytes = stats.bavail * stats.bsize;
      const freeGiB = freeBytes / 1024 ** 3;
      if (freeGiB < 5) {
        failures += 1;
        // eslint-disable-next-line no-console
        console.log(`fail workspace free disk ${freeGiB.toFixed(1)} GiB (minimum 5 GiB)`);
      } else {
        // eslint-disable-next-line no-console
        console.log(`ok workspace free disk ${freeGiB.toFixed(1)} GiB`);
      }
    } catch (err) {
      failures += 1;
      // eslint-disable-next-line no-console
      console.log(`fail workspace root ${config.workspace.root}: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (config.agent.max_attempts === null) {
      failures += 1;
      // eslint-disable-next-line no-console
      console.log('fail agent.max_attempts is not set');
    } else {
      // eslint-disable-next-line no-console
      console.log(`ok agent.max_attempts ${config.agent.max_attempts}`);
    }

    try {
      const labels = new Set((await new GithubIssueTrackerClient(config.tracker).listLabels()).map((label) => label.name));
      const missingLabels = labelsForWorkflow(config).filter((label) => !labels.has(label));
      if (missingLabels.length > 0) {
        failures += 1;
        // eslint-disable-next-line no-console
        console.log(`fail missing labels: ${missingLabels.join(', ')}`);
      } else {
        // eslint-disable-next-line no-console
        console.log('ok lifecycle, routing, priority, planning and epic labels');
      }
    } catch (err) {
      failures += 1;
      // eslint-disable-next-line no-console
      console.log(`fail labels: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return failures;
}

function padRight(input: string, width: number): string {
  if (input.length >= width) return input;
  return input + ' '.repeat(width - input.length);
}

function shortThreadId(threadId: string | null | undefined): string {
  if (!threadId) return '';
  if (threadId.length <= 12) return threadId;
  return `${threadId.slice(0, 12)}...`;
}

function parsePositiveInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new SymphonyConfigError(`${name} must be a positive integer`);
  return parsed;
}

function parseNonNegativeInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new SymphonyConfigError(`${name} must be a non-negative integer`);
  return parsed;
}

async function main(): Promise<void> {
  const program = new Command();

  program.name('symphony').description('Symphony: GitHub-issues-driven coding-agent orchestrator service.');

  program
    .command('run')
    .description('Run the Symphony orchestrator loop')
    .option('-c, --config <path>', 'Path to symphony.config.yml')
    .option('-w, --workflow <path>', 'Path to WORKFLOW.md', 'WORKFLOW.md')
    .option('--once', 'Run a single poll tick, then exit', false)
    .action(async (options: { config?: string; workflow: string; once: boolean }) => {
      const controlPath = options.config ? resolveConfigPath(options.config) : await resolveWorkflowPath(options.workflow);
      await configurePersistentLogging(path.join(path.dirname(controlPath), '.symphony', 'logs'), 30);
      enableWorkflowRefFetch();
      const orchestrator = options.config
        ? new MultiRepoOrchestrator({ configPath: controlPath })
        : new Orchestrator({ workflowPath: controlPath, attentionDir: attentionDirFor(controlPath) });

      const heartbeat = await createOrchestratorHeartbeat(orchestrator, controlPath, options.config ? 'config' : 'workflow');
      await heartbeat.write();
      if (!options.once) heartbeat.start();

      let shutdownStarted = false;
      let forceExitTimer: NodeJS.Timeout | null = null;
      const shutdown = async (signal: string, exitCode: number) => {
        if (shutdownStarted) {
          log('warn', 'shutdown_force_requested', { event: 'shutdown_force_requested', signal });
          process.exit(exitCode);
        }
        shutdownStarted = true;
        log('info', 'shutdown_requested', { event: 'shutdown_requested', signal });
        forceExitTimer = setTimeout(() => {
          log('error', 'shutdown_force_exit', { event: 'shutdown_force_exit', signal, reason: 'timeout' });
          process.exit(exitCode);
        }, 15_000);
        forceExitTimer.unref();
        heartbeat.stop();
        await heartbeat.write(true);
        try {
          await orchestrator.shutdown(`signal:${signal}`);
        } catch (err) {
          log('error', 'shutdown_failed', { event: 'shutdown_failed', signal, error: err instanceof Error ? err.message : String(err) });
        } finally {
          if (forceExitTimer) clearTimeout(forceExitTimer);
          process.exit(exitCode);
        }
      };

      process.on('SIGINT', () => {
        void shutdown('SIGINT', 130);
      });
      process.on('SIGTERM', () => {
        void shutdown('SIGTERM', 143);
      });
      if (options.once) {
        await orchestrator.tickOnce();
        await orchestrator.waitForPreparations();
        await orchestrator.shutdown('once_complete');
        await heartbeat.write(true);
        return;
      }

      await orchestrator.runForever();
      heartbeat.stop();
      await heartbeat.write(true);
    });

  program
    .command('validate-pr <number>')
    .description('Retry local merge validation for an existing Symphony PR')
    .requiredOption('-w, --workflow <path>', 'Path to WORKFLOW.md')
    .action(async (number: string, options: { workflow: string }) => {
      if (!/^[1-9][0-9]*$/.test(number) || !Number.isSafeInteger(Number(number))) {
        throw new Error('Provide a valid PR number.');
      }
      const workflowPath = await resolveWorkflowPath(options.workflow);
      await new Orchestrator({ workflowPath }).retryPullRequestValidation(Number(number));
      process.stdout.write(`PR #${number} passed local merge validation.\n`);
    });

  program
    .command('status')
    .description('Show issue workspace and epic coordinator status')
    .option('-c, --config <path>', 'Path to symphony.config.yml')
    .option('-w, --workflow <path>', 'Path to WORKFLOW.md', 'WORKFLOW.md')
    .action(async (options: { config?: string; workflow: string }) => {
      const states = await scanStates({ config: options.config, workflow: options.workflow });
      const epics = await scanEpics({ config: options.config, workflow: options.workflow });
      const rows = [
        ...states.map((s) => ({
          issueNumber: s.issue_number ?? Number.POSITIVE_INFINITY,
          repo: s.repo_id ?? '',
          issue: s.issue_number ? `#${s.issue_number}` : s.issue_identifier,
          status: s.status,
          lifecycle: s.workflow_state ?? '',
          labels: (s.labels ?? []).join(','),
          pause: s.pause_reason ?? '',
          agent: s.agent_provider ?? 'codex',
          thread: shortThreadId(s.agent_thread_id ?? s.codex_thread_id),
          updated: s.updated_at,
          workspace: s.workspace_path,
        })),
        ...epics.map((s) => ({
          issueNumber: s.issue_number ?? Number.POSITIVE_INFINITY,
          repo: s.repo_id ?? '',
          issue: s.issue_number ? `#${s.issue_number}` : s.issue_identifier,
          status: `epic:${s.status}`,
          lifecycle: `${s.terminal_children}/${s.total_children} terminal`,
          labels: s.labels.join(','),
          pause: '',
          agent: '',
          thread: '',
          updated: s.updated_at,
          workspace: '(epic coordinator)',
        })),
      ]
        .sort((a, b) => {
          const repoCompare = a.repo.localeCompare(b.repo);
          if (repoCompare !== 0) return repoCompare;
          return a.issueNumber - b.issueNumber;
        })
        .map((s) => ({
          repo: s.repo,
          issue: s.issue,
          status: s.status,
          lifecycle: s.lifecycle,
          labels: s.labels,
          pause: s.pause,
          agent: s.agent,
          thread: s.thread,
          updated: s.updated,
          workspace: s.workspace,
        }));

      if (rows.length === 0) {
        // eslint-disable-next-line no-console
        console.log('No run state found.');
        return;
      }

      const issueW = Math.max('issue'.length, ...rows.map((r) => r.issue.length));
      const repoW = Math.max('repo'.length, ...rows.map((r) => r.repo.length));
      const statusW = Math.max('status'.length, ...rows.map((r) => r.status.length));
      const lifecycleW = Math.max('lifecycle'.length, ...rows.map((r) => r.lifecycle.length));
      const pauseW = Math.max('pause'.length, ...rows.map((r) => r.pause.length));
      const agentW = Math.max('agent'.length, ...rows.map((r) => r.agent.length));
      const threadW = Math.max('thread'.length, ...rows.map((r) => r.thread.length));
      const labelsW = Math.max('labels'.length, ...rows.map((r) => r.labels.length));

      // eslint-disable-next-line no-console
      console.log(
        `${padRight('repo', repoW)}  ${padRight('issue', issueW)}  ${padRight('status', statusW)}  ${padRight('lifecycle', lifecycleW)}  ${padRight('pause', pauseW)}  ${padRight('agent', agentW)}  ${padRight('thread', threadW)}  ${padRight('labels', labelsW)}  updated_at                 workspace`,
      );
      for (const r of rows) {
        // eslint-disable-next-line no-console
        console.log(
          `${padRight(r.repo, repoW)}  ${padRight(r.issue, issueW)}  ${padRight(r.status, statusW)}  ${padRight(r.lifecycle, lifecycleW)}  ${padRight(r.pause, pauseW)}  ${padRight(r.agent, agentW)}  ${padRight(r.thread, threadW)}  ${padRight(r.labels, labelsW)}  ${r.updated}  ${r.workspace}`,
        );
      }
    });

  program
    .command('open')
    .description('Print workspace + artifact paths for an issue number')
    .argument('<issue_ref>', 'GitHub issue number or repo-qualified ref (e.g. 264 or mdedit#264)')
    .option('-c, --config <path>', 'Path to symphony.config.yml')
    .option('-w, --workflow <path>', 'Path to WORKFLOW.md', 'WORKFLOW.md')
    .action(async (issueRef: string, options: { config?: string; workflow: string }) => {
      const states = await scanStates({ config: options.config, workflow: options.workflow });
      const selection = selectRunState(states, issueRef);
      if (selection.ambiguous) {
        // eslint-disable-next-line no-console
        console.log(`Issue ${issueRef} is ambiguous. Use one of: ${selection.matches.map((s) => `${s.repo_id}#${s.issue_number}`).join(', ')}`);
        return;
      }
      if (!selection.state) {
        // eslint-disable-next-line no-console
        console.log(`No run state found for issue ${issueRef}.`);
        return;
      }

      // eslint-disable-next-line no-console
      console.log(`workspace: ${selection.state.workspace_path}`);
      // eslint-disable-next-line no-console
      console.log(`prompt:    ${selection.state.prompt_path ?? ''}`);
      // eslint-disable-next-line no-console
      console.log(`agent:     ${selection.state.agent_provider ?? 'codex'}`);
      // eslint-disable-next-line no-console
      console.log(`log:       ${selection.state.agent_log_path ?? selection.state.agent_output_path ?? selection.state.codex_jsonl_path ?? ''}`);
      // eslint-disable-next-line no-console
      console.log(`last:      ${selection.state.last_message_path ?? ''}`);
      // eslint-disable-next-line no-console
      console.log(`status:    ${selection.state.status}`);
      // eslint-disable-next-line no-console
      console.log(`pause:     ${selection.state.pause_reason ?? ''}`);
      // eslint-disable-next-line no-console
      console.log(`labels:    ${(selection.state.labels ?? []).join(',')}`);
      // eslint-disable-next-line no-console
      console.log(`thread:    ${selection.state.agent_thread_id ?? selection.state.codex_thread_id ?? ''}`);
      const provider = selection.state.agent_provider ?? 'codex';
      const isCodexProvider = selection.state.agent_provider_kind === 'codex' || provider === 'codex' || provider.startsWith('codex-');
      if (isCodexProvider && (selection.state.agent_thread_id ?? selection.state.codex_thread_id)) {
        const threadId = selection.state.agent_thread_id ?? selection.state.codex_thread_id;
        // eslint-disable-next-line no-console
        console.log(`resume:    codex resume --include-non-interactive ${threadId}`);
        // eslint-disable-next-line no-console
        console.log(`exec:      codex exec resume ${threadId} -`);
      }
    });

  program
    .command('tail')
    .description('Tail the agent output for an issue number')
    .argument('<issue_ref>', 'GitHub issue number or repo-qualified ref (e.g. 264 or mdedit#264)')
    .option('-c, --config <path>', 'Path to symphony.config.yml')
    .option('-w, --workflow <path>', 'Path to WORKFLOW.md', 'WORKFLOW.md')
    .option('-n, --lines <n>', 'Lines to show before following', '200')
    .action(async (issueRef: string, options: { config?: string; workflow: string; lines: string }) => {
      const lines = Number(options.lines);
      const safeLines = Number.isFinite(lines) && lines > 0 ? Math.floor(lines) : 200;

      const states = await scanStates({ config: options.config, workflow: options.workflow });
      const selection = selectRunState(states, issueRef);
      if (selection.ambiguous) {
        // eslint-disable-next-line no-console
        console.log(`Issue ${issueRef} is ambiguous. Use one of: ${selection.matches.map((s) => `${s.repo_id}#${s.issue_number}`).join(', ')}`);
        return;
      }
      const logPath = selection.state?.agent_log_path ?? selection.state?.agent_output_path ?? selection.state?.codex_jsonl_path;
      if (!selection.state || !logPath) {
        // eslint-disable-next-line no-console
        console.log(`No agent log found for issue ${issueRef}.`);
        return;
      }

      const child = spawn('tail', ['-n', String(safeLines), '-f', logPath], { stdio: 'inherit' });
      await new Promise<void>((resolve, reject) => {
        child.on('error', reject);
        child.on('exit', () => resolve());
      });
    });

  program
    .command('history')
    .description('List retained per-session artifacts for an issue number')
    .argument('<issue_ref>', 'GitHub issue number or repo-qualified ref')
    .option('-c, --config <path>', 'Path to symphony.config.yml')
    .option('-w, --workflow <path>', 'Path to WORKFLOW.md', 'WORKFLOW.md')
    .action(async (issueRef: string, options: { config?: string; workflow: string }) => {
      const states = await scanStates({ config: options.config, workflow: options.workflow });
      const selection = selectRunState(states, issueRef);
      if (!selection.state) {
        console.log(`No run state found for issue ${issueRef}.`);
        return;
      }
      const root = path.join(selection.state.workspace_path, '.symphony', 'runs');
      const names = await fs.readdir(root).catch(() => []);
      const rows = [];
      for (const name of names.sort().reverse()) {
        const artifactDir = path.join(root, name);
        const manifest = await fs.readFile(path.join(artifactDir, 'manifest.json'), 'utf8').then((raw) => JSON.parse(raw) as Record<string, unknown>).catch(() => null);
        if (!manifest) continue;
        rows.push({
          session: manifest.session_id,
          attempt: manifest.attempt,
          mode: manifest.mode,
          phase: manifest.phase ?? 'unknown',
          agent: manifest.agent_outcome ?? 'pending',
          workflow: manifest.workflow_outcome ?? 'pending',
          created: manifest.created_at,
          artifacts: artifactDir,
        });
      }
      console.table(rows);
    });

  program
    .command('dashboard')
    .description('Serve the local Symphony dashboard: run state, plus answering questions, approving plans and retrying tasks')
    .option('-c, --config <path>', 'Path to symphony.config.yml')
    .option('-w, --workflow <path>', 'Path to WORKFLOW.md', 'WORKFLOW.md')
    .option('--host <host>', 'Host to bind', '127.0.0.1')
    .option('--port <port>', 'Port to bind; the next free port is used if occupied', '3766')
    .option('--refresh-ms <ms>', 'Refresh interval advertised by the legacy board API in milliseconds', String(DEFAULT_DASHBOARD_REFRESH_MS))
    .option('--allowed-origin <origin...>', 'Browser origin allowed to post dashboard actions when a proxy rewrites Host (for example https://dash.example.com)')
    .action(async (options: { config?: string; workflow: string; host: string; port: string; refreshMs: string; allowedOrigin?: string[] }) => {
      const port = parseNonNegativeInteger(options.port, '--port');
      const refreshMs = parsePositiveInteger(options.refreshMs, '--refresh-ms');
      const started = await startDashboardServer({
        config: options.config,
        workflow: options.workflow,
        host: options.host,
        port,
        refreshMs,
        allowedOrigins: options.allowedOrigin,
      });
      // eslint-disable-next-line no-console
      console.log(`Symphony dashboard: ${started.url}`);
    });

  program
    .command('doctor')
    .description('Check Symphony config, required tools, workspace roots, and GitHub lifecycle labels')
    .option('-c, --config <path>', 'Path to symphony.config.yml')
    .option('-w, --workflow <path>', 'Path to WORKFLOW.md', 'WORKFLOW.md')
    .action(async (options: { config?: string; workflow: string }) => {
      const failures = await runDoctor({ config: options.config, workflow: options.workflow });
      if (failures > 0) process.exitCode = 1;
    });

  program
    .command('telegram')
    .description('Bridge Symphony intake, images, questions, replies, and outcomes to an authorized private Telegram chat')
    .option('--attachment-config <path>', 'Shared TaskDrop attachment service config (defaults to attachments.json in state-dir)')
    .option('-c, --config <path>', 'Path to symphony.config.yml')
    .option('-w, --workflow <path>', 'Path to WORKFLOW.md', 'WORKFLOW.md')
    .option('--token-file <path>', 'Local file containing the bot token (or use SYMPHONY_TELEGRAM_BOT_TOKEN)')
    .option('--chat-id <id>', 'Authorized private Telegram chat ID (otherwise use saved pairing)')
    .option('--user-id <id>', 'Authorized Telegram user ID (otherwise use saved pairing)')
    .option('--brief-hour <hour>', 'Daily brief hour (0–23)', '9')
    .option('--brief-timezone <zone>', 'Daily brief IANA time zone', 'America/Toronto')
    .requiredOption('--state-dir <path>', 'Private durable state directory, unique to this bot and configuration')
    .action(async (options: TelegramBridgeOptions) => { await runTelegramBridge(options); });

  program
    .command('telegram-pair')
    .description('Authorize your private Telegram account using a one-time pairing code')
    .option('--token-file <path>', 'Local bot token file (or use SYMPHONY_TELEGRAM_BOT_TOKEN)')
    .requiredOption('--state-dir <path>', 'New private durable state directory')
    .action(pairTelegram);

  registerChiefOfStaffCommands(program);
  registerAttentionCommands(program);

  await program.parseAsync(process.argv);
}

await main();
