import type { Issue } from '../domain/issue.js';
import { hasNonQueueableLifecycleLabel } from '../orchestrator/lifecycle.js';
import type { EpicTreeNode } from '../domain/epic.js';
import type { GithubTrackerConfig } from '../workflow/types.js';
import { SymphonyRuntimeError } from '../utils/errors.js';
import { log } from '../utils/log.js';
import type { BuildWatchGithub, CommitCheck, FailedJob, WorkflowRun, WorkflowSummary } from '../buildWatch/buildWatch.js';

/** Repo-wide event pages scanned for ready-for-agent label times before falling back to per-issue events. */
const REPO_EVENT_SCAN_MAX_PAGES = 3;

type GithubLabel = { name?: string } | string;
type GithubUser = { login?: string };
type GithubMilestone = { title?: string };
type GithubCommentPayload = {
  id?: number;
  body?: string | null;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
  user?: GithubUser | null;
};

type GithubReactionPayload = {
  id?: number;
  content?: string;
  created_at?: string;
  user?: GithubUser | null;
};

type GithubPullRequestCommitPayload = {
  sha?: string;
  commit?: {
    committer?: { date?: string } | null;
    author?: { date?: string } | null;
  } | null;
};

type GithubIssuePayload = {
  id?: number;
  node_id?: string;
  number?: number;
  title?: string;
  body?: string | null;
  state?: string;
  labels?: GithubLabel[];
  assignees?: GithubUser[];
  milestone?: GithubMilestone | null;
  html_url?: string;
  repository_url?: string;
  created_at?: string;
  updated_at?: string;
  pull_request?: unknown;
  issue_dependencies_summary?: {
    blocked_by?: number;
    total_blocked_by?: number;
  } | null;
};

type GithubIssueEventPayload = {
  event?: string;
  created_at?: string;
  label?: GithubLabel | null;
  issue?: { number?: number } | null;
};

type GithubPullRequestPayload = {
  number?: number;
  title?: string;
  body?: string | null;
  state?: string;
  draft?: boolean;
  labels?: GithubLabel[];
  html_url?: string;
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null } | null;
  base?: { ref?: string; sha?: string; repo?: { full_name?: string } | null } | null;
  mergeable_state?: string | null;
  merged_at?: string | null;
};

export interface IssueTrackerClient {
  fetchCandidateIssues(): Promise<Issue[]>;
  fetchIssuesByStates(stateNames: string[]): Promise<Issue[]>;
  fetchIssueStatesByIds(issueIds: string[]): Promise<Map<string, string>>;
  fetchIssueByNumber(number: number): Promise<Issue | null>;
  listSubIssues(number: number): Promise<Issue[]>;
  getParentIssue(number: number): Promise<Issue | null>;
}

export interface IssueComment {
  id: number;
  body: string;
  url: string | null;
  author: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface IssueReaction {
  id: number;
  content: string;
  author: string | null;
  created_at: string | null;
}

export interface PullRequestCommit {
  sha: string;
  committed_at: string | null;
}

export interface RepositoryLabel {
  name: string;
}

export interface StatusCommentResult {
  id: number;
  created: boolean;
}

export interface PullRequestRef {
  number: number;
  title: string;
  body: string | null;
  state: string;
  labels: string[];
  is_draft: boolean;
  url: string | null;
  head_ref: string;
  head_sha: string | null;
  base_ref: string;
  base_sha: string | null;
  merge_state_status: string | null;
}

export interface PullRequestCheck {
  name: string;
  status: string;
  conclusion: string | null;
  url: string | null;
}

export interface PullRequestFile {
  path: string;
  additions: number;
  deletions: number;
}

export interface MergePullRequestResult {
  merged: boolean;
  message: string;
  sha: string | null;
}

export interface MergedPullRequestRef {
  number: number;
  head_ref: string;
  base_ref: string;
  merged_at: string;
}

export class GithubRateLimitError extends SymphonyRuntimeError {
  override name = 'GithubRateLimitError';
  readonly resetAtMs: number | null;
  readonly retryAfterMs: number | null;

