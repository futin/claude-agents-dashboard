/**
 * subagent-usage.ts — what each subagent of a session actually spent, read from
 * its own transcript.
 *
 * The CLI writes every subagent to `<projectDir>/<sessionId>/subagents/agent-<agentId>.jsonl`
 * (plus an `agent-<agentId>.meta.json` sidecar naming the launching `toolUseId`) and
 * never replays those turns into the parent transcript. The parent carries only
 * the harness's one-number summary — `toolUseResult.totalTokens` or
 * `<subagent_tokens>` — and that number is the subagent's FINAL context size:
 * measured 2026-09-23 it matches the last turn's four-class sum to within a few
 * hundred tokens, on subagents whose summed turns were 5–130x larger (bug-27).
 * So spend is summed from the transcript, once per `message.id` — the same
 * de-duplication `analyze.ts` applies, because every record of one turn carries
 * a full copy of that turn's usage. The reader is `readSubagentUsage` in
 * `session-spend.ts`, behind the cache the drawer's spend poll shares; this file
 * keeps the path and the totals helpers both sides use, and the one pairing rule — {@link claimTranscript}, {@link settleSubagentSpend} — that
 * `analyze.ts`, `session-spend.ts` and kaizen all apply (#643).
 */

import path from 'node:path';

import type { AgentJob, SubagentTotals, TokenTotals } from '../../shared/types.js';

/** The per-session directory the CLI writes subagent transcripts into. */
export const SUBAGENT_DIR = 'subagents';

/** One subagent transcript's summed usage. */
export interface SubagentFileUsage {
  /** From the filename: `agent-<agentId>.jsonl`. */
  agentId: string;
  /** The launching tool_use id from the `.meta.json` sidecar, null when it is absent. */
  toolUseId: string | null;
  usage: TokenTotals;
}

export function emptyTotals(): TokenTotals {
  return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0, combined: 0, billableApprox: 0 };
}

/** Add `b` into `a` in place. */
export function addTotals(a: TokenTotals, b: TokenTotals): void {
  a.input += b.input; a.output += b.output; a.cacheCreation += b.cacheCreation; a.cacheRead += b.cacheRead;
  a.combined += b.combined; a.billableApprox += b.billableApprox;
}

/** The `subagents/` dir beside the session transcript at `mainPath`: `<transcript without .jsonl>/subagents`. */
export function subagentDirOf(mainPath: string): string {
  return path.join(mainPath.replace(/\.jsonl$/, ''), SUBAGENT_DIR);
}

/**
 * The transcript a launch claims, through the caller's two lookups: by `agentId` (the filename) first, else by the sidecar's `toolUseId` matching the
 * launch's `id`. A `resumed` row claims nothing — its runs write into the transcript the original launch already claims. Generic over what a lookup
 * answers, so a caller holding file objects and one holding bare agentIds share the rule.
 */
export function claimTranscript<T>(
  launch: { resumed?: boolean; agentId?: string | null; id: string },
  byAgentId: (agentId: string) => T | undefined,
  byToolUseId: (toolUseId: string) => T | undefined,
): T | undefined {
  if (launch.resumed) return undefined;
  return (launch.agentId ? byAgentId(launch.agentId) : undefined) ?? byToolUseId(launch.id);
}

/**
 * Pair each launch with its subagent transcript ({@link claimTranscript}) and settle one figure per launch. A finished launch takes its transcript sum
 * unless that sums below the harness figure: a final context size larger than every turn added together means the file is still being written, so the
 * harness figure is the better (lower-bound) answer. A running launch stays unknown, as does a finished one with neither. A transcript no launch claims
 * is not a subagent this session can account for, and is left out rather than risk counting one twice. A `resumed` row is left out too: its runs write
 * into the transcript the original launch already claims. Two rows can still claim one transcript — a sync result naming an agentId already claimed —
 * so each row keeps its own figure while the totals settle per claimed transcript: the file's sum when it covers the largest harness figure among its
 * finished rows, else that largest figure as one fallback. A finished row that claims no file falls back on its own. Pure: `analyze.ts` and kaizen each
 * pass their own reader's files.
 */
export function settleSubagentSpend(launches: AgentJob[], files: SubagentFileUsage[]): { agents: AgentJob[]; subagentTotals: SubagentTotals } {
  const byAgentId = new Map(files.map(f => [f.agentId, f]));
  const byToolUseId = new Map(files.filter(f => f.toolUseId).map(f => [f.toolUseId as string, f]));
  const usage = emptyTotals();
  // Per claimed file: the largest harness figure among its finished rows (null when none carries one).
  const claimed = new Map<string, { file: SubagentFileUsage; maxHarness: number | null }>();
  let tokens = 0, fallbackCount = 0, unknownTokenCount = 0;
  const agents = launches.filter(a => !a.resumed).map(a => {
    const file = claimTranscript(a, id => byAgentId.get(id), id => byToolUseId.get(id));
    let figure: number | null = null;
    if (a.status === 'done') {
      if (file && file.usage.combined > 0 && file.usage.combined >= (a.tokens ?? 0)) figure = file.usage.combined;
      else if (a.tokens != null) figure = a.tokens;
      if (file) {
        const c = claimed.get(file.agentId) ?? { file, maxHarness: null };
        if (a.tokens != null) c.maxHarness = Math.max(c.maxHarness ?? a.tokens, a.tokens);
        claimed.set(file.agentId, c);
      } else if (figure != null) { fallbackCount++; tokens += figure; }
    }
    if (figure == null) unknownTokenCount++;
    return { ...a, tokens: figure };
  });
  for (const { file, maxHarness } of claimed.values()) {
    if (file.usage.combined > 0 && file.usage.combined >= (maxHarness ?? 0)) { addTotals(usage, file.usage); tokens += file.usage.combined; }
    else if (maxHarness != null) { tokens += maxHarness; fallbackCount++; }
  }
  return { agents, subagentTotals: { count: agents.length, tokens, usage, fallbackCount, unknownTokenCount } };
}
