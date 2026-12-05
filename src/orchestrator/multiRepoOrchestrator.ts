import { attentionDirFor } from '../attention/attention.js';
import { loadServerConfigFromFile } from '../server/loadServerConfig.js';
import type { ServerConfig, ServerRepoConfig } from '../server/types.js';
import { log } from '../utils/log.js';
import { sleepUnlessWoken } from '../jobs/jobs.js';
import { Orchestrator } from './orchestrator.js';
import { RepositorySync } from '../server/repositorySync.js';

interface RuntimeEntry {
  repo: ServerRepoConfig;
  orchestrator: Orchestrator;
}

export class MultiRepoOrchestrator {
  private configPath: string;
  private lastGoodConfig: ServerConfig | null = null;
  private runtimes = new Map<string, RuntimeEntry>();
  private stopped = false;
  private repositorySync: RepositorySync;

  constructor(options: { configPath: string }) {
    this.configPath = options.configPath;
    this.repositorySync = new RepositorySync(options.configPath);
  }

  stop(): void {
    this.stopped = true;
  }

  async shutdown(reason = 'shutdown'): Promise<void> {
    this.stopped = true;
    const runtimes = [...this.runtimes.values()];
    await Promise.allSettled(runtimes.map((r) => r.orchestrator.shutdown(reason)));
    this.runtimes.clear();
  }

  async waitForPreparations(): Promise<void> {
    await Promise.all([...this.runtimes.values()].map(entry => entry.orchestrator.waitForPreparations()));
  }

  async runForever(): Promise<void> {
    while (!this.stopped) {
      await this.tickOnce().catch((err) => {
        log('error', 'multi_repo_tick_failed', {
          event: 'multi_repo_tick_failed',
          error: err instanceof Error ? err.message : String(err),
        });
      });
      const interval = this.lastGoodConfig?.polling.interval_ms ?? 30_000;
      await sleepUnlessWoken(interval, () => [...this.runtimes.values()]
        .map((entry) => entry.orchestrator.workspaceRoot()).filter((root): root is string => root !== null), () => this.stopped);
    }
  }

  async tickOnce(): Promise<void> {
    const config = await this.loadConfigSafe();
    if (!config) return;

    await this.reconcileRuntimes(config);
    await this.repositorySync.run(config, new Set([...this.runtimes]
      .filter(([, entry]) => entry.orchestrator.getRunningCount() > 0)
      .map(([id]) => id)));

    for (const entry of this.runtimes.values()) {
      const globalSlots = this.getGlobalAvailableSlots(config);
      await entry.orchestrator.tickOnce({ maxNewDispatches: globalSlots }).catch((err) => {
        log('error', 'repo_tick_failed', {
          event: 'repo_tick_failed',
          repo_id: entry.repo.id,
          workflow_path: entry.repo.workflow,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  private async loadConfigSafe(): Promise<ServerConfig | null> {
    try {
      const config = await loadServerConfigFromFile(this.configPath);
      this.lastGoodConfig = config;
      return config;
    } catch (err) {
      log('error', 'server_config_load_failed', {
        event: 'server_config_load_failed',
        config_path: this.configPath,
        error: err instanceof Error ? err.message : String(err),
      });
      return this.lastGoodConfig;
    }
  }

  private async reconcileRuntimes(config: ServerConfig): Promise<void> {
    const enabledRepos = config.repos.filter((r) => r.enabled);
    const enabledIds = new Set(enabledRepos.map((r) => r.id));

    for (const [id, entry] of this.runtimes) {
      const nextRepo = enabledRepos.find((r) => r.id === id);
      const changed = nextRepo && nextRepo.workflow !== entry.repo.workflow;

      if (!enabledIds.has(id) || changed) {
        await entry.orchestrator.shutdown(changed ? 'repo_config_changed' : 'repo_disabled');
        this.runtimes.delete(id);
        continue;
      }

      if (nextRepo) {
        entry.repo = nextRepo;
        entry.orchestrator.setMaxConcurrentAgentsOverride(nextRepo.max_concurrent_agents);
        entry.orchestrator.setBuildWatchByDefault(config.build_watch.enabled);
        entry.orchestrator.setTriageAlerts(config.triage_alerts.enabled);
      }
    }

    for (const repo of enabledRepos) {
      if (this.runtimes.has(repo.id)) continue;
      this.runtimes.set(repo.id, {
        repo,
        orchestrator: new Orchestrator({
          workflowPath: repo.workflow,
          repoId: repo.id,
          maxConcurrentAgents: repo.max_concurrent_agents,
          attentionDir: attentionDirFor(this.configPath),
          buildWatchByDefault: config.build_watch.enabled,
          triageAlerts: config.triage_alerts.enabled,
        }),
      });
    }
  }

  /** Read-only summary used by the process-level orchestrator heartbeat. */
  getHeartbeatSummary(): { polling_interval_ms: number | null; max_concurrent_agents: number | null; repo_ids: string[] | null } {
    const config = this.lastGoodConfig;
    if (!config) return { polling_interval_ms: null, max_concurrent_agents: null, repo_ids: null };
    const enabled = config.repos.filter((r) => r.enabled);
    let maxConcurrent = config.agent.max_concurrent_agents;
    if (maxConcurrent === null) {
      // No global cap: the effective ceiling is the sum of per-repo limits.
      maxConcurrent = enabled.reduce((sum, repo) => sum
        + (repo.max_concurrent_agents ?? this.runtimes.get(repo.id)?.orchestrator.getHeartbeatSummary().max_concurrent_agents ?? 0), 0);
    }
    return { polling_interval_ms: config.polling.interval_ms, max_concurrent_agents: maxConcurrent, repo_ids: enabled.map((r) => r.id) };
  }

  private getGlobalAvailableSlots(config: ServerConfig): number | null {
    const globalLimit = config.agent.max_concurrent_agents;
    if (globalLimit === null) return null;
    const running = [...this.runtimes.values()].reduce((sum, entry) => sum + entry.orchestrator.getRunningCount(), 0);
    return Math.max(0, globalLimit - running);
  }
}
