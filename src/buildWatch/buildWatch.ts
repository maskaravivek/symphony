import fs from 'node:fs/promises';
import path from 'node:path';

import type { RaiseAttentionInput } from '../attention/attention.js';

/**
 * The build watcher checks a repository's default branch once a day: every check and commit status on the latest
 * commit (Cloudflare Pages/Workers, Railway, anything that reports to GitHub) and the latest run of every GitHub
 * Actions workflow (including release workflows that run on tags). A failed CI run (push or schedule, not a
 * release, publish or deploy) is rerun once to filter out flakes. A real failure becomes one ready-for-agent issue per check, so the normal pipeline fixes it; account
 * problems no code can fix (billing, locked accounts) go to the user as attention items instead. Issues close and
 * attention items resolve once the check passes again.
 */

export interface BuildWatchConfig {
  enabled: boolean;
  interval_ms: number;
  /** Branch to watch; defaults to the repository's default branch. */
  branch: string | null;
  /** Priority label for new issues; defaults to the second-highest tracker priority label. */
  priority_label: string | null;
  /** Workflow or check names (or workflow paths) to skip, matched case-insensitively. */
  ignore: string[];
}

export const BUILD_WATCH_DEFAULTS: BuildWatchConfig = { enabled: false, interval_ms: 86_400_000, branch: null, priority_label: null, ignore: [] };
export const BUILD_WATCH_LABEL = 'ci-failure';
/** How soon to look again while a rerun or build is still running. */
export const BUILD_WATCH_RECHECK_MS = 30 * 60_000;
const RERUN_MAX_AGE_MS = 25 * 86_400_000;
const FAILED = new Set(['failure', 'timed_out', 'startup_failure', 'error']);
const RERUNNABLE = new Set(['failure', 'timed_out']);
const PR_EVENTS = new Set(['pull_request', 'pull_request_target', 'merge_group', 'dynamic']);
/** Only ordinary CI is rerun automatically; rerunning a release, publish or deploy could ship twice, so an agent decides. */
const RERUN_EVENTS = new Set(['push', 'schedule']);
const SHIPS = /release|publish|deploy|upload|submit/i;
const ACCOUNT_PROBLEM = /account is locked|billing|spending limit|payment (method|required|failed)|exceeded (your|the) .*(minutes|quota)|insufficient (credits|funds)/i;

export interface CommitCheck {
  name: string;
  /** github-actions check runs are skipped: workflows are checked through their runs. */
  app: string | null;
  status: 'completed' | 'pending';
  conclusion: string | null;
  url: string | null;
  detail: string | null;
  completed_at: string | null;
}

export interface WorkflowSummary { id: number; name: string; path: string; state: string }

export interface WorkflowRun {
  id: number;
  workflow_id: number;
  name: string;
  event: string;
  head_branch: string | null;
  head_sha: string;
  status: string;
  conclusion: string | null;
  run_attempt: number;
  url: string;
  created_at: string;
}

export interface FailedJob { name: string; steps: string[]; annotations: string[] }

export interface WatchIssue { number: number; title: string; body: string; url: string; labels?: string[]; created_at?: string | null }

export interface BuildWatchGithub {
  readonly repository: string;
  defaultBranch(): Promise<string>;
  branchHead(branch: string): Promise<{ sha: string; date: string | null }>;
  listCommitChecks(sha: string): Promise<CommitCheck[]>;
  listWorkflows(): Promise<WorkflowSummary[]>;
  listWorkflowRuns(workflowId: number, limit: number): Promise<WorkflowRun[]>;
  listTagNames(): Promise<string[]>;
  rerunFailedJobs(runId: number): Promise<void>;
  failedJobs(runId: number): Promise<FailedJob[]>;
  listOpenIssuesWithLabel(label: string): Promise<WatchIssue[]>;
  createIssue(title: string, body: string, labels: string[]): Promise<{ number: number; url: string }>;
  commentOnIssue(number: number, body: string): Promise<void>;
  closeIssue(number: number): Promise<void>;
  ensureLabels(labels: string[]): Promise<void>;
}

export interface BuildWatchState {
  next_check_at: string | null;
  last_check_at: string | null;
  /** Per failing key, the run or commit last reported, so a still-failing check is commented on only when it changes. */
  reported: Record<string, string>;
}

export interface Failure {
  key: string;
  kind: 'workflow' | 'check';
  name: string;
  url: string | null;
  ref: string;
  sha: string;
  /** Identifies this particular failure (run id and attempt, or commit), to avoid repeating comments. */
  identity: string;
  conclusion: string;
  run_id: number | null;
  attempt: number | null;
  details: string[];
}

export interface BuildWatchResult {
  failures: Failure[];
  passing: string[];
  reruns: number;
  pending: number;
  created: number[];
  commented: number[];
  closed: number[];
  attention: string[];
  next_check_at: string;
}

