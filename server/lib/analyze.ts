/**
 * analyze.ts — whole-session token/tool post-mortem (the kaizen skill). Pure, zero
 * runtime deps. Unlike transcript.ts (256KB tail, latest usage only) this walks
 * the WHOLE file and SUMS every main-agent turn, so it answers "how many tokens
 * did this session actually spend" — not "what's in the context window now".
 *
 * Two facts about the data shape the output (both surfaced in `notes`):
 *  - `cache_read_input_tokens` usually dwarfs `input_tokens` (prompt caching
 *    replays the whole prompt each turn) but is billed at ~10%. So we keep the
 *    four token fields separate, expose `combined` (context pressure) AND
 *    `billableApprox` (excludes cacheRead — closer to real cost).
 *  - There is NO per-tool token field on disk. Per-tool counts/errors/durations
 *    are exact; per-tool output tokens are only an even split of a turn's
 *    output_tokens across its tool calls (`approxOutputTokens`). What each call
 *    injected into context is sized from its own tool_result text instead
 *    (`resultTokens`, chars ÷ 4) — per call, never split, so it is the figure
 *    that surfaces a Read-heavy session.
 *
 * Subagent turns are NOT in this file: the CLI writes them to the session's own
 * `<sessionId>/subagents/agent-*.jsonl`. `subagentTotals` sums those files
 * (`readSubagentUsage`, or `readSubagentUsageAsync` on the server, through `session-spend.ts`'s incremental cache), matched to the launches the agents
 * reducer (`agents.ts`) pairs out of this transcript, folded into the same line loop so the file is read and parsed once; the harness's own figure in
 * the Task result is only a fallback, because it is the subagent's final context size, not its spend (bug-27).
 * Whole-session total = totals.combined + subagentTotals.tokens. An
 * `isSidechain:true` record is still skipped below, for the older transcripts
 * that did replay one.
 *
 * ONE TURN IS NOT ONE RECORD. Claude Code writes one record per content block —
 * a turn that thinks, talks and fires two tools is four records — and every one
 * of them carries a full copy of the same `message.usage` under the same
 * `message.id`. So usage is summed once per `message.id`, not once per record
 * (measured 1.5–2.3x inflation without it), and a turn's `output_tokens` is
 * split across ALL of that turn's tool blocks, which means buffering them and
 * settling at end of file rather than attributing per record. Records with no
 * `message.id` (old or malformed transcripts) each count as their own turn.
 *
 * A COMPACTION REPLAYS RECORDS. After a main-chain `compact_boundary` the CLI
 * can rewrite earlier records verbatim, ids included, so a tool call, its result
 * and an Agent launch are each counted once per id (#174), and the compact
 * summary — which quotes the user's earlier messages — is skipped outright.
 */

import fs from 'node:fs';

import { applyEvent, createScanState, parseRecordEvents, toAgentJobs } from './agents.js';
import { foldLinesInSlices, type SliceFoldResult } from './jsonl-tail.js';
import { readSubagentUsage, readSubagentUsageAsync } from './session-spend.js';
import { settleSubagentSpend, type SubagentFileUsage } from './subagent-usage.js';
import { isConversationRecord } from './transcript.js';
import { approxTokens, isErrorResult, num, toolResultText, userText } from './transcript-text.js';
import { assistantUsage } from './usage-line.js';
import type { ErrorSignals, SessionAnalysis, ToolStat } from '../../shared/types.js';

/**
 * Looks like the human pushing back. A keyword match, so noisy in both directions — the skill, not this heuristic, judges accuracy. Run only on
 * human-typed turns (#505): an `isMeta` record (an injected skill body says "don't" and "instead" in nearly every paragraph) or a slash-command
 * wrapper counted as pushback outnumbered real turns 193 to 8 over this machine's 150 newest transcripts (measured 2026-11-23).
 */
const CORRECTION_RE = /\b(no|nope|wrong|incorrect|not (?:what|right|correct)|actually|instead|revert|undo|don'?t|that'?s not)\b/i;
/** Records the harness writes as user turns — a slash command's wrapper, a CI-monitor or side-session event, a PR command: not the human pushing back. */
const HARNESS_TURN_RE = /<command-(?:name|message)>|<ci-monitor-event|<create-pr-command|<side-sessions-event/;
/** An injected reminder riding in front of a human turn (the desktop app's project-folder notice): its prose is the harness's, so it is cut first. */
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