  constructor(message: string, opts: { resetAtMs?: number | null; retryAfterMs?: number | null } = {}) {
    super(message);
    this.resetAtMs = opts.resetAtMs ?? null;
    this.retryAfterMs = opts.retryAfterMs ?? null;
  }
}

export function isGithubRateLimitError(err: unknown): err is GithubRateLimitError {
  return err instanceof GithubRateLimitError;
}

function normalizeLabelName(label: GithubLabel): string | null {
  if (typeof label === 'string') return label.trim().toLowerCase();
  if (label && typeof label.name === 'string') return label.name.trim().toLowerCase();
  return null;
}

function normalizeLabels(labels: GithubLabel[] | undefined): string[] {
  const out: string[] = [];
  for (const l of labels ?? []) {
    const name = normalizeLabelName(l);
    if (name) out.push(name);
  }
  return out;
}

function derivePriority(labels: string[], priorityLabels: Record<string, number> | null): number | null {
  if (!priorityLabels) return null;
  for (const label of labels) {
    const p = priorityLabels[label];
    if (typeof p === 'number') return p;
  }
  return null;
}

function deriveWorkflowState(labels: string[]): string | null {
  if (labels.includes('symphony-failed')) return 'symphony-failed';
  if (labels.includes('blocked')) return 'blocked';
  if (labels.includes('ready-for-human')) return 'ready-for-human';
  if (labels.includes('needs-info')) return 'needs-info';
  if (labels.includes('agent-running')) return 'agent-running';
  if (labels.includes('interactive')) return 'interactive';
  if (labels.includes('ready-for-agent')) return 'ready-for-agent';
  return null;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-');
}

function deriveBranchName(branchPrefix: string, issueNumber: number | null, title: string): string | null {
  if (!issueNumber) return null;
  const slug = slugify(title).slice(0, 48) || 'issue';
  const prefix = slugify(branchPrefix);
  return [prefix, `${issueNumber}-${slug}`].filter(Boolean).join('-');
}

function ownerRepoFromRepositoryUrl(repositoryUrl: string | undefined): { owner: string; repo: string } | null {
  if (!repositoryUrl) return null;
  const match = /\/repos\/([^/]+)\/([^/]+)$/.exec(repositoryUrl);
  if (!match) return null;
  return { owner: decodeURIComponent(match[1]), repo: decodeURIComponent(match[2]) };
}

function normalizeGithubIssuePayload(owner: string, repo: string, tracker: GithubTrackerConfig, payload: GithubIssuePayload): Issue {
  const payloadRepo = ownerRepoFromRepositoryUrl(payload.repository_url);
  const issueOwner = payloadRepo?.owner ?? owner;
  const issueRepo = payloadRepo?.repo ?? repo;
  const issueId = payload.node_id ?? (payload.id !== undefined ? String(payload.id) : null);
  const number = typeof payload.number === 'number' ? payload.number : null;
  const title = typeof payload.title === 'string' ? payload.title : '';
  const state = typeof payload.state === 'string' ? payload.state : 'unknown';
  const labels = normalizeLabels(payload.labels);

  if (!issueId) throw new SymphonyRuntimeError('GitHub issue payload missing id');
  if (!number) throw new SymphonyRuntimeError(`GitHub issue payload missing number for id ${issueId}`);
  if (!title) throw new SymphonyRuntimeError(`GitHub issue payload missing title for ${issueOwner}/${issueRepo}#${number}`);

  return {
    id: issueId,
    identifier: `${issueOwner}/${issueRepo}#${number}`,
    number,
    title,
    description: payload.body ?? null,
    priority: derivePriority(labels, tracker.priority_labels),
    state,
    workflow_state: deriveWorkflowState(labels),
    branch_name: issueOwner === tracker.owner && issueRepo === tracker.repo ? deriveBranchName(tracker.branch_prefix, number, title) : null,
    url: payload.html_url ?? null,
    labels,
    assignees: (payload.assignees ?? []).map((a) => a.login).filter((v): v is string => typeof v === 'string'),
    milestone: payload.milestone?.title ?? null,
    blocked_by: [],
    pull_requests: [],
    created_at: payload.created_at ?? null,
    updated_at: payload.updated_at ?? null,
    ready_for_agent_labeled_at: null,
  };
}

function normalizePullRequestPayload(payload: GithubPullRequestPayload): PullRequestRef | null {
  if (typeof payload.number !== 'number') return null;
  return {
    number: payload.number,
    title: typeof payload.title === 'string' ? payload.title : '',
    body: typeof payload.body === 'string' ? payload.body : null,
    state: typeof payload.state === 'string' ? payload.state : 'unknown',
    labels: normalizeLabels(payload.labels),
    is_draft: Boolean(payload.draft),
    url: typeof payload.html_url === 'string' ? payload.html_url : null,
    head_ref: typeof payload.head?.ref === 'string' ? payload.head.ref : '',
    head_sha: typeof payload.head?.sha === 'string' ? payload.head.sha : null,
    base_ref: typeof payload.base?.ref === 'string' ? payload.base.ref : 'main',
    base_sha: typeof payload.base?.sha === 'string' ? payload.base.sha : null,
    merge_state_status: typeof payload.mergeable_state === 'string' ? payload.mergeable_state : null,
  };
}

function labelDescription(name: string): string {
  if (name === 'requires-grooming') return 'Captured work awaiting repository-aware grooming before implementation.';
  if (name === 'ready-for-agent') return 'Symphony may claim this issue or PR for autonomous work.';
  if (name === 'agent-running') return 'Symphony has claimed this issue or PR and an agent is running.';
  if (name === 'ready-for-human') return 'Symphony is done; this issue or PR is waiting for a human.';
  if (name === 'needs-info') return 'Symphony paused because it needs input.';
  if (name === 'symphony-failed') return 'Symphony exhausted automated retries because of an operational failure.';
  if (name.startsWith('symphony-review:')) return 'Managed by Symphony PR review workflow.';
  if (name === 'ci-failure') return 'A build or check on the default branch is failing (opened by the Symphony build watcher).';
  return 'Managed by Symphony.';
}

function labelColor(name: string): string {
  if (name === 'requires-grooming') return 'fbca04';
  if (name === 'ready-for-agent') return '0e8a16';
  if (name === 'agent-running') return '1d76db';
  if (name === 'ready-for-human') return 'fbca04';
  if (name === 'needs-info') return 'd93f0b';
  if (name === 'symphony-failed') return 'b60205';
  if (name.startsWith('symphony-review:')) return '5319e7';
  return 'ededed';
}

function isMissingLabelWriteError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /GitHub request failed 422\b/i.test(message) && /label/i.test(message);
}

function isLabelAlreadyExistsError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /GitHub request failed 422\b/i.test(message) && /already_exists|already exists/i.test(message);
}

function parseLinkHeader(linkHeader: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!linkHeader) return map;
  // <url>; rel="next", <url>; rel="last"
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>;\s*rel=\"([^\"]+)\"/.exec(part.trim());
    if (match) map.set(match[2], match[1]);
  }
  return map;
}

export class GithubIssueTrackerClient implements IssueTrackerClient {
  private tracker: GithubTrackerConfig;
  private readyForAgentLabeledAtCache = new Map<string, { updated_at: string | null; ready_for_agent_labeled_at: string | null }>();
  private issueByNumberCache = new Map<string, Promise<GithubIssuePayload | null>>();

  constructor(tracker: GithubTrackerConfig) {
    this.tracker = tracker;
  }