export interface BuildWatchOptions {
  github: BuildWatchGithub;
  config: BuildWatchConfig;
  repoId: string;
  /** Labels every new issue gets so Symphony picks it up (the tracker's required labels). */
  queueLabels: string[];
  priorityLabel: string | null;
  state: BuildWatchState;
  now?: Date;
  raiseAttention?: (input: RaiseAttentionInput) => Promise<void>;
  resolveAttention?: (key: string, resolution: string) => Promise<void>;
}

export const buildWatchStatePath = (workspaceRoot: string) => path.join(workspaceRoot, '.symphony', 'build-watch.json');

export async function readBuildWatchState(file: string): Promise<BuildWatchState> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<BuildWatchState>;
    return { next_check_at: parsed.next_check_at ?? null, last_check_at: parsed.last_check_at ?? null, reported: parsed.reported ?? {} };
  } catch {
    return { next_check_at: null, last_check_at: null, reported: {} };
  }
}

export async function writeBuildWatchState(file: string, state: BuildWatchState): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`);
  await fs.rename(temp, file);
}

export function buildWatchDue(config: BuildWatchConfig, state: BuildWatchState, now = new Date()): boolean {
  if (!config.enabled) return false;
  return !state.next_check_at || Date.parse(state.next_check_at) <= now.getTime();
}

/** The second-highest priority label (p1 / "priority: high"), or the only one there is. */
export function defaultPriorityLabel(priorityLabels: Record<string, number> | null): string | null {
  if (!priorityLabels) return null;
  const ranked = Object.entries(priorityLabels).sort((a, b) => a[1] - b[1]).map(([name]) => name);
  return ranked[1] ?? ranked[0] ?? null;
}

const MARKER = /<!-- symphony-build-watch key=(.+?) -->/;
export const issueKey = (body: string): string | null => MARKER.exec(body)?.[1] ?? null;
export const attentionKeyFor = (repoId: string, key: string) => `failure:build:${repoId}:${key}`;

function ignored(config: BuildWatchConfig, ...names: string[]): boolean {
  const wanted = config.ignore.map((name) => name.toLowerCase());
  return names.some((name) => wanted.includes(name.toLowerCase()));
}

export async function runBuildWatch(options: BuildWatchOptions): Promise<BuildWatchResult> {
  const { github, config, repoId, state } = options;
  const now = options.now ?? new Date();
  const branch = config.branch ?? await github.defaultBranch();
  const head = await github.branchHead(branch);
  const failures: Failure[] = [];
  const passing: string[] = [];
  let reruns = 0;
  let pending = 0;

  // Checks and statuses on the latest commit: Cloudflare, Railway and anything else that reports to GitHub.
  const latestByName = new Map<string, CommitCheck>();
  for (const check of await github.listCommitChecks(head.sha)) {
    if (check.app === 'github-actions' || ignored(config, check.name)) continue;
    const previous = latestByName.get(check.name);
    if (!previous || (check.completed_at ?? '') > (previous.completed_at ?? '')) latestByName.set(check.name, check);
  }
  for (const check of latestByName.values()) {
    const key = `check:${check.name}`;
    if (check.status === 'pending') pending += 1;
    else if (check.conclusion && FAILED.has(check.conclusion)) {
      failures.push({
        key, kind: 'check', name: check.name, url: check.url, ref: branch, sha: head.sha, identity: head.sha,
        conclusion: check.conclusion, run_id: null, attempt: null, details: check.detail ? [check.detail] : [],
      });
    } else if (check.conclusion === 'success') passing.push(key);
  }

  // The latest run of every workflow on the branch, or on a tag (release workflows).
  const workflows = (await github.listWorkflows()).filter((workflow) => workflow.state === 'active' && !workflow.path.startsWith('dynamic/') &&
    !ignored(config, workflow.name, workflow.path));
  const tags = workflows.length ? new Set(await github.listTagNames()) : new Set<string>();
  for (const workflow of workflows) {
    const runs = await github.listWorkflowRuns(workflow.id, 20);
    const run = runs.find((candidate) => !PR_EVENTS.has(candidate.event) && candidate.head_branch !== null &&
      (candidate.head_branch === branch || tags.has(candidate.head_branch)));
    if (!run) continue;
    const key = `workflow:${workflow.path}`;
    if (run.status !== 'completed') {
      pending += 1;
      continue;
    }
    if (!run.conclusion || !FAILED.has(run.conclusion)) {
      if (run.conclusion === 'success') passing.push(key);
      continue;
    }
    const fresh = now.getTime() - Date.parse(run.created_at) < RERUN_MAX_AGE_MS;
    const ordinaryCi = RERUN_EVENTS.has(run.event) && run.head_branch === branch && !SHIPS.test(`${workflow.name} ${workflow.path}`);
    if (run.run_attempt === 1 && RERUNNABLE.has(run.conclusion) && fresh && ordinaryCi) {
      try {
        await github.rerunFailedJobs(run.id);
        reruns += 1;
        pending += 1;
        continue;
      } catch {
        // Can't rerun (permissions, expired logs): report the failure as it is.
      }
    }
    const jobs = await github.failedJobs(run.id).catch(() => []);
    const details = jobs.slice(0, 5).flatMap((job) => [
      `Failed job: ${job.name}${job.steps.length ? ` › ${job.steps.join(', ')}` : ''}`,
      ...job.annotations.slice(0, 5).map((annotation) => `  ${annotation}`),
    ]);
    failures.push({
      key, kind: 'workflow', name: workflow.name, url: run.url, ref: run.head_branch ?? branch, sha: run.head_sha,
      identity: `${run.id}#${run.run_attempt}`, conclusion: run.conclusion, run_id: run.id, attempt: run.run_attempt, details,
    });
  }

  const result: BuildWatchResult = {
    failures, passing, reruns, pending, created: [], commented: [], closed: [], attention: [], next_check_at: '',
  };
  const openIssues = new Map<string, WatchIssue>();
  for (const issue of await github.listOpenIssuesWithLabel(BUILD_WATCH_LABEL)) {
    const key = issueKey(issue.body);
    if (key) openIssues.set(key, issue);
  }
  const labels = [...new Set([BUILD_WATCH_LABEL, ...options.queueLabels, ...(options.priorityLabel ? [options.priorityLabel] : [])])];
  let labelsReady = false;

  for (const failure of failures) {
    const text = [failure.name, ...failure.details].join('\n');
    if (ACCOUNT_PROBLEM.test(text)) {
      const attentionKey = attentionKeyFor(repoId, failure.key);
      await options.raiseAttention?.({
        key: attentionKey, kind: 'failure', topic: failure.key,
        summary: `${failure.name} is failing in ${github.repository} because of an account problem`,
        action: `${failure.details.find((line) => ACCOUNT_PROBLEM.test(line))?.trim() ?? 'Check the account linked to this build.'} Details: ${failure.url ?? failure.name}`,
        source: { type: 'system', repo_id: repoId, ref: failure.key, url: failure.url },
      });
      result.attention.push(attentionKey);
      continue;
    }
    const existing = openIssues.get(failure.key);
    if (existing) {
      if (state.reported[failure.key] !== failure.identity) {
        await github.commentOnIssue(existing.number, `Still failing on ${failure.ref} (${failure.conclusion}): ${failure.url ?? failure.sha}${failure.details.length ? `\n\n${failure.details.join('\n')}` : ''}`);
        result.commented.push(existing.number);
      }
    } else {
      if (!labelsReady) {
        await github.ensureLabels(labels);
        labelsReady = true;
      }
      const created = await github.createIssue(issueTitle(failure, branch), issueBody(failure, github.repository, branch), labels);
      result.created.push(created.number);
    }
    state.reported[failure.key] = failure.identity;
  }

  const failingKeys = new Set(failures.map((failure) => failure.key));
  for (const key of passing) {
    if (failingKeys.has(key)) continue;
    delete state.reported[key];
    await options.resolveAttention?.(attentionKeyFor(repoId, key), 'the build passes again');
    const issue = openIssues.get(key);
    if (!issue) continue;
    await github.commentOnIssue(issue.number, `This now passes on ${branch}, so Symphony's build watcher is closing the issue.`);
    await github.closeIssue(issue.number);
    result.closed.push(issue.number);
  }

  result.next_check_at = new Date(now.getTime() + (pending > 0 ? Math.min(BUILD_WATCH_RECHECK_MS, config.interval_ms) : config.interval_ms)).toISOString();
  state.next_check_at = result.next_check_at;
  state.last_check_at = now.toISOString();
  return result;
}

