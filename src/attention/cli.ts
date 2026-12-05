import path from 'node:path';
import type { Command } from 'commander';

import {
  ATTENTION_KINDS, attentionDirFor, describeAttentionSource, issueTaskKey, listAttention, raiseAttention, resolveAttention, type AttentionKind,
} from './attention.js';

interface StoreOptions { config?: string; workflow?: string }

function storeDir(options: StoreOptions): string {
  const configPath = options.config ?? process.env.SYMPHONY_CONFIG;
  return attentionDirFor(path.resolve(configPath ?? options.workflow ?? process.env.SYMPHONY_WORKFLOW ?? 'WORKFLOW.md'));
}

export function registerAttentionCommands(program: Command): void {
  const attention = program.command('attention')
    .description('Things waiting on the user (missing connections, permissions, deadlines, stuck runs); the Telegram bridge delivers them');
  const store = (command: Command) => command
    .option('-c, --config <path>', 'Path to symphony.config.yml (default: $SYMPHONY_CONFIG)')
    .option('-w, --workflow <path>', 'Path to WORKFLOW.md when not using a config (default: $SYMPHONY_WORKFLOW or WORKFLOW.md)');

  store(attention.command('list'))
    .description('List open items (or every item with --all)')
    .option('-a, --all', 'Include resolved items')
    .option('--json', 'Print JSON')
    .action(async (options: StoreOptions & { all?: boolean; json?: boolean }) => {
      const items = await listAttention(storeDir(options), { status: options.all ? 'all' : 'open' });
      if (options.json) {
        console.log(JSON.stringify(items, null, 2));
        return;
      }
      if (!items.length) {
        console.log(options.all ? 'No attention items.' : 'Nothing needs attention.');
        return;
      }
      for (const item of items) {
        console.log(`${item.id}  [${item.status}] ${item.kind}  ${item.summary}`);
        console.log(`            from ${describeAttentionSource(item.source)} · since ${item.first_seen.slice(0, 16)}Z · seen ${item.count}×`);
        console.log(`            ${item.action}`);
      }
    });

  store(attention.command('raise'))
    .description('Raise an item for the user; the same --kind/--topic updates the open item instead of sending another message')
    .requiredOption('-k, --kind <kind>', `One of: ${ATTENTION_KINDS.join(', ')}`)
    .requiredOption('-s, --summary <text>', 'One line: what is wrong')
    .requiredOption('-a, --action <text>', 'Exactly what the user needs to do')
    .option('-t, --topic <name>', 'Short stable name (for example posthog); defaults to the summary')
    .option('-d, --deadline <iso>', 'ISO 8601 time the user must act by')
    .option('-r, --repo <id>', 'Repository the item is about')
    .option('--ref <ref>', 'Issue, loop or job it came from; with --repo, an issue (#34 or owner/repo#34) links it so it can be retried')
    .action(async (options: StoreOptions & { kind: string; summary: string; action: string; topic?: string; deadline?: string; repo?: string; ref?: string }) => {
      if (!(ATTENTION_KINDS as readonly string[]).includes(options.kind)) throw new Error(`--kind must be one of: ${ATTENTION_KINDS.join(', ')}`);
      if (options.deadline && !Number.isFinite(Date.parse(options.deadline))) throw new Error('--deadline must be an ISO 8601 time');
      const item = await raiseAttention(storeDir(options), {
        kind: options.kind as AttentionKind,
        summary: options.summary,
        action: options.action,
        topic: options.topic ?? null,
        deadline: options.deadline ? new Date(options.deadline).toISOString() : null,
        source: { type: 'agent', repo_id: options.repo ?? null, ref: options.ref ?? null, task_key: issueTaskKey(options.repo, options.ref) },
      });
      console.log(item.count === 1 ? `Raised ${item.id}; the Telegram bridge will send it.` : `Updated open item ${item.id} (seen ${item.count}×); no new message.`);
    });

  store(attention.command('resolve'))
    .description('Close an item by id or key')
    .argument('<id>', 'Item id (from `symphony attention list`) or key')
    .option('-m, --message <text>', 'What resolved it', 'resolved from the command line')
    .action(async (id: string, options: StoreOptions & { message: string }) => {
      const item = await resolveAttention(storeDir(options), id, options.message);
      console.log(item ? `Closed ${item.id}.` : `No open item ${id}.`);
    });
}