  async findTelegramIntake(marker: string, since: string): Promise<{ number: number; title: string; url: string } | null> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues`, this.tracker.api_base_url);
    url.searchParams.set('state', 'all');
    url.searchParams.set('since', since);
    url.searchParams.set('per_page', '100');
    let found: { number: number; title: string; url: string } | null = null;
    await this.forEachPage<GithubIssuePayload>(url.toString(), page => {
      const issue = page.find(issue => !issue.pull_request && issue.body?.startsWith(`${marker}\n`));
      if (issue) found = this.intakeResult(issue);
      return !found;
    });
    return found;
  }

  async createTelegramIntake(text: string, marker: string, images = ''): Promise<{ number: number; title: string; url: string }> {
    await this.createLabelIfMissing('requires-grooming');
    const title = text.split(/\r?\n/).find(line => line.trim())!.trim().slice(0, 180);
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues`, this.tracker.api_base_url);
    const { data } = await this.fetchJson(url.toString(), { method: 'POST', body: {
      title, body: `${marker}\nCaptured through Telegram. Original request:\n\n${text}${images}`,
      labels: ['requires-grooming'],
    } });
    return this.intakeResult(data as GithubIssuePayload);
  }

  private intakeResult(issue: GithubIssuePayload): { number: number; title: string; url: string } {
    if (!issue || !Number.isSafeInteger(issue.number) || issue.number! <= 0 ||
        typeof issue.title !== 'string' || typeof issue.html_url !== 'string') {
      throw new SymphonyRuntimeError('Invalid GitHub intake response');
    }
    return { number: issue.number!, title: issue.title, url: issue.html_url };
  }

  async fetchGroomingIssues(): Promise<Issue[]> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues`, this.tracker.api_base_url);
    url.searchParams.set('state', 'open');
    url.searchParams.set('labels', 'requires-grooming');
    url.searchParams.set('per_page', String(this.tracker.page_size));
    const raw = await this.fetchAllPages<GithubIssuePayload>(url.toString());
    const issues = await Promise.all(raw.filter(p => !p.pull_request).map(p => this.normalizeIssueWithNativeDependencies(p)));
    return this.sortIssues(issues.filter(issue => issue.labels.includes('requires-grooming') &&
      !hasNonQueueableLifecycleLabel(issue.labels.filter(l => l !== 'requires-grooming')) &&
      !issue.labels.includes('agent-running') && !issue.labels.some(l => this.tracker.ignored_labels.includes(l))));
  }

  async fetchCandidateIssues(): Promise<Issue[]> {
    const state = this.tracker.active_states[0] ?? 'open';
    const labelsParam = this.tracker.required_labels.join(',');
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues`, this.tracker.api_base_url);
    url.searchParams.set('state', state);
    url.searchParams.set('labels', labelsParam);
    url.searchParams.set('per_page', String(this.tracker.page_size));

    const raw = await this.fetchAllPages<GithubIssuePayload>(url.toString());
    const issues = await Promise.all(
      raw
        .filter((p) => (this.tracker.include_pull_requests ? true : p.pull_request === undefined))
        .map((p) => this.normalizeIssueWithNativeDependencies(p)),
    );

    const eligible = await this.filterEligibleIssues(issues);
    await this.enrichReadyForAgentLabeledAt(eligible);
    return this.sortIssues(eligible);
  }

  async fetchCandidatePullRequestIssues(): Promise<Issue[]> {
    const state = this.tracker.active_states[0] ?? 'open';
    const labelsParam = this.tracker.required_labels.join(',');
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues`, this.tracker.api_base_url);
    url.searchParams.set('state', state);
    url.searchParams.set('labels', labelsParam);
    url.searchParams.set('per_page', String(this.tracker.page_size));

    const raw = await this.fetchAllPages<GithubIssuePayload>(url.toString());
    const issues = await Promise.all(
      raw
        .filter((p) => p.pull_request !== undefined)
        .map((p) => this.normalizeIssueWithNativeDependencies(p)),
    );

    const eligible = await this.filterEligibleIssues(issues);
    await this.enrichReadyForAgentLabeledAt(eligible);
    return this.sortIssues(eligible);
  }

  async fetchIssuesByStates(stateNames: string[]): Promise<Issue[]> {
    const issues: Issue[] = [];
    for (const state of stateNames) {
      const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues`, this.tracker.api_base_url);
      url.searchParams.set('state', state);
      url.searchParams.set('per_page', String(this.tracker.page_size));
      const raw = await this.fetchAllPages<GithubIssuePayload>(url.toString());
      for (const p of raw) {
        if (!this.tracker.include_pull_requests && p.pull_request !== undefined) continue;
        issues.push(await this.normalizeIssueWithNativeDependencies(p));
      }
    }
    return issues;
  }

  async fetchIssueStatesByIds(issueIds: string[]): Promise<Map<string, string>> {
    const target = new Set(issueIds);
    const byId = new Map<string, string>();
    for (const id of issueIds) byId.set(id, 'unknown');

    const states = [...new Set([...this.tracker.active_states, ...this.tracker.terminal_states])];
    const issues = await this.fetchIssuesByStates(states);
    for (const issue of issues) {
      if (target.has(issue.id)) byId.set(issue.id, issue.state);
    }

    return byId;
  }

  async fetchIssueByNumber(number: number): Promise<Issue | null> {
    const payload = await this.fetchIssueByNumberInRepo(this.tracker.owner, this.tracker.repo, number);
    if (!payload) return null;
    if (!this.tracker.include_pull_requests && payload.pull_request !== undefined) return null;
    return this.normalizeIssueWithNativeDependencies(payload);
  }

  async fetchIssueOrPullRequestByNumber(number: number): Promise<Issue | null> {
    const payload = await this.fetchIssueByNumberInRepo(this.tracker.owner, this.tracker.repo, number);
    if (!payload) return null;
    return this.normalizeIssueWithNativeDependencies(payload);
  }

  async listSubIssues(number: number): Promise<Issue[]> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues/${number}/sub_issues`, this.tracker.api_base_url);
    url.searchParams.set('per_page', String(this.tracker.page_size));
    const raw = await this.fetchAllPages<GithubIssuePayload>(url.toString());
    return Promise.all(
      raw
        .filter((p) => (this.tracker.include_pull_requests ? true : p.pull_request === undefined))
        .map((p) => this.normalizeIssueWithNativeDependencies(p)),
    );
  }

  async getParentIssue(number: number): Promise<Issue | null> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues/${number}/parent`, this.tracker.api_base_url);
    const { data } = await this.fetchJson(url.toString(), { allowNotFound: true });
    if (data === null) return null;
    if (!data || typeof data !== 'object') throw new SymphonyRuntimeError('Expected GitHub parent issue response to be an object');
    const payload = data as GithubIssuePayload;
    if (!this.tracker.include_pull_requests && payload.pull_request !== undefined) return null;
    return this.normalizeIssueWithNativeDependencies(payload);
  }

  async buildEpicTree(issue: Issue, maxDepth: number): Promise<EpicTreeNode> {
    const visit = async (nodeIssue: Issue, depth: number, seen: Set<string>): Promise<EpicTreeNode> => {
      if (depth >= maxDepth || !nodeIssue.number) return { issue: nodeIssue, children: [] };
      if (seen.has(nodeIssue.identifier)) return { issue: nodeIssue, children: [] };
      const nextSeen = new Set(seen);
      nextSeen.add(nodeIssue.identifier);

      const children = await this.listSubIssues(nodeIssue.number);
      const childNodes = await Promise.all(children.map((child) => visit(child, depth + 1, nextSeen)));
      return { issue: nodeIssue, children: childNodes };
    };

    return visit(issue, 0, new Set());
  }

  async listIssueComments(number: number): Promise<IssueComment[]> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues/${number}/comments`, this.tracker.api_base_url);
    url.searchParams.set('per_page', String(this.tracker.page_size));
    const raw = await this.fetchAllPages(url.toString());
    return raw.map((p) => normalizeGithubCommentPayload(p as GithubCommentPayload));
  }

  async listPullRequestReviewComments(number: number): Promise<IssueComment[]> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/pulls/${number}/comments`, this.tracker.api_base_url);
    url.searchParams.set('per_page', String(this.tracker.page_size));
    const raw = await this.fetchAllPages(url.toString());
    return raw.map((p) => normalizeGithubCommentPayload(p as GithubCommentPayload));
  }

  async listIssueReactions(number: number): Promise<IssueReaction[]> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues/${number}/reactions`, this.tracker.api_base_url);
    url.searchParams.set('per_page', String(this.tracker.page_size));
    const raw = await this.fetchAllPages(url.toString());
    return raw.flatMap((entry) => {
      const reaction = entry as GithubReactionPayload;
      if (typeof reaction.id !== 'number' || typeof reaction.content !== 'string') return [];
      return [{
        id: reaction.id,
        content: reaction.content,
        author: reaction.user?.login ?? null,
        created_at: reaction.created_at ?? null,
      }];
    });
  }

  async listPullRequestCommits(number: number): Promise<PullRequestCommit[]> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/pulls/${number}/commits`, this.tracker.api_base_url);
    url.searchParams.set('per_page', String(this.tracker.page_size));
    const raw = await this.fetchAllPages(url.toString());
    return raw.flatMap((entry) => {
      const commit = entry as GithubPullRequestCommitPayload;
      if (typeof commit.sha !== 'string') return [];
      return [{
        sha: commit.sha,
        committed_at: commit.commit?.committer?.date ?? commit.commit?.author?.date ?? null,
      }];
    });
  }

  async listOpenPullRequests(): Promise<PullRequestRef[]> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/pulls`, this.tracker.api_base_url);
    url.searchParams.set('state', 'open');
    url.searchParams.set('per_page', String(this.tracker.page_size));
    const raw = await this.fetchAllPages(url.toString());
    return raw.map((p) => normalizePullRequestPayload(p as GithubPullRequestPayload)).filter((p): p is PullRequestRef => p !== null);
  }

  async listMergedPullRequests(): Promise<MergedPullRequestRef[]> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/pulls`, this.tracker.api_base_url);
    url.searchParams.set('state', 'closed');
    url.searchParams.set('sort', 'updated');
    url.searchParams.set('direction', 'desc');
    url.searchParams.set('per_page', String(this.tracker.page_size));
    const { data } = await this.fetchJson(url.toString());
    if (!Array.isArray(data)) throw new SymphonyRuntimeError('Expected GitHub closed pull request response to be an array');
    const raw = data as GithubPullRequestPayload[];
    return raw
      .map((payload) => ({
        number: payload.number,
        head_ref: payload.head?.ref,
        base_ref: payload.base?.ref,
        merged_at: payload.merged_at,
      }))
      .filter(
        (pr): pr is MergedPullRequestRef =>
          typeof pr.number === 'number' &&
          typeof pr.head_ref === 'string' &&
          typeof pr.base_ref === 'string' &&
          typeof pr.merged_at === 'string',
      );
  }

  async updatePullRequestBase(number: number, baseRef: string): Promise<PullRequestRef> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/pulls/${number}`, this.tracker.api_base_url);
    const { data } = await this.fetchJson(url.toString(), { method: 'PATCH', body: { base: baseRef } });
    if (!data || typeof data !== 'object') throw new SymphonyRuntimeError('Expected GitHub pull request update response to be an object');
    const pr = normalizePullRequestPayload(data as GithubPullRequestPayload);
    if (!pr) throw new SymphonyRuntimeError('Updated GitHub pull request response is missing a number');
    return pr;
  }

  async fetchPullRequest(number: number): Promise<PullRequestRef | null> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/pulls/${number}`, this.tracker.api_base_url);
    const { data } = await this.fetchJson(url.toString(), { allowNotFound: true });
    if (data === null) return null;
    if (!data || typeof data !== 'object') throw new SymphonyRuntimeError('Expected GitHub pull request response to be an object');
    return normalizePullRequestPayload(data as GithubPullRequestPayload);
  }

  async listPullRequestFiles(number: number): Promise<string[]> {
    return (await this.listPullRequestFileDetails(number)).map((file) => file.path);
  }

  async listPullRequestFileDetails(number: number): Promise<PullRequestFile[]> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/pulls/${number}/files`, this.tracker.api_base_url);
    url.searchParams.set('per_page', String(this.tracker.page_size));
    const raw = await this.fetchAllPages<{ filename?: unknown; additions?: unknown; deletions?: unknown }>(url.toString());
    return raw.flatMap((file) => {
      if (typeof file.filename !== 'string') return [];
      return [{
        path: file.filename,
        additions: typeof file.additions === 'number' ? file.additions : 0,
        deletions: typeof file.deletions === 'number' ? file.deletions : 0,
      }];
    });
  }

  async listPullRequestChecks(headSha: string): Promise<PullRequestCheck[]> {
    const checkRunsUrl = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/commits/${headSha}/check-runs`, this.tracker.api_base_url);
    checkRunsUrl.searchParams.set('per_page', '100');
    const checksResponse = await this.fetchJson(checkRunsUrl.toString());
    if (!checksResponse.data || typeof checksResponse.data !== 'object') {
      throw new SymphonyRuntimeError('Expected GitHub check-runs response to be an object');
    }
    const checkRuns = (checksResponse.data as { check_runs?: unknown }).check_runs;
    if (!Array.isArray(checkRuns)) throw new SymphonyRuntimeError('Expected GitHub check_runs to be an array');
    const checks: PullRequestCheck[] = checkRuns.map((entry) => {
      const check = entry as { name?: unknown; status?: unknown; conclusion?: unknown; html_url?: unknown };
      return {
        name: typeof check.name === 'string' ? check.name : 'unnamed check',
        status: typeof check.status === 'string' ? check.status : 'unknown',
        conclusion: typeof check.conclusion === 'string' ? check.conclusion : null,
        url: typeof check.html_url === 'string' ? check.html_url : null,
      };
    });

    const statusUrl = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/commits/${headSha}/status`, this.tracker.api_base_url);
    const statusResponse = await this.fetchJson(statusUrl.toString());
    if (!statusResponse.data || typeof statusResponse.data !== 'object') {
      throw new SymphonyRuntimeError('Expected GitHub commit status response to be an object');
    }
    const statuses = (statusResponse.data as { statuses?: unknown }).statuses;
    if (!Array.isArray(statuses)) throw new SymphonyRuntimeError('Expected GitHub statuses to be an array');
    for (const entry of statuses) {
      const status = entry as { context?: unknown; state?: unknown; target_url?: unknown };
      const state = typeof status.state === 'string' ? status.state : 'unknown';
      checks.push({
        name: typeof status.context === 'string' ? status.context : 'unnamed status',
        status: state === 'pending' ? 'in_progress' : 'completed',
        conclusion: state === 'pending' ? null : state,
        url: typeof status.target_url === 'string' ? status.target_url : null,
      });
    }
    return checks;
  }

  async mergePullRequest(
    number: number,
    options: { expectedHeadSha: string; method: 'merge' | 'squash' | 'rebase' },
  ): Promise<MergePullRequestResult> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/pulls/${number}/merge`, this.tracker.api_base_url);
    const { data } = await this.fetchJson(url.toString(), {
      method: 'PUT',
      body: { sha: options.expectedHeadSha, merge_method: options.method },
    });
    if (!data || typeof data !== 'object') throw new SymphonyRuntimeError('Expected GitHub merge response to be an object');
    const response = data as { merged?: unknown; message?: unknown; sha?: unknown };
    return {
      merged: response.merged === true,
      message: typeof response.message === 'string' ? response.message : '',
      sha: typeof response.sha === 'string' ? response.sha : null,
    };
  }

  async listLabels(): Promise<RepositoryLabel[]> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/labels`, this.tracker.api_base_url);
    url.searchParams.set('per_page', String(this.tracker.page_size));
    const raw = await this.fetchAllPages(url.toString());
    return raw
      .map((p) => {
        const label = p as { name?: unknown };
        return { name: typeof label.name === 'string' ? label.name.trim().toLowerCase() : '' };
      })
      .filter((label) => label.name.length > 0);
  }

  async createIssueComment(number: number, body: string): Promise<IssueComment> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues/${number}/comments`, this.tracker.api_base_url);
    const { data } = await this.fetchJson(url.toString(), {
      method: 'POST',
      body: { body },
    });
    if (!data || typeof data !== 'object') throw new SymphonyRuntimeError('Expected GitHub comment response to be an object');
    return normalizeGithubCommentPayload(data as GithubCommentPayload);
  }

  async updateIssueComment(commentId: number, body: string): Promise<IssueComment> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues/comments/${commentId}`, this.tracker.api_base_url);
    const { data } = await this.fetchJson(url.toString(), {
      method: 'PATCH',
      body: { body },
    });
    if (!data || typeof data !== 'object') throw new SymphonyRuntimeError('Expected GitHub comment response to be an object');
    return normalizeGithubCommentPayload(data as GithubCommentPayload);
  }

  async upsertStatusComment(number: number, marker: string, body: string, knownCommentId: number | null = null): Promise<StatusCommentResult> {
    if (knownCommentId) {
      try {
        const updated = await this.updateIssueComment(knownCommentId, body);
        return { id: updated.id, created: false };
      } catch {
        // Fall back to marker search. The comment may have been deleted.
      }
    }

    const comments = await this.listIssueComments(number);
    const existing = comments.find((c) => c.body.includes(marker));
    if (existing) {
      const updated = await this.updateIssueComment(existing.id, body);
      return { id: updated.id, created: false };
    }

    const created = await this.createIssueComment(number, body);
    return { id: created.id, created: true };
  }

  async addLabels(number: number, labels: string[]): Promise<void> {
    if (labels.length === 0) return;
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues/${number}/labels`, this.tracker.api_base_url);
    try {
      await this.fetchJson(url.toString(), {
        method: 'POST',
        body: { labels },
      });
    } catch (err) {
      if (!isMissingLabelWriteError(err)) throw err;
      await Promise.all(labels.map((label) => this.createLabelIfMissing(label)));
      await this.fetchJson(url.toString(), {
        method: 'POST',
        body: { labels },
      });
    }
  }

  /** GitHub calls the daily build watcher needs (see src/buildWatch). */
  buildWatch(): BuildWatchGithub {
    const repoPath = `/repos/${this.tracker.owner}/${this.tracker.repo}`;
    const api = (suffix: string) => new URL(`${repoPath}${suffix}`, this.tracker.api_base_url);
    const str = (value: unknown): string | null => typeof value === 'string' ? value : null;
    const object = (data: unknown, what: string): Record<string, unknown> => {
      if (!data || typeof data !== 'object') throw new SymphonyRuntimeError(`Expected GitHub ${what} response to be an object`);
      return data as Record<string, unknown>;
    };
    return {
      repository: `${this.tracker.owner}/${this.tracker.repo}`,
      defaultBranch: async () => {
        const { data } = await this.fetchJson(api('').toString());
        return str(object(data, 'repository').default_branch) ?? 'main';
      },
      branchHead: async (branch) => {
        const { data } = await this.fetchJson(api(`/commits/${encodeURIComponent(branch)}`).toString());
        const commit = object(data, 'commit');
        const sha = str(commit.sha);
        if (!sha) throw new SymphonyRuntimeError(`GitHub returned no commit for ${branch}`);
        const date = str(((commit.commit as Record<string, unknown> | undefined)?.committer as Record<string, unknown> | undefined)?.date);
        return { sha, date };
      },
      listCommitChecks: async (sha) => {
        const checks: CommitCheck[] = [];
        const runsUrl = api(`/commits/${sha}/check-runs`);
        runsUrl.searchParams.set('per_page', '100');
        const runs = object((await this.fetchJson(runsUrl.toString())).data, 'check-runs').check_runs;
        for (const entry of Array.isArray(runs) ? runs as Record<string, unknown>[] : []) {
          const output = (entry.output ?? {}) as Record<string, unknown>;
          const detail = [str(output.title), str(output.summary)].filter(Boolean).join(': ').slice(0, 800) || null;
          checks.push({
            name: str(entry.name) ?? 'unnamed check',
            app: str((entry.app as Record<string, unknown> | undefined)?.slug),
            status: entry.status === 'completed' ? 'completed' : 'pending',
            conclusion: str(entry.conclusion),
            url: str(entry.details_url) ?? str(entry.html_url),
            detail,
            completed_at: str(entry.completed_at),
          });
        }
        const statuses = object((await this.fetchJson(api(`/commits/${sha}/status`).toString())).data, 'commit status').statuses;
        for (const entry of Array.isArray(statuses) ? statuses as Record<string, unknown>[] : []) {
          const state = str(entry.state) ?? 'pending';
          checks.push({
            name: str(entry.context) ?? 'unnamed status', app: null,
            status: state === 'pending' ? 'pending' : 'completed', conclusion: state === 'pending' ? null : state,
            url: str(entry.target_url), detail: str(entry.description), completed_at: str(entry.updated_at),
          });
        }
        return checks;
      },
      listWorkflows: async () => {
        const url = api('/actions/workflows');
        url.searchParams.set('per_page', '100');
        const workflows = object((await this.fetchJson(url.toString())).data, 'workflows').workflows;
        return (Array.isArray(workflows) ? workflows as Record<string, unknown>[] : []).map((entry): WorkflowSummary => ({
          id: Number(entry.id), name: str(entry.name) ?? str(entry.path) ?? 'workflow', path: str(entry.path) ?? '', state: str(entry.state) ?? 'unknown',
        }));
      },
      listWorkflowRuns: async (workflowId, limit) => {
        const url = api(`/actions/workflows/${workflowId}/runs`);
        url.searchParams.set('per_page', String(limit));
        url.searchParams.set('exclude_pull_requests', 'true');
        const runs = object((await this.fetchJson(url.toString())).data, 'workflow runs').workflow_runs;
        return (Array.isArray(runs) ? runs as Record<string, unknown>[] : []).map((entry): WorkflowRun => ({
          id: Number(entry.id), workflow_id: Number(entry.workflow_id), name: str(entry.name) ?? 'workflow', event: str(entry.event) ?? '',
          head_branch: str(entry.head_branch), head_sha: str(entry.head_sha) ?? '', status: str(entry.status) ?? 'unknown',
          conclusion: str(entry.conclusion), run_attempt: Number(entry.run_attempt ?? 1), url: str(entry.html_url) ?? '',
          created_at: str(entry.created_at) ?? new Date(0).toISOString(),
        }));
      },
      listTagNames: async () => {
        const url = api('/tags');
        url.searchParams.set('per_page', '100');
        const { data } = await this.fetchJson(url.toString());
        return (Array.isArray(data) ? data as Record<string, unknown>[] : []).map((tag) => str(tag.name)).filter((name): name is string => !!name);
      },
      rerunFailedJobs: async (runId) => {
        await this.fetchJson(api(`/actions/runs/${runId}/rerun-failed-jobs`).toString(), { method: 'POST', allowNoContent: true });
      },
      failedJobs: async (runId) => {
        const url = api(`/actions/runs/${runId}/jobs`);
        url.searchParams.set('filter', 'latest');
        url.searchParams.set('per_page', '100');
        const jobs = object((await this.fetchJson(url.toString())).data, 'jobs').jobs;
        const failed = (Array.isArray(jobs) ? jobs as Record<string, unknown>[] : []).filter((job) => job.conclusion === 'failure' || job.conclusion === 'timed_out');
        const out: FailedJob[] = [];
        for (const job of failed.slice(0, 5)) {
          const steps = (Array.isArray(job.steps) ? job.steps as Record<string, unknown>[] : [])
            .filter((step) => step.conclusion === 'failure' || step.conclusion === 'timed_out').map((step) => str(step.name) ?? 'step');
          let annotations: string[] = [];
          try {
            const { data } = await this.fetchJson(api(`/check-runs/${Number(job.id)}/annotations`).toString());
            annotations = (Array.isArray(data) ? data as Record<string, unknown>[] : [])
              .map((note) => str(note.message)?.split('\n')[0]?.slice(0, 300) ?? '').filter(Boolean);
          } catch {
            // Annotations are a nice-to-have.
          }
          out.push({ name: str(job.name) ?? 'job', steps, annotations });
        }
        return out;
      },
      listOpenIssuesWithLabel: async (label) => {
        const url = api('/issues');
        url.searchParams.set('state', 'open');
        url.searchParams.set('labels', label);
        url.searchParams.set('per_page', '100');
        const issues = await this.fetchAllPages<GithubIssuePayload>(url.toString());
        return issues.filter((issue) => !issue.pull_request && typeof issue.number === 'number').map((issue) => ({
          number: issue.number!, title: issue.title ?? '', body: issue.body ?? '', url: issue.html_url ?? '',
          labels: (issue.labels ?? []).map((label) => (typeof label === 'string' ? label : label?.name ?? '').trim().toLowerCase()).filter(Boolean),
          created_at: issue.created_at ?? null,
        }));
      },
      createIssue: async (title, body, labels) => {
        const { data } = await this.fetchJson(api('/issues').toString(), { method: 'POST', body: { title, body, labels } });
        const issue = this.intakeResult(data as GithubIssuePayload);
        return { number: issue.number, url: issue.url };
      },
      commentOnIssue: async (number, body) => {
        await this.createIssueComment(number, body);
      },
      closeIssue: async (number) => {
        await this.fetchJson(api(`/issues/${number}`).toString(), { method: 'PATCH', body: { state: 'closed', state_reason: 'completed' } });
      },
      ensureLabels: async (labels) => {
        for (const label of labels) await this.createLabelIfMissing(label);
      },
    };
  }

  async createLabelIfMissing(name: string): Promise<void> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/labels`, this.tracker.api_base_url);
    try {
      await this.fetchJson(url.toString(), {
        method: 'POST',
        body: {
          name,
          color: labelColor(name),
          description: labelDescription(name),
        },
      });
    } catch (err) {
      if (isLabelAlreadyExistsError(err)) return;
      throw err;
    }
  }

  async removeLabel(number: number, label: string): Promise<void> {
    const encodedLabel = encodeURIComponent(label);
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues/${number}/labels/${encodedLabel}`, this.tracker.api_base_url);
    await this.fetchJson(url.toString(), {
      method: 'DELETE',
      allowNotFound: true,
      allowNoContent: true,
    });
  }

  async transitionLabels(number: number, opts: { add?: string[]; remove?: string[] }): Promise<void> {
    await this.addLabels(number, opts.add ?? []);
    for (const label of opts.remove ?? []) {
      await this.removeLabel(number, label);
    }
  }

  private async filterEligibleIssues(issues: Issue[]): Promise<Issue[]> {
    const required = new Set(this.tracker.required_labels);
    const ignored = new Set(this.tracker.ignored_labels);
    const anyRequired = this.tracker.any_required_labels ? new Set(this.tracker.any_required_labels.map((l) => l.trim().toLowerCase())) : null;

    const filtered: Issue[] = [];
    for (const issue of issues) {
      if (hasNonQueueableLifecycleLabel(issue.labels)) continue;
      const labels = new Set(issue.labels);
      let hasAllRequired = true;
      for (const r of required) {
        if (!labels.has(r)) {
          hasAllRequired = false;
          break;
        }
      }
      if (!hasAllRequired) continue;

      if (anyRequired) {
        let hasAny = false;
        for (const r of anyRequired) {
          if (labels.has(r)) {
            hasAny = true;
            break;
          }
        }
        if (!hasAny) continue;
      }

      let hasIgnored = false;
      for (const i of ignored) {
        if (labels.has(i)) {
          hasIgnored = true;
          break;
        }
      }
      if (hasIgnored) continue;

      if (!this.tracker.active_states.includes(issue.state)) continue;
      if (this.tracker.terminal_states.includes(issue.state)) continue;

      const blockersOk = this.areBlockersResolved(issue);
      if (!blockersOk) continue;

      filtered.push(issue);
    }
    return filtered;
  }

  private areBlockersResolved(issue: Issue): boolean {
    return issue.blocked_by.every((blocker) => {
      if (!blocker.identifier || !blocker.state) return false;
      return this.tracker.terminal_states.includes(blocker.state.trim().toLowerCase());
    });
  }

  private async normalizeIssueWithNativeDependencies(payload: GithubIssuePayload): Promise<Issue> {
    const issue = normalizeGithubIssuePayload(this.tracker.owner, this.tracker.repo, this.tracker, payload);
    const openDependencyCount = payload.issue_dependencies_summary?.blocked_by;
    if (typeof openDependencyCount !== 'number' || openDependencyCount <= 0) return issue;
    if (!issue.number) throw new SymphonyRuntimeError(`GitHub issue ${issue.identifier} is missing its issue number`);
    const issueRepo = ownerRepoFromRepositoryUrl(payload.repository_url) ?? {
      owner: this.tracker.owner,
      repo: this.tracker.repo,
    };

    const url = new URL(
      `/repos/${issueRepo.owner}/${issueRepo.repo}/issues/${issue.number}/dependencies/blocked_by`,
      this.tracker.api_base_url,
    );
    url.searchParams.set('per_page', String(this.tracker.page_size));
    const rawBlockers = await this.fetchAllPages<GithubIssuePayload>(url.toString());
    issue.blocked_by = rawBlockers.map((blocker) => {
      const blockerRepo = ownerRepoFromRepositoryUrl(blocker.repository_url);
      const blockerId = blocker.node_id ?? (blocker.id !== undefined ? String(blocker.id) : null);
      const blockerNumber = typeof blocker.number === 'number' ? blocker.number : null;
      const blockerState = typeof blocker.state === 'string' ? blocker.state.trim().toLowerCase() : null;
      if (!blockerRepo || !blockerId || !blockerNumber || !blockerState) {
        throw new SymphonyRuntimeError(`GitHub returned an invalid native dependency for ${issue.identifier}`);
      }
      return {
        id: blockerId,
        identifier: `${blockerRepo.owner}/${blockerRepo.repo}#${blockerNumber}`,
        state: blockerState,
      };
    });
    if (issue.blocked_by.length === 0) {
      throw new SymphonyRuntimeError(
        `GitHub reported ${openDependencyCount} open native dependencies for ${issue.identifier}, but returned none`,
      );
    }
    return issue;
  }

  private async enrichReadyForAgentLabeledAt(issues: Issue[]): Promise<void> {
    if (this.tracker.candidate_order !== 'ready_for_agent_labeled_at') return;
    const unresolved = new Map<number, Issue>();
    for (const issue of issues) {
      const cached = this.readyForAgentLabeledAtCache.get(issue.id);
      if (cached && cached.updated_at === issue.updated_at) {
        issue.ready_for_agent_labeled_at = cached.ready_for_agent_labeled_at;
        continue;
      }
      issue.ready_for_agent_labeled_at = null;
      if (issue.number) unresolved.set(issue.number, issue);
    }

    if (unresolved.size === 0) return;

    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues/events`, this.tracker.api_base_url);
    url.searchParams.set('per_page', '100');

    // The repo-wide feed is newest first, so recently labeled candidates resolve in the first
    // page or two. An issue labeled long ago would need dozens of pages (50+ on busy repos), so
    // after a few pages the rest are looked up one issue at a time.
    let pages = 0;
    await this.forEachPage<GithubIssueEventPayload>(url.toString(), async (page) => {
      pages += 1;
      for (const event of page) {
        const labelName = event.label ? normalizeLabelName(event.label) : null;
        if (labelName !== 'ready-for-agent') continue;

        const issueNumber = event.issue?.number;
        if (typeof issueNumber !== 'number') continue;

        const issue = unresolved.get(issueNumber);
        if (!issue) continue;

        issue.ready_for_agent_labeled_at = event.event === 'labeled' ? (event.created_at ?? null) : null;
        this.readyForAgentLabeledAtCache.set(issue.id, {
          updated_at: issue.updated_at,
          ready_for_agent_labeled_at: issue.ready_for_agent_labeled_at,
        });
        unresolved.delete(issueNumber);
      }

      return unresolved.size > 0 && pages < REPO_EVENT_SCAN_MAX_PAGES;
    });

    for (const [issueNumber, issue] of [...unresolved]) {
      const labeledAt = await this.readyForAgentLabeledAtFromIssueEvents(issueNumber);
      if (labeledAt === undefined) continue;
      issue.ready_for_agent_labeled_at = labeledAt;
      this.readyForAgentLabeledAtCache.set(issue.id, { updated_at: issue.updated_at, ready_for_agent_labeled_at: labeledAt });
      unresolved.delete(issueNumber);
    }

    for (const issue of unresolved.values()) {
      this.readyForAgentLabeledAtCache.set(issue.id, {
        updated_at: issue.updated_at,
        ready_for_agent_labeled_at: null,
      });
      if (issue.labels.includes('ready-for-agent')) {
        log('warn', 'ready_for_agent_label_timestamp_missing', {
          event: 'ready_for_agent_label_timestamp_missing',
          issue_identifier: issue.identifier,
          issue_number: issue.number,
        });
      }
    }
  }

  /** Latest ready-for-agent label state from one issue's events (oldest first); undefined when it was never labeled. */
  private async readyForAgentLabeledAtFromIssueEvents(issueNumber: number): Promise<string | null | undefined> {
    const url = new URL(`/repos/${this.tracker.owner}/${this.tracker.repo}/issues/${issueNumber}/events`, this.tracker.api_base_url);
    url.searchParams.set('per_page', '100');
    let latest: string | null | undefined;
    await this.forEachPage<GithubIssueEventPayload>(url.toString(), (page) => {
      for (const event of page) {
        if (!event.label || normalizeLabelName(event.label) !== 'ready-for-agent') continue;
        if (event.event === 'labeled') latest = event.created_at ?? null;
        else if (event.event === 'unlabeled') latest = null;
      }
      return true;
    });
    return latest;
  }

  private compareByPriorityThenCreatedAt(a: Issue, b: Issue): number {
    const pa = a.priority ?? Number.POSITIVE_INFINITY;
    const pb = b.priority ?? Number.POSITIVE_INFINITY;
    if (pa !== pb) return pa - pb;
    const ca = a.created_at ?? '';
    const cb = b.created_at ?? '';
    if (ca !== cb) return ca.localeCompare(cb);
    const na = a.number ?? Number.POSITIVE_INFINITY;
    const nb = b.number ?? Number.POSITIVE_INFINITY;
    return na - nb;
  }

  private compareByCreatedAt(a: Issue, b: Issue): number {
    const ca = a.created_at ?? '';
    const cb = b.created_at ?? '';
    if (ca !== cb) return ca.localeCompare(cb);
    const na = a.number ?? Number.POSITIVE_INFINITY;
    const nb = b.number ?? Number.POSITIVE_INFINITY;
    return na - nb;
  }

  private sortIssues(issues: Issue[]): Issue[] {
    return [...issues].sort((a, b) => {
      if (this.tracker.candidate_order === 'ready_for_agent_labeled_at') {
        const ta = a.ready_for_agent_labeled_at;
        const tb = b.ready_for_agent_labeled_at;
        if (ta && tb && ta !== tb) return ta.localeCompare(tb);
        if (ta && !tb) return -1;
        if (!ta && tb) return 1;
        return this.compareByCreatedAt(a, b);
      }
      return this.compareByPriorityThenCreatedAt(a, b);
    });
  }

  private async fetchAllPages<T>(urlString: string): Promise<T[]> {
    const out: T[] = [];
    let nextUrl: string | null = urlString;

    while (nextUrl) {
      const { data, link } = await this.fetchJson(nextUrl);
      if (!Array.isArray(data)) throw new SymphonyRuntimeError('Expected GitHub list response to be an array');
      out.push(...(data as T[]));
      const links = parseLinkHeader(link);
      nextUrl = links.get('next') ?? null;
    }

    return out;
  }

  private async forEachPage<T>(urlString: string, visitor: (page: T[]) => Promise<boolean> | boolean): Promise<void> {
    let nextUrl: string | null = urlString;
    while (nextUrl) {
      const { data, link } = await this.fetchJson(nextUrl);
      if (!Array.isArray(data)) throw new SymphonyRuntimeError('Expected GitHub list response to be an array');
      const shouldContinue = await visitor(data as T[]);
      if (!shouldContinue) return;
      const links = parseLinkHeader(link);
      nextUrl = links.get('next') ?? null;
    }
  }

  private async fetchIssueByNumberInRepo(owner: string, repo: string, number: number): Promise<GithubIssuePayload | null> {
    const key = `${owner}/${repo}#${number}`;
    const cached = this.issueByNumberCache.get(key);
    if (cached) return cached;

    const promise = (async () => {
      const url = new URL(`/repos/${owner}/${repo}/issues/${number}`, this.tracker.api_base_url);
      const { data } = await this.fetchJson(url.toString(), { allowNotFound: true });
      if (data === null) return null;
      if (!data || typeof data !== 'object') throw new SymphonyRuntimeError('Expected GitHub issue response to be an object');
      return data as GithubIssuePayload;
    })();
    this.issueByNumberCache.set(key, promise);
    try {
      return await promise;
    } catch (err) {
      this.issueByNumberCache.delete(key);
      throw err;
    }
  }

  private async fetchJson(
    url: string,
    opts: { allowNotFound?: boolean; allowNoContent?: boolean; method?: string; body?: unknown } = {},
  ): Promise<{ data: unknown; link: string | null }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.tracker.request_timeout_ms);

    try {
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2026-03-10',
        'User-Agent': 'symphony-mvp',
      };
      let body: string | undefined;
      if (opts.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(opts.body);
      }
      if (this.tracker.token) headers.Authorization = `Bearer ${this.tracker.token}`;

      const res = await fetch(url, { headers, signal: controller.signal, method: opts.method ?? 'GET', body });
      if (opts.allowNotFound && res.status === 404) return { data: null, link: null };
      if (opts.allowNoContent && res.status === 204) return { data: null, link: null };
      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        if (isRateLimitResponse(res, bodyText)) {
          throw new GithubRateLimitError(`GitHub request rate limited ${res.status} ${res.statusText}: ${bodyText.slice(0, 300)}`, {
            resetAtMs: parseRateLimitResetMs(res.headers.get('x-ratelimit-reset')),
            retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after')),
          });
        }
        throw new SymphonyRuntimeError(`GitHub request failed ${res.status} ${res.statusText}: ${bodyText.slice(0, 300)}`);
      }
      const link = res.headers.get('link');
      if (res.status === 204) return { data: null, link };
      const text = await res.text();
      const data = text ? (JSON.parse(text) as unknown) : null;
      return { data, link };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new SymphonyRuntimeError(`GitHub request timed out after ${this.tracker.request_timeout_ms}ms: ${url}`);
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }
}

function isRateLimitResponse(res: Response, bodyText: string): boolean {
  if (res.status === 429) return true;
  if (res.status !== 403) return false;
  const remaining = res.headers.get('x-ratelimit-remaining');
  if (remaining === '0') return true;
  return /rate limit exceeded|secondary rate limit|abuse detection/i.test(bodyText);
}

function parseRateLimitResetMs(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return seconds * 1000;
}

function parseRetryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const dateMs = Date.parse(value);
  if (!Number.isFinite(dateMs)) return null;
  return Math.max(0, dateMs - Date.now());
}

function normalizeGithubCommentPayload(payload: GithubCommentPayload): IssueComment {
  const id = payload.id;
  if (typeof id !== 'number') throw new SymphonyRuntimeError('GitHub comment payload missing id');
  return {
    id,
    body: payload.body ?? '',
    url: payload.html_url ?? null,
    author: payload.user?.login ?? null,
    created_at: payload.created_at ?? null,
    updated_at: payload.updated_at ?? null,
  };
}