function issueTitle(failure: Failure, branch: string): string {
  return failure.ref === branch ? `CI: ${failure.name} is failing on ${branch}` : `CI: ${failure.name} is failing (${failure.ref})`;
}

function issueBody(failure: Failure, repository: string, branch: string): string {
  const where = failure.ref === branch ? `\`${branch}\` at ${failure.sha.slice(0, 10)}` : `\`${failure.ref}\` (${failure.sha.slice(0, 10)})`;
  const howToRead = failure.kind === 'workflow' && failure.run_id
    ? `Read the logs with \`gh run view ${failure.run_id} -R ${repository} --log-failed\`.`
    : `Open the details link. For Cloudflare Pages or Workers builds, \`wrangler\` is logged in on this Mac (for example \`wrangler pages deployment list --project-name <project>\`).`;
  return [
    `<!-- symphony-build-watch key=${failure.key} -->`,
    `Symphony's daily build watcher found **${failure.name}** failing on ${where}.`,
    '',
    `- Result: ${failure.conclusion}${failure.attempt && failure.attempt > 1 ? ` (still failing after a rerun, attempt ${failure.attempt})` : ''}`,
    `- Details: ${failure.url ?? 'no link reported'}`,
    ...(failure.details.length ? ['', '```text', ...failure.details, '```'] : []),
    '',
    '## What to do',
    `${howToRead} Find the cause and fix it in a pull request, then confirm the build passes.`,
    'If code can\'t fix it (an expired secret or token, store or Cloudflare credentials, billing, account access), pause with a needs-info question that says exactly what the user must do.',
    'If it was a one-off infrastructure failure, rerun it, confirm it passes, and say so.',
    '',
    `This issue closes on its own once the check passes on \`${branch}\` again.`,
  ].join('\n');
}