/**
 * Peak context that proves auto-compaction never fired. A 200k window compacts near 160k, so a turn above 250k can only come from a larger window
 * (a 1M one puts compaction out of reach) — and since every turn replays the whole context, a session that never compacts pays total input
 * ≈ (C_end² − C_start²) / 2d to the end. The transcript records no window, so the threshold is an inference. Compaction itself is read from
 * main-chain `compact_boundary` records; a fall below half the running peak stays as the fallback for transcripts that predate the marker.
 */
const NEVER_COMPACTED_PEAK = 250_000;
/** A turn below this fraction of the running peak is a compaction: context only ever grows between them, and compaction cuts it several-fold. */
const COMPACTION_DROP_RATIO = 0.5;

/**
 * Whole-session facts built one transcript line at a time: `line` takes each line's text (newline stripped), `finish` settles and returns them. `finish`
 * takes the session's subagent usage (`readSubagentUsage`, or its sliced twin on the server) rather than reading it, so it does no I/O.
 */
export interface SessionAccumulator {
  line(text: string): void;
  finish(subagentFiles: SubagentFileUsage[]): SessionAnalysis;
}

/**
 * The fold behind {@link analyzeSession} and {@link analyzeSessionAsync}, so the two readers cannot disagree: they differ only in how they read the file.
 * `filePath` names the analysis. Never throws on malformed lines — bad records are skipped.
 */
