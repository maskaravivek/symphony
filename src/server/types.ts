import type { ChiefOfStaffConfig } from '../chiefOfStaff/config.js';

export interface ServerPollingConfig {
  interval_ms: number;
}

export interface ServerAgentConfig {
  max_concurrent_agents: number | null;
}

export interface ServerRepoConfig {
  id: string;
  workflow: string;
  /** Read the workflow as committed on this ref (e.g. `origin/main`) instead of the file on disk. */
  workflow_ref?: string | null;
  max_concurrent_agents: number | null;
  enabled: boolean;
}

export interface ServerConfig {
  polling: ServerPollingConfig;
  repository_sync: { enabled: boolean; interval_ms: number };
  /** Turns the daily build watcher on for every repository whose WORKFLOW.md doesn't configure build_watch. */
  build_watch: { enabled: boolean };
  /** Sends high-priority issues nobody has queued for an agent to Telegram. */
  triage_alerts: { enabled: boolean };
  agent: ServerAgentConfig;
  repos: ServerRepoConfig[];
  chief_of_staff: ChiefOfStaffConfig;
}
