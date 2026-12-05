import fs from 'node:fs/promises';
import path from 'node:path';
import type { Command } from 'commander';

import { loadServerConfigFromFile } from '../server/loadServerConfig.js';
import { loadWorkflowFromFile } from '../workflow/loadWorkflow.js';
import type { WorkflowConfig } from '../workflow/types.js';
import { loopWorkspace, readLoopState } from '../loops/state.js';
import { cancelJob, createJob, listJobs, readJob } from './jobs.js';
import { loopDescription, requestLoopRun, runNowMessage } from '../loops/runNow.js';
import { enqueueOutbox } from '../chiefOfStaff/outbox.js';
import { runGuardHook } from '../chiefOfStaff/guard.js';

interface TargetOptions { config?: string; workflow?: string; repo?: string }

async function targets(options: TargetOptions): Promise<Array<{ id: string; config: WorkflowConfig }>> {
  const configPath = options.config ?? process.env.SYMPHONY_CONFIG;
  if (configPath) {
    const server = await loadServerConfigFromFile(path.resolve(configPath));
    const repos = server.repos.filter((repo) => repo.enabled && (!options.repo || repo.id === options.repo));
    if (options.repo && !repos.length) {
      throw new Error(`Unknown or disabled repository "${options.repo}". Configured: ${server.repos.filter((r) => r.enabled).map((r) => r.id).join(', ')}`);
    }
    return Promise.all(repos.map(async (repo) => ({ id: repo.id, config: (await loadWorkflowFromFile(repo.workflow)).config })));
  }
  const workflow = path.resolve(options.workflow ?? process.env.SYMPHONY_WORKFLOW ?? 'WORKFLOW.md');
  return [{ id: options.repo ?? 'default', config: (await loadWorkflowFromFile(workflow)).config }];
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function findJob(id: string, options: TargetOptions) {
  for (const target of await targets(options)) {
    const job = await readJob(target.config, id);
    if (job) return { ...target, job };
  }
  return null;
}

export function registerChiefOfStaffCommands(program: Command): void {
  const job = program.command('job').description('Run one-off background agent jobs (no GitHub issue) in a repository checkout');
  const targetOptions = (command: Command) => command
    .option('-c, --config <path>', 'Path to symphony.config.yml (default: $SYMPHONY_CONFIG)')
    .option('-w, --workflow <path>', 'Path to WORKFLOW.md when not using a config (default: $SYMPHONY_WORKFLOW or WORKFLOW.md)')
    .option('-r, --repo <id>', 'Repository id from symphony.config.yml');

  const loop = program.command('loop').description('See and start the scheduled loops defined in each repository\'s WORKFLOW.md');
  targetOptions(loop.command('list'))
    .description('List scheduled loops: what each does, how often it runs and whether it is switched on')
    .action(async (options: TargetOptions) => {
      for (const target of await targets(options)) {
        for (const entry of target.config.loops) {
          const state = await readLoopState(target.config, entry.id);
          const every = `${Math.round(entry.interval_ms / 3_600_000)}h`;
          console.log(`${target.id}  ${entry.id}  ${entry.enabled ? 'on' : 'off'}  every ${every}  ${state?.status ?? 'never run'}\n    ${loopDescription(entry)}`);
        }
      }
    });
  targetOptions(loop.command('run <id>'))
    .description('Start a scheduled loop now, once, whatever its schedule; a switched-off loop stays off afterwards')
    .action(async (id: string, options: TargetOptions) => {
      const all = (await targets(options)).filter((target) => target.config.loops.some((entry) => entry.id === id));
      if (all.length !== 1) throw new Error(all.length ? `Several repositories have a loop called ${id}; choose one with --repo (${all.map((t) => t.id).join(', ')})` : `There is no scheduled loop called ${id}. See them with: symphony loop list`);
      const result = await requestLoopRun(all[0]!.config, id);
      console.log(runNowMessage(result, id));
      if (result !== 'requested' && result !== 'already_requested') process.exitCode = 1;
    });

  targetOptions(job.command('start'))
    .description('Queue a job; Symphony runs it in a fresh checkout and sends the result to Telegram')
    .option('-p, --prompt <text>', 'What the agent should do')
    .option('-f, --prompt-file <path>', 'Read the prompt from a file (or pipe it on stdin)')
    .option('-t, --title <text>', 'Short title shown on Telegram and the dashboard')
    .option('--provider <id>', 'Agent provider from the workflow (default: the workflow default)')
    .action(async (options: TargetOptions & { prompt?: string; promptFile?: string; title?: string; provider?: string }) => {
      const all = await targets(options);
      if (all.length !== 1) throw new Error(`Choose a repository with --repo (${all.map((t) => t.id).join(', ')})`);
      const prompt = options.prompt ?? (options.promptFile ? await fs.readFile(options.promptFile, 'utf8') : await readStdin());
      const created = await createJob(all[0]!.config, { prompt, title: options.title, provider: options.provider, source: process.env.SYMPHONY_CHIEF_OF_STAFF ? 'chief-of-staff' : 'cli' });
      console.log(`Queued ${created.id} in ${all[0]!.id}: ${created.title}`);
      console.log('Symphony starts it within a few seconds if the orchestrator is running and has capacity. The result goes to Telegram.');
    });

  targetOptions(job.command('list'))
    .description('List jobs and their status')
    .action(async (options: TargetOptions) => {
      const rows: string[] = [];
      for (const target of await targets(options)) {
        for (const record of await listJobs(target.config)) {
          const state = await readLoopState(target.config, record.id).catch(() => null);
          const status = record.cancelled_at ? 'cancelled' : state?.status ?? 'queued';
          rows.push(`${record.id}  ${target.id}  ${status.padEnd(13)}  ${record.created_at.slice(0, 16).replace('T', ' ')}  ${record.title}`);
        }
      }
      console.log(rows.length ? rows.join('\n') : 'No jobs.');
    });

  targetOptions(job.command('show'))
    .description('Show a job: prompt, status, result and where its logs are')
    .argument('<id>', 'Job id, e.g. job-1a2b3c4d')
    .action(async (id: string, options: TargetOptions) => {
      const found = await findJob(id, options);
      if (!found) throw new Error(`No job ${id}`);
      const state = await readLoopState(found.config, id).catch(() => null);
      const result = state?.last_message_path ? await fs.readFile(state.last_message_path, 'utf8').catch(() => '') : '';
      console.log([
        `${found.job.id} in ${found.id}: ${found.job.title}`,
        `Status: ${found.job.cancelled_at ? 'cancelled' : state?.status ?? 'queued'}${state?.last_error ? ` (${state.last_error})` : ''}`,
        `Created: ${found.job.created_at}  Provider: ${found.job.provider ?? found.config.agents.default}`,
        `Workspace: ${loopWorkspace(found.config, id)}`,
        state?.agent_log_path ? `Agent log: ${state.agent_log_path}` : null,
        '', 'Prompt:', found.job.prompt.trim(),
        result ? '\nResult:' : null, result ? result.trim() : null,
      ].filter((line) => line !== null).join('\n'));
    });

  targetOptions(job.command('cancel'))
    .description('Cancel a job (stops it if it is running)')
    .argument('<id>', 'Job id')
    .action(async (id: string, options: TargetOptions) => {
      const found = await findJob(id, options);
      if (!found || !(await cancelJob(found.config, id))) throw new Error(`No job ${id}`);
      console.log(`Cancelled ${id}. A running agent is stopped on the orchestrator's next check (a few seconds).`);
    });

  program
    .command('telegram-send')
    .description('Send a message or file to the paired Telegram chat through the running bridge')
    .argument('[text...]', 'Message text (or pipe it on stdin)')
    .option('--file <path>', 'Attach a file: images are sent as photos, anything else as a document')
    .option('--state-dir <path>', 'Telegram bridge state directory (default: $SYMPHONY_TELEGRAM_STATE_DIR)')
    .action(async (words: string[], options: { file?: string; stateDir?: string }) => {
      const stateDir = options.stateDir ?? process.env.SYMPHONY_TELEGRAM_STATE_DIR;
      if (!stateDir) throw new Error('Set --state-dir or SYMPHONY_TELEGRAM_STATE_DIR');
      const text = words.length ? words.join(' ') : await readStdin();
      await enqueueOutbox(path.resolve(stateDir), { text, filePath: options.file });
      console.log('Queued for Telegram; the bridge sends it within a few seconds.');
    });

  program
    .command('cos-guard', { hidden: true })
    .description('Claude Code PreToolUse hook used by the chief of staff')
    .action(async () => { await runGuardHook(); });
}