export function createSessionAccumulator(filePath: string, id?: string): SessionAccumulator {
  let input = 0, output = 0, cacheCreation = 0, cacheRead = 0;
  const models = new Set<string>();
  const toolMap = new Map<string, ToolStat>();
  const pendingTool = new Map<string, { name: string; ts: string | null }>();
  // pendingTool forgets a call once its result lands, so these two catch the copies a compaction replays (#174).
  const seenToolUse = new Set<string>(), seenToolResult = new Set<string>();
  const errorOutstanding = new Set<string>();
  let serverWebSearch = 0, serverWebFetch = 0;
  let toolErrors = 0, retries = 0, userCorrections = 0;
  let turnCount = 0, sumCombined = 0, maxCombined = 0, maxTurnIndex = -1;
  let compacted = false, sawBoundary = false;
  let cwd: string | null = null;
  let minTs: string | null = null, maxTs: string | null = null;

  const getTool = (name: string): ToolStat => {
    let s = toolMap.get(name);
    if (!s) { s = { tool: name, count: 0, durationMs: 0, errors: 0, approxOutputTokens: 0, resultTokens: 0 }; toolMap.set(name, s); }
    return s;
  };

  // One entry per turn (`message.id`), not per record. `out` is that turn's
  // output_tokens (first sighting wins — every copy is identical); `tools` are
  // every tool block the turn emitted, across all of its records. Settled after
  // the walk, because a turn's later records are still to come.
  const turns = new Map<string, { out: number; tools: string[] }>();
  const getTurn = (key: string) => {
    let t = turns.get(key);
    if (!t) { t = { out: 0, tools: [] }; turns.set(key, t); }
    return t;
  };
  const countedTurns = new Set<string>();
  let anonTurnSeq = 0;
  // readAgents' reducer, fed here so the transcript is read once. It must see every parsed record — sidechain, compaction and queue-operation
  // ones included — so it runs before any of the skips below; skipping one changes bySubagent.
  const agentScan = createScanState();

  const feed = (text: string): void => {
    const trimmed = text.trim();
    if (!trimmed) return;
    let rec: any;
    try { rec = JSON.parse(trimmed); } catch { return; }
    for (const ev of parseRecordEvents(rec)) applyEvent(agentScan, ev);

    const ts = typeof rec.timestamp === 'string' ? rec.timestamp : null;
    if (ts) {
      if (!minTs || ts < minTs) minTs = ts;
      if (!maxTs || ts > maxTs) maxTs = ts;
    }
    if (!cwd && typeof rec.cwd === 'string') cwd = rec.cwd;

    // Only older transcripts replay a subagent turn here; counting one would
    // double against bySubagent (the agent scan above). Skip for main-agent facts.
    if (rec.isSidechain === true) return;

    // Same predicate kaizen.mjs uses, so the two cannot disagree on what a boundary is.
    if (rec.compactMetadata && typeof rec.compactMetadata === 'object') { sawBoundary = true; return; }
    // The summary quotes the user's earlier messages, so it must not reach the correction heuristic below.
    if (rec.isCompactSummary === true) return;

    if (!isConversationRecord(rec)) return;
    const msg = rec.message;
    if (!msg) return;
    const content = msg.content;

    if (msg.role === 'assistant') {
      // Records of one turn share a message.id. Without one, fail open: this
      // record is its own turn, which is exactly the pre-dedup behaviour. The
      // `#` prefix cannot collide with a real id (they are all `msg_…`).
      const turnKey = typeof msg.id === 'string' && msg.id ? msg.id : `#anon${anonTurnSeq++}`;
      const firstOfTurn = !countedTurns.has(turnKey);
      countedTurns.add(turnKey);
      const turn = getTurn(turnKey);

      const line = assistantUsage(rec);
      if (line) {
        const { in: inp, out, cc, cr } = line.tok;
        if (out > 0 && turn.out === 0) turn.out = out;
        const combined = inp + out + cc + cr;
        // Only the turn's first record contributes — the rest are copies of it.
        if (combined > 0 && firstOfTurn) {
          input += inp; output += out; cacheCreation += cc; cacheRead += cr;
          if (line.model) models.add(line.model);
          const idx = turnCount++;
          sumCombined += combined;
          if (combined < maxCombined * COMPACTION_DROP_RATIO) compacted = true;
          if (combined > maxCombined) { maxCombined = combined; maxTurnIndex = idx; }
        }
        const stu = line.usage.server_tool_use;
        if (stu && typeof stu === 'object' && firstOfTurn) {
          serverWebSearch += num(stu.web_search_requests);
          serverWebFetch += num(stu.web_fetch_requests);
        }
      }
      if (Array.isArray(content)) {
        const toolBlocks = content.filter((b: any) => b && b.type === 'tool_use' && typeof b.name === 'string');
        for (const b of toolBlocks) {
          if (typeof b.id === 'string') { if (seenToolUse.has(b.id)) continue; seenToolUse.add(b.id); }
          const s = getTool(b.name);
          // count/duration/retries are per tool CALL, and parallel calls really
          // do land in separate records — only the token split is per turn.
          s.count++;
          turn.tools.push(b.name);
          // Re-invoking a tool that just errored = rework.
          if (errorOutstanding.has(b.name)) { retries++; errorOutstanding.delete(b.name); }
          if (typeof b.id === 'string') pendingTool.set(b.id, { name: b.name, ts });
        }
      }
    } else if (msg.role === 'user') {
      if (Array.isArray(content)) {
        for (const b of content) {
          if (!b || b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue;
          if (seenToolResult.has(b.tool_use_id)) continue;
          seenToolResult.add(b.tool_use_id);
          const p = pendingTool.get(b.tool_use_id);
          const err = isErrorResult(b);
          if (p) {
            pendingTool.delete(b.tool_use_id);
            const s = getTool(p.name);
            // Per call, error text included — independent of the errors count.
            s.resultTokens += approxTokens(toolResultText(b));
            if (p.ts && ts) {
              const d = Date.parse(ts) - Date.parse(p.ts);
              if (Number.isFinite(d) && d >= 0) s.durationMs += d;
            }
            if (err) { s.errors++; toolErrors++; errorOutstanding.add(p.name); }
            else errorOutstanding.delete(p.name);
          } else if (err) {
            toolErrors++;
          }
        }
      }
      // Correction heuristic — only on human-typed text: never an isMeta record, a harness-written turn, a task-notification, an <agent-message>
      // hand-back (a subagent's report, not the user), or the <system-reminder> blocks in front of a typed turn.
      const t = rec.isMeta === true ? '' : userText(msg).replace(SYSTEM_REMINDER_RE, '');
      if (t && !t.includes('<task-notification>') && !t.includes('<agent-message') && !HARNESS_TURN_RE.test(t) && CORRECTION_RE.test(t)) userCorrections++;
    }
  };

  const finish = (subagentFiles: SubagentFileUsage[]): SessionAnalysis => {
    // Settle the per-tool token split now that every record of every turn is in:
    // one turn's output_tokens divided across all of that turn's tool blocks.
    for (const t of turns.values()) {
      if (t.tools.length === 0) continue;
      const share = t.out / t.tools.length;
      for (const name of t.tools) getTool(name).approxOutputTokens += share;
    }

    const combined = input + output + cacheCreation + cacheRead;
    const byTool = [...toolMap.values()]
      .map(s => ({ ...s, approxOutputTokens: Math.round(s.approxOutputTokens), resultTokens: Math.round(s.resultTokens) }))
      // resultTokens leads: it is measured per call, and it is what grows the
      // context every later turn replays. approxOutputTokens is a split estimate.
      .sort((a, b) => b.resultTokens - a.resultTokens || b.approxOutputTokens - a.approxOutputTokens || b.count - a.count);

    const { agents, subagentTotals } = settleSubagentSpend(toAgentJobs(agentScan), subagentFiles);

    const errorSignals: ErrorSignals = { toolErrors, retries, userCorrections };

    const notes: string[] = [
      'combined includes cache_read (replayed cached prompt, billed ~10%); lead with billableApprox for real cost.',
      'byTool.approxOutputTokens splits each turn\'s output tokens evenly across its tool calls — approximate; the transcript has no per-tool token field.',
      'byTool.resultTokens is what each tool injected into context: its tool_result text sized at chars ÷ 4, summed per call (not split), error text included, images not counted. The firmer per-tool figure and byTool\'s sort key — but it is context growth, not assistant output; cite both and never add them.',
      'errorSignals.userCorrections is a keyword heuristic over human-typed text (meta records, harness-written turns and system-reminder blocks skipped) — noisy both ways, not an accuracy score.',
      'perTurn.neverCompacted: true when the peak turn tops 250k combined (a 200k window compacts near 160k — the transcript records no window, so that part is inferred) and the session never compacted. Compaction is read from main-chain compact_boundary records; for transcripts without them, a turn below half the running peak counts as one.'
    ];
    if (subagentTotals.count > 0) {
      notes.push('Subagent tokens are summed from each subagent\'s own transcript and are separate from main-agent totals; whole-session total = totals.combined + subagentTotals.tokens. subagentTotals.usage splits them by class — lead with its billableApprox for cost.');
    }
    if (subagentTotals.fallbackCount > 0) {
      notes.push(`${subagentTotals.fallbackCount} subagent(s) have no complete transcript and are counted at the harness figure (their final context size) — a lower bound.`);
    }
    if (subagentTotals.unknownTokenCount > 0) {
      notes.push(`${subagentTotals.unknownTokenCount} subagent(s) have unknown token totals (still running or old transcript).`);
    }

    const durationMs = minTs && maxTs ? Date.parse(maxTs) - Date.parse(minTs) : null;

    return {
      id: id || filePath.replace(/^.*\//, '').replace(/\.jsonl$/, ''),
      file: filePath,
      cwd,
      models: [...models],
      startedAt: minTs,
      endedAt: maxTs,
      durationMs: Number.isFinite(durationMs as number) ? durationMs : null,
      totals: { input, output, cacheCreation, cacheRead, combined, billableApprox: input + output + cacheCreation },
      perTurn: {
        count: turnCount,
        avgCombined: turnCount > 0 ? Math.round(sumCombined / turnCount) : 0,
        maxCombined,
        maxTurnIndex,
        neverCompacted: maxCombined > NEVER_COMPACTED_PEAK && !compacted && !sawBoundary
      },
      byTool,
      bySubagent: agents,
      subagentTotals,
      serverTools: { webSearch: serverWebSearch, webFetch: serverWebFetch },
      errorSignals,
      notes
    };
  };

  return { line: feed, finish };
}

/**
 * Read a transcript and return whole-session facts. Null if the file can't be read. Never throws on malformed lines — bad records are skipped. Reads the
 * whole file in one turn: for the CLIs (`scripts/session-analytics.ts`, `scripts/lib/latest-session.ts`) and as the oracle of
 * {@link analyzeSessionAsync}, which the server's Analytics view uses instead.
 */
export function analyzeSession(filePath: string, id?: string): SessionAnalysis | null {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  const acc = createSessionAccumulator(filePath, id);
  for (const line of text.split('\n')) acc.line(line);
  return acc.finish(readSubagentUsage(filePath));
}

/**
 * {@link analyzeSession} for the server: the same answer, read at most one slice per event-loop turn (`foldLinesInSlices`), so a large transcript never
 * holds the loop for the whole read (#721), and neither do its subagents' (`readSubagentUsageAsync`, #803). The sync reader also analyses a final line
 * with no newline, so the fold's trailing fragment is fed last. Null where the sync reader returns null; a file that shrinks under the read is read again
 * from the start.
 */
export async function analyzeSessionAsync(filePath: string, id?: string): Promise<SessionAnalysis | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    let size: number;
    try { size = fs.statSync(filePath).size; } catch { return null; }
    const acc = createSessionAccumulator(filePath, id);
    let result: SliceFoldResult;
    try {
      result = await foldLinesInSlices(filePath, { offset: 0 }, size, line => acc.line(line.toString('utf8')));
    } catch {
      return null;
    }
    if (result.status === 'gone') return null;
    if (result.status === 'shrunk') continue;
    if (result.rest.length > 0) acc.line(result.rest.toString('utf8'));
    const subagentFiles = await readSubagentUsageAsync(filePath);
    return acc.finish(subagentFiles);
  }
  return null;
}
