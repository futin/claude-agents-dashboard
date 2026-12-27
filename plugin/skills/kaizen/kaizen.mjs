#!/usr/bin/env node
/**
 * kaizen.mjs — self-contained whole-session token/tool post-mortem.
 *
 * Pure Node (zero deps, no tsx, no repo) so the global `/kaizen` skill works in
 * ANY project. Prints a SessionAnalysis JSON to stdout.
 *
 *   node kaizen.mjs <session-id>            resolve id under ~/.claude/projects
 *   node kaizen.mjs /abs/path/to/x.jsonl    analyze a transcript directly
 *   node kaizen.mjs --latest                newest transcript for the current cwd
 *   node kaizen.mjs --trend [/abs/log.md]   ctx trend over the analytics log (default ~/.claude/session-analytics-log.md)
 *   node kaizen.mjs --budget [<file>] [<heading>] [<bytes>]   section size vs budget (default ~/.claude/CLAUDE.md, ## Learnings, 4000)
 *   node kaizen.mjs --compare <project> <since YYYY-MM-DD> <field.path>
 *                                           one analysis field's median over the project's sessions before vs after a date
 *   node kaizen.mjs --skill <name> [N] [--outcome <regex>] [--anywhere]
 *                                           the newest N (default 50) finished sessions whose first prompt ran the skill, per session and summed;
 *                                           --anywhere: every session that ran it at any point, costed from the first invocation on
 *   node kaizen.mjs --subagent <agentType> [N] [--outcome <regex>]
 *                                           the newest N (default 50) finished runs of one named subagent type, per run and summed
 *
 * PROVENANCE: GENERATED from claude-agents-dashboard server/lib/*.ts into ../../lib/*.mjs by `pnpm plugin:gen`, and test/guards/plugin-manifest.test.ts
 * fails on a stale copy — the subagent parse (`readAgents`, agents.ts), the subagent totals helpers and the launch ↔ transcript pairing rule
 * (`settleSubagentSpend`, subagent-usage.ts, #643), the spend reducers behind `--anywhere`'s slice and every subagent total (`onMainRecord` /
 * `onSubagentRecord`, spend-tally.ts, #834, over usage-line.ts's parse), the conversation-record filter (`isConversationRecord`, transcript-record.ts), the
 * Claude root (`claudeHome`, which honours `CLAUDE_CONFIG_DIR`) and `normCwd` (paths.ts), and the transcript text helpers `contentText` / `toolResultText` /
 * `num` / `approxTokens` / `isErrorResult` / `userText` (transcript-text.ts) (#617), its correction rule, `createCorrectionCounter` (#869), and
 * who wrote a user turn, `turnKind` / `cutReminders` (#943).
 * Still hand-PORTED, and kept in sync by hand, because each TS twin's import closure reaches modules plain `node` cannot load (caches, tail followers,
 * title / model / compact-window): `analyzeSession`'s fold (analyze.ts — a superset of it here), `listTranscripts`' plain walk (scan.ts — the server's
 * runs through dir-cache.ts) and `readSubagentUsage` (session-spend.ts, which folds through agents-cache.ts and jsonl-tail.ts). Generating them needs
 * analyze.ts split from its cache modules first. The parity cases in test/analytics/analyze.test.ts are their guard.
 * Exception: `--trend` is kaizen-only, has no TS twin, and is tested by spawning this file (test/analytics/kaizen-trend.test.ts); so are `--compare`, tested in
 * test/compare.test.mjs, `--budget`, tested in test/budget.test.mjs, `--skill`, tested in test/skill-review.test.mjs, and `--subagent`, tested in
 * test/subagent-review.test.mjs. `--latest`'s resolver,
 * `resolveLatest`, has a TS twin in scripts/lib/latest-session.ts; it and the CLI's path, session-id and usage errors are tested in test/latest.test.mjs.
 * Counting compaction replays once (#174), skipping compact summaries and reading compact_boundary for neverCompacted are in that
 * source too (#226), pinned by its parity tests. Kaizen-only by decision: the `compactions` block — a lesson input with no dashboard
 * consumer — tested in test/compactions.test.mjs (`node --test test/*.test.mjs`); and the `contextLifetime` block — how long each tool result stayed
 * in context — tested in test/context-lifetime.test.mjs and pinned to its TS twin, server/lib/tool-output-replay.ts extractResults, by a parity case
 * in test/analytics/analyze.test.ts.
 */

import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

import { readAgents } from '../../lib/agents.mjs';
import { combinedOf, createTally, onMainRecord, onSubagentRecord, totalsOf } from '../../lib/spend-tally.mjs';
import { addTotals, emptyTotals, settleSubagentSpend, SUBAGENT_DIR, subagentDirOf } from '../../lib/subagent-usage.mjs';
import { isConversationRecord } from '../../lib/transcript-record.mjs';
import { fenceScan } from '../../lib/markdown-fence.mjs';
import { claudeHome, normCwd } from '../../lib/paths.mjs';
import { approxTokens, contentText, createCorrectionCounter, cutReminders, isErrorResult, num, toolResultText, turnKind, userText } from '../../lib/transcript-text.mjs';

/* ------------------------------------------------ transcript enumeration */

function listTranscripts(root) {
  const out = [];
  let dirs;
  try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(root, d.name);
    let files;
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const name of files) {
      if (!name.endsWith('.jsonl')) continue;
      const full = path.join(dir, name);
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      if (!stat.isFile()) continue;
      out.push({ file: full, id: name.replace(/\.jsonl$/, ''), mtimeMs: stat.mtimeMs, size: stat.size });
    }
  }
  return out;
}

function finiteOrNull(v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; }

/* ------------------------------------------------ subagent spend (subagent-usage.ts) */

// The harness figure (totalTokens / <subagent_tokens>) is a subagent's FINAL context size,
// not its spend; the spend is in its own transcript, summed once per message.id (bug-27) by the server's own reducer.
function sumSubagentTranscript(text) {
  const tally = createTally();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try { rec = JSON.parse(trimmed); } catch { continue; }
    onSubagentRecord(tally, rec);
  }
  return totalsOf(tally);
}
function readSubagentUsage(mainPath) {
  const dir = subagentDirOf(mainPath);
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    const m = /^agent-(.+)\.jsonl$/.exec(name);
    if (!m) continue;
    let text;
    try { text = fs.readFileSync(path.join(dir, name), 'utf8'); } catch { continue; }
    let toolUseId = null;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, `agent-${m[1]}.meta.json`), 'utf8'));
      if (meta && typeof meta.toolUseId === 'string') toolUseId = meta.toolUseId;
    } catch { /* no sidecar */ }
    out.push({ agentId: m[1], toolUseId, usage: sumSubagentTranscript(text) });
  }
  return out;
}
// The pairing and settling rule is generated (`settleSubagentSpend`, subagent-usage.ts); only the fs reader above is this file's own.
function subagentSpend(filePath) {
  return settleSubagentSpend(readAgents(filePath) || [], readSubagentUsage(filePath));
}

/* ------------------------------------------------ analysis (analyze.ts) */

// Peak context that proves auto-compaction never fired: a 200k window compacts near 160k, so only a larger one (1M puts compaction out of reach)
// gets a turn past 250k — and every turn replays the whole context, so total input grows with the square of it. Inferred: the transcript records
// no window. Compaction itself is read from main-chain compact_boundary records (the COMPACTIONS block below); for transcripts that predate the
// marker, a turn below half the running peak counts as one — context only grows between them.
const NEVER_COMPACTED_PEAK = 250_000;
const COMPACTION_DROP_RATIO = 0.5;

// CONTEXT LIFETIME flag: a tool result is worth a suggestion when its token-turns (tokens × main-chain turns it lived) clear BOTH floors, at most
// LIFETIME_MAX_FLAGGED per session. Measured over every main transcript modified in the 30 days to 2026-11-17 (2,234 sessions with tool results):
// 411 sessions (18 %) get a flag, flagged rows per session p50 = 2, p90 = 4, max = 8 before the cap. The absolute floor alone over-flags long sessions
// (p99 = 29 rows); the share floor alone flags trivial ones. 250k token-turns is a ~10 KB read that lived 100 turns.
const LIFETIME_MIN_TOKEN_TURNS = 250_000;
const LIFETIME_MIN_SHARE = 0.05;
const LIFETIME_MAX_FLAGGED = 5;

// A short label for what a tool call read or ran — evidence for a suggestion, never parsed.
function lifetimeTarget(b) {
  const input = b.input && typeof b.input === 'object' ? b.input : {};
  const str = (v) => (typeof v === 'string' ? v : '');
  switch (b.name) {
    case 'Read': return str(input.file_path) + (input.offset !== undefined || input.limit !== undefined ? ' [offset/limit]' : '');
    case 'Edit': case 'Write': return str(input.file_path);
    case 'Bash': return str(input.command).slice(0, 120);
    case 'Grep': case 'Glob': return str(input.pattern);
    case 'Task': case 'Agent': return str(input.description);
    case 'WebFetch': return str(input.url);
    default: return '';
  }
}

// `sidechain: true` is kaizen-only (`--subagent`): a subagent's own transcript is all sidechain records, which the main-chain filter below would drop.
// Off by default, so the parity cases in test/analytics/analyze.test.ts see the TS twin's fold unchanged.
export function analyzeSession(filePath, id, { sidechain = false } = {}) {
  let text;
  try { text = fs.readFileSync(filePath, 'utf8'); } catch { return null; }

  let input = 0, output = 0, cacheCreation = 0, cacheRead = 0;
  const models = new Set();
  const toolMap = new Map();
  const pendingTool = new Map();
  // pendingTool forgets a call once its result lands, so these two catch the copies a compaction replays (#174).
  const seenToolUse = new Set(), seenToolResult = new Set();
  const errorOutstanding = new Set();
  const isNewCorrection = createCorrectionCounter();
  let serverWebSearch = 0, serverWebFetch = 0;
  let toolErrors = 0, retries = 0, userCorrections = 0;
  let turnCount = 0, sumCombined = 0, maxCombined = 0, maxTurnIndex = -1;
  let compacted = false;
  let cwd = null, minTs = null, maxTs = null;

  const getTool = (name) => {
    let s = toolMap.get(name);
    if (!s) { s = { tool: name, count: 0, durationMs: 0, errors: 0, approxOutputTokens: 0, resultTokens: 0 }; toolMap.set(name, s); }
    return s;
  };

  // ONE TURN IS NOT ONE RECORD. Claude Code writes one record per content block
  // and every one carries a full copy of the turn's usage under the same
  // message.id, so usage is summed once per message.id (1.5-2.3x inflation
  // otherwise) and a turn's output_tokens is split across ALL of its tool
  // blocks — buffered here, settled after the walk. No message.id (old or
  // malformed transcript) → each record is its own turn.
  const turns = new Map();
  const getTurn = (key) => {
    let t = turns.get(key);
    if (!t) { t = { out: 0, tools: [] }; turns.set(key, t); }
    return t;
  };
  const countedTurns = new Set();
  let anonTurnSeq = 0;

  // COMPACTIONS. Each main-chain compact_boundary is one row: the context of
  // the last turn before it and the first turn after it. A resumed session can
  // replay an old boundary (same timestamp, same summary) — counted once.
  const boundaries = [];
  const boundaryKeys = new Set();
  let duplicatesSkipped = 0, awaitingPost = null, skipSummary = false, lastCtx = null;
  const turnCtx = [];

  // CONTEXT LIFETIME. Mirrors server/lib/tool-output-replay.ts extractResults: a lifetime turn is every distinct main-chain message.id, usage or
  // not — deliberately NOT turnCount, which counts only turns with usage and feeds perTurn. A result lives from its arrival to the next boundary (a
  // replayed duplicate included) or the end of the session; each segment is settled there.
  const lifeRows = [];
  let lifeSegment = [], lifeSegTurns = 0, lifeTurns = 0;
  const settleLife = () => {
    for (const { row, at } of lifeSegment) row.turnsAfter = lifeSegTurns - at;
    lifeSegment = []; lifeSegTurns = 0;
  };

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try { rec = JSON.parse(trimmed); } catch { continue; }

    const ts = typeof rec.timestamp === 'string' ? rec.timestamp : null;
    if (ts) { if (!minTs || ts < minTs) minTs = ts; if (!maxTs || ts > maxTs) maxTs = ts; }
    if (!cwd && typeof rec.cwd === 'string') cwd = rec.cwd;
    if (rec.isSidechain === true && !sidechain) continue;

    if (rec.compactMetadata && typeof rec.compactMetadata === 'object') {
      settleLife();
      const key = ts ?? `#b${boundaries.length + duplicatesSkipped}`;
      if (boundaryKeys.has(key)) { duplicatesSkipped++; skipSummary = true; continue; }
      boundaryKeys.add(key); skipSummary = false;
      const m = rec.compactMetadata;
      const b = {
        at: ts, trigger: typeof m.trigger === 'string' ? m.trigger : 'unknown', preTokens: finiteOrNull(m.preTokens), durationMs: finiteOrNull(m.durationMs),
        turnIndex: turnCount, preCtx: lastCtx, postCtx: null, postCacheCreation: null, dropped: null, turnsAfter: 0, summaryChars: null
      };
      boundaries.push(b); awaitingPost = b;
      continue;
    }
    // The summary quotes the user's earlier messages, so it must not reach the
    // correction heuristic below.
    if (rec.isCompactSummary === true) {
      const last = boundaries[boundaries.length - 1];
      if (!skipSummary && last && last.summaryChars == null) last.summaryChars = contentText(rec.message?.content).length;
      skipSummary = false;
      continue;
    }

    // Claude Code 2.1.302 replays each API request's turns as `type: "api-request-blob"` records with the same role and content,
    // skipped by the generated `isConversationRecord` (server/lib/transcript-record.ts); it sits below the boundary handling because a boundary is a `type: "system"` record.
    if (!isConversationRecord(rec)) continue;
    const msg = rec.message;
    if (!msg) continue;
    const content = msg.content;

    if (msg.role === 'assistant') {
      // No message.id → fail open: this record is its own turn. `#` cannot
      // collide with a real id (they are all `msg_…`).
      const turnKey = typeof msg.id === 'string' && msg.id ? msg.id : `#anon${anonTurnSeq++}`;
      const firstOfTurn = !countedTurns.has(turnKey);
      countedTurns.add(turnKey);
      if (firstOfTurn) { lifeTurns++; lifeSegTurns++; }
      const turn = getTurn(turnKey);

      const u = msg.usage;
      if (u && typeof u === 'object') {
        const inp = num(u.input_tokens), out = num(u.output_tokens);
        const cc = num(u.cache_creation_input_tokens), cr = num(u.cache_read_input_tokens);
        if (out > 0 && turn.out === 0) turn.out = out;
        const combined = inp + out + cc + cr;
        // Only the turn's first record contributes — the rest are copies of it.
        if (combined > 0 && firstOfTurn) {
          input += inp; output += out; cacheCreation += cc; cacheRead += cr;
          if (typeof msg.model === 'string' && msg.model) models.add(msg.model);
          const idx = turnCount++;
          const ctx = inp + cc + cr;
          turnCtx.push(ctx); lastCtx = ctx;
          if (awaitingPost) { awaitingPost.postCtx = ctx; awaitingPost.postCacheCreation = cc; awaitingPost = null; }
          sumCombined += combined;
          if (combined < maxCombined * COMPACTION_DROP_RATIO) compacted = true;
          if (combined > maxCombined) { maxCombined = combined; maxTurnIndex = idx; }
        }
        const stu = u.server_tool_use;
        if (stu && typeof stu === 'object' && firstOfTurn) { serverWebSearch += num(stu.web_search_requests); serverWebFetch += num(stu.web_fetch_requests); }
      }
      if (Array.isArray(content)) {
        const toolBlocks = content.filter(b => b && b.type === 'tool_use' && typeof b.name === 'string');
        for (const b of toolBlocks) {
          if (typeof b.id === 'string') { if (seenToolUse.has(b.id)) continue; seenToolUse.add(b.id); }
          const s = getTool(b.name);
          // count/duration/retries are per tool CALL — parallel calls really do
          // land in separate records. Only the token split is per turn.
          s.count++;
          turn.tools.push(b.name);
          if (errorOutstanding.has(b.name)) { retries++; errorOutstanding.delete(b.name); }
          if (typeof b.id === 'string') pendingTool.set(b.id, { name: b.name, ts, target: lifetimeTarget(b) });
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
            const resultText = toolResultText(b);
            // Per call, error text included — independent of the errors count.
            s.resultTokens += approxTokens(resultText);
            const row = { tool: p.name, target: p.target, turnIndex: lifeTurns, resultTokens: Math.round(approxTokens(resultText)), turnsAfter: 0 };
            lifeRows.push(row); lifeSegment.push({ row, at: lifeSegTurns });
            if (p.ts && ts) { const d = Date.parse(ts) - Date.parse(p.ts); if (Number.isFinite(d) && d >= 0) s.durationMs += d; }
            if (err) { s.errors++; toolErrors++; errorOutstanding.add(p.name); } else errorOutstanding.delete(p.name);
          } else if (err) { toolErrors++; }
        }
      }
      if (isNewCorrection(rec)) userCorrections++;
    }
  }

  settleLife();

  // Settle the per-tool split: one turn's output_tokens across all its tools.
  for (const t of turns.values()) {
    if (t.tools.length === 0) continue;
    const share = t.out / t.tools.length;
    for (const name of t.tools) getTool(name).approxOutputTokens += share;
  }

  const combined = input + output + cacheCreation + cacheRead;
  const byTool = [...toolMap.values()]
    .map(s => ({ ...s, approxOutputTokens: Math.round(s.approxOutputTokens), resultTokens: Math.round(s.resultTokens) }))
    // resultTokens leads: measured per call, and it is what every later turn replays.
    .sort((a, b) => b.resultTokens - a.resultTokens || b.approxOutputTokens - a.approxOutputTokens || b.count - a.count);

  const { agents, subagentTotals } = subagentSpend(filePath);

  let cum = 0, bi = 0, hypotheticalPeakCtx = turnCtx.length ? 0 : null;
  for (const b of boundaries) {
    b.turnsAfter = turnCount - b.turnIndex;
    b.dropped = b.preCtx != null && b.postCtx != null ? b.preCtx - b.postCtx : null;
  }
  for (let j = 0; j < turnCtx.length; j++) {
    while (bi < boundaries.length && boundaries[bi].turnIndex <= j) cum += boundaries[bi++].dropped ?? 0;
    hypotheticalPeakCtx = Math.max(hypotheticalPeakCtx, turnCtx[j] + cum);
  }
  const compactions = {
    count: boundaries.length,
    auto: boundaries.filter(b => b.trigger === 'auto').length,
    manual: boundaries.filter(b => b.trigger === 'manual').length,
    duplicatesSkipped,
    turnsAfterFirst: boundaries.length ? boundaries[0].turnsAfter : 0,
    counterfactualExtraCacheRead: boundaries.reduce((sum, b) => sum + (b.dropped ?? 0) * b.turnsAfter, 0),
    postCompactCacheCreation: boundaries.reduce((sum, b) => sum + (b.postCacheCreation ?? 0), 0),
    durationMs: boundaries.reduce((sum, b) => sum + (b.durationMs ?? 0), 0),
    hypotheticalPeakCtx,
    boundaries
  };

  const contextLifetime = lifetimeSummary(lifeRows);

  const notes = [
    'combined includes cache_read (replayed cached prompt, billed ~10%); lead with billableApprox for real cost.',
    "byTool.approxOutputTokens splits each turn's output tokens evenly across its tool calls — approximate; the transcript has no per-tool token field.",
    "byTool.resultTokens is what each tool injected into context: its tool_result text sized at chars ÷ 4, summed per call (not split), error text included, images not counted. The firmer per-tool figure and byTool's sort key — but it is context growth, not assistant output; cite both and never add them.",
    'errorSignals.userCorrections is a keyword heuristic over human-typed text (meta records, harness-written turns and system-reminder blocks skipped; a prompt that a compaction writes again counts once) — noisy both ways, not an accuracy score.',
    'perTurn.neverCompacted: true when the peak turn tops 250k combined (a 200k window compacts near 160k — the transcript records no window, so that part is inferred) and the session never compacted. Compaction is read from main-chain compact_boundary records; for transcripts without them, a turn below half the running peak counts as one.'
  ];
  if (subagentTotals.count > 0) notes.push("Subagent tokens are summed from each subagent's own transcript and are separate from main-agent totals; whole-session total = totals.combined + subagentTotals.tokens. subagentTotals.usage splits them by class — lead with its billableApprox for cost.");
  if (subagentTotals.fallbackCount > 0) notes.push(`${subagentTotals.fallbackCount} subagent(s) have no complete transcript and are counted at the harness figure (their final context size) — a lower bound.`);
  if (subagentTotals.unknownTokenCount > 0) notes.push(`${subagentTotals.unknownTokenCount} subagent(s) have unknown token totals (still running or old transcript).`);
  if (compactions.count > 0) notes.push('compactions.counterfactualExtraCacheRead assumes an unbounded window (dropped context × turns after each boundary); a real window would have stopped the session at the first boundary. postCompactCacheCreation is billable and already inside totals.cacheCreation.');

  const durationMs = minTs && maxTs ? Date.parse(maxTs) - Date.parse(minTs) : null;

  return {
    id: id || filePath.replace(/^.*\//, '').replace(/\.jsonl$/, ''),
    file: filePath, cwd, models: [...models],
    startedAt: minTs, endedAt: maxTs, durationMs: Number.isFinite(durationMs) ? durationMs : null,
    totals: { input, output, cacheCreation, cacheRead, combined, billableApprox: input + output + cacheCreation },
    perTurn: { count: turnCount, avgCombined: turnCount > 0 ? Math.round(sumCombined / turnCount) : 0, maxCombined, maxTurnIndex, neverCompacted: maxCombined > NEVER_COMPACTED_PEAK && !compacted && boundaries.length === 0 },
    byTool, bySubagent: agents, subagentTotals,
    serverTools: { webSearch: serverWebSearch, webFetch: serverWebFetch },
    errorSignals: { toolErrors, retries, userCorrections },
    compactions,
    contextLifetime,
    notes
  };
}

function lifetimeSummary(rows) {
  let tokenTurns = 0;
  const tools = new Map();
  const scored = rows.map(r => {
    const tt = r.resultTokens * r.turnsAfter;
    tokenTurns += tt;
    let t = tools.get(r.tool);
    if (!t) { t = { tool: r.tool, results: 0, tokenTurns: 0, maxTurnsAfter: 0 }; tools.set(r.tool, t); }
    t.results++; t.tokenTurns += tt; t.maxTurnsAfter = Math.max(t.maxTurnsAfter, r.turnsAfter);
    return { ...r, tokenTurns: tt };
  });
  const flagged = scored
    .filter(r => r.tokenTurns >= LIFETIME_MIN_TOKEN_TURNS && r.tokenTurns / tokenTurns >= LIFETIME_MIN_SHARE)
    .sort((a, b) => b.tokenTurns - a.tokenTurns || a.turnIndex - b.turnIndex)
    .slice(0, LIFETIME_MAX_FLAGGED)
    .map(r => ({ tool: r.tool, target: r.target, turnIndex: r.turnIndex, resultTokens: r.resultTokens, turnsAfter: r.turnsAfter, tokenTurns: r.tokenTurns,
      share: Math.round((r.tokenTurns / tokenTurns) * 1000) / 1000 }));
  return {
    tokenTurns,
    byTool: [...tools.values()].sort((a, b) => b.tokenTurns - a.tokenTurns || a.tool.localeCompare(b.tool)),
    flagged,
    threshold: { minTokenTurns: LIFETIME_MIN_TOKEN_TURNS, minShare: LIFETIME_MIN_SHARE, max: LIFETIME_MAX_FLAGGED },
    note: 'tokenTurns approximate the cache-read tokens this session spent re-reading tool output: each result sized at chars ÷ 4, times the main-chain turns it lived (up to the next compaction). A share of totals.cacheRead, never added to it; subagent results are not included — they live in the subagent’s own context.'
  };
}

/* ------------------------------------------------ context trend over the analytics log (`--trend`) */

// Reads the `N billable (M ctx)` figures back out of lesson lines already in ~/.claude/session-analytics-log.md and compares them as a series, so
// `/kaizen review` can see a cost drift no single post-mortem can: one run sees one big session, never the cohort it is an outlier against.
// Kaizen-only — the dashboard does not consume it, so there is no TS source of truth to keep in sync with (unlike everything above).

// - <date> [<project>] <id>: <billable> billable (<ctx> ctx…  — the lesson shape of the log grammar; status/review lines and prose never match it.
const TREND_LINE_RE = /^-\s+(\d{4}-\d{2}-\d{2})\s+\[([^\]]+)\]\s+(\S+?):\s+~?([\d.,]+)\s*([kMB]?)\s+billable\b(.*)$/;
const TREND_CTX_RE = /^[^(]*\(\s*~?([\d.,]+)\s*([kMB]?)\s+ctx\b/;
const SUFFIX = { '': 1, k: 1e3, M: 1e6, B: 1e9 };

// Drift = the median of the newest TREND_WINDOW sessions is ≥ TREND_RATIO × the median of every session before them, in the same group.
// Medians on both sides are the point: a single spike cannot move a 3-session median, so one big session is never a trend — it takes at least two of
// the newest three. The baseline is the group's own history, so a project that always runs large is not flagged for being large.
const TREND_WINDOW = 3;
const TREND_MIN_BASELINE = 3;
const TREND_RATIO = 1.5;

function parseFigure(digits, suffix) {
  const n = parseFloat(digits.replace(/,/g, ''));
  return Number.isFinite(n) ? n * SUFFIX[suffix] : null;
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Lesson lines carrying both figures, file order. A later line for the same `[project] id` replaces the earlier one (newest-wins, as every log
 *  consumer reads it) — in memory only; the file is never touched. `withoutCtx` counts lesson lines with a billable figure but no `(N ctx)`. */
function parseTrendLines(text) {
  const bySession = new Map();
  let withoutCtx = 0;
  for (const raw of String(text).split('\n')) {
    const m = TREND_LINE_RE.exec(raw.trim());
    if (!m) continue;
    const billable = parseFigure(m[4], m[5]);
    const c = TREND_CTX_RE.exec(m[6]);
    const ctx = c ? parseFigure(c[1], c[2]) : null;
    if (billable == null || ctx == null) { withoutCtx++; continue; }
    const key = `${m[2]}\u0000${m[3]}`;
    bySession.delete(key);
    bySession.set(key, { date: m[1], project: m[2], id: m[3], billable, ctx });
  }
  return { points: [...bySession.values()], withoutCtx };
}

function trendGroup(name, points) {
  const series = points.map(p => p.ctx);
  const g = { name, sessions: points.length, firstDate: points[0]?.date ?? null, lastDate: points.at(-1)?.date ?? null, series,
    baselineMedian: null, recentMedian: null, ratio: null, drift: false };
  if (points.length < TREND_WINDOW + TREND_MIN_BASELINE) return g;
  g.baselineMedian = median(series.slice(0, -TREND_WINDOW));
  g.recentMedian = median(series.slice(-TREND_WINDOW));
  g.ratio = g.baselineMedian > 0 ? Math.round((g.recentMedian / g.baselineMedian) * 100) / 100 : null;
  g.drift = g.ratio != null && g.ratio >= TREND_RATIO;
  return g;
}

/** Per-project series plus an overall one, each with its drift verdict. Groups too short to judge carry null medians and `drift: false`. */
function contextTrend(text) {
  const { points, withoutCtx } = parseTrendLines(text);
  const byProject = new Map();
  for (const p of points) {
    if (!byProject.has(p.project)) byProject.set(p.project, []);
    byProject.get(p.project).push(p);
  }
  const projects = [...byProject].map(([name, ps]) => trendGroup(name, ps)).sort((a, b) => b.sessions - a.sessions || a.name.localeCompare(b.name));
  return {
    rule: `drift = median ctx of the newest ${TREND_WINDOW} sessions >= ${TREND_RATIO}x the median of the earlier ones, same group; needs ${TREND_WINDOW + TREND_MIN_BASELINE}+ sessions`,
    sessions: points.length,
    withoutCtx,
    overall: trendGroup('overall', points),
    projects,
    drifting: projects.filter(g => g.drift).map(g => g.name)
  };
}

/* ------------------------------------------------ before/after comparison for one project (`--compare`) */

// `/kaizen review` judges an actioned/promoted lesson by re-running analyzeSession over the project's sessions on each side of the status date and
// comparing one field's median. Kaizen-only, like `--trend`: the dashboard reads the verdict line review writes, never this output.

const COMPARE_CAP = 10;
const COMPARE_MIN_BEFORE = 3;
const DAY_MS = 86400000;
const HEAD_BYTES = 64 * 1024;

// Claude Code names a project dir after the cwd with every non-alphanumeric character turned into `-`; normalising both sides the same way keeps
// the prefilter from depending on exactly which characters it replaces. It only narrows the candidates — the cwd basename still decides.
const dirKey = (s) => s.replace(/[^A-Za-z0-9]/g, '-');

/** The leading HEAD_BYTES of a file as UTF-8 (the whole file when it is smaller); null when it cannot be read. */
function readHeadText(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, HEAD_BYTES, 0));
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

/**
 * The file's lines from its head on, read HEAD_BYTES at a time and never past `capBytes`, so a caller that stops early leaves the rest unread. The last
 * line may have no newline, or be cut by the cap. Throws when the file cannot be read.
 */
function* headLines(file, capBytes = Infinity) {
  const fd = fs.openSync(file, 'r');
  try {
    const decoder = new StringDecoder('utf8');
    const buf = Buffer.alloc(HEAD_BYTES);
    // The pieces of a line still open, joined only once its newline is found: a multi-MB line stays linear.
    let pos = 0, open = [];
    while (pos < capBytes) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      pos += n;
      const lines = decoder.write(buf.subarray(0, n)).split('\n');
      const rest = lines.pop();
      for (const line of lines) {
        yield open.length ? open.join('') + line : line;
        open = [];
      }
      open.push(rest);
    }
    yield open.join('') + decoder.end();
  } finally { fs.closeSync(fd); }
}

/**
 * First timestamp and first cwd of a transcript, each null when it has none, reading no further than the line that gives the second. No cap: a first
 * prompt with a big paste or a screenshot is one line of any length, and a session dropped for it would move the medians unseen (#869).
 */
function sessionHead(file) {
  let ts = null, cwd = null;
  try {
    for (const line of headLines(file)) {
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (!ts && typeof rec?.timestamp === 'string') ts = rec.timestamp;
      if (!cwd && typeof rec?.cwd === 'string') cwd = rec.cwd;
      if (ts && cwd) break;
    }
  } catch { /* unreadable: whatever was found so far */ }
  return { ts, cwd };
}

/* ------------------------------------------------ --latest */

/**
 * The transcript `--latest` analyzes: the newest whose first `cwd` equals `cwd` (both through normCwd), which is the `cwd` analyzeSession reports.
 * Each candidate's first `cwd` comes from its head window — a prefix of the file, so a `cwd` found there is the file's first. Only a file larger than
 * the window whose complete head lines carry no `cwd` is parsed in full; `fullParses` counts those, so a no-match run costs head reads, not the corpus.
 */
export function resolveLatest({ root, cwd }) {
  const here = normCwd(cwd);
  let fullParses = 0;
  for (const t of listTranscripts(root).sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    const text = readHeadText(t.file);
    if (text == null) continue;
    let first = headCwd(text);
    if (first == null && t.size > HEAD_BYTES) {
      fullParses++;
      first = analyzeSession(t.file, t.id)?.cwd ?? null;
    }
    if (first && normCwd(first) === here) return { match: { file: t.file, id: t.id }, fullParses };
  }
  return { match: null, fullParses };
}

/** The first non-empty string `cwd` among the window's parseable lines — analyzeSession's own rule — or null. A cut final line never parses. */
function headCwd(text) {
  for (const line of text.split('\n')) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec && typeof rec.cwd === 'string' && rec.cwd) return rec.cwd;
  }
  return null;
}

/**
 * A dotted path into a SessionAnalysis. An array segment is a numeric index or, for the keyed lists, the element whose `tool` (byTool) or `type`
 * (bySubagent) equals it — `byTool.Bash.count`. Null unless it lands on a finite number, so a tool the session never called is missing, never 0.
 */
export function resolveField(obj, fieldPath) {
  let cur = obj;
  for (const seg of fieldPath.split('.')) {
    if (Array.isArray(cur)) cur = /^\d+$/.test(seg) ? cur[Number(seg)] : cur.find(e => e && (e.tool === seg || e.type === seg));
    else cur = cur && typeof cur === 'object' ? cur[seg] : undefined;
    if (cur === undefined || cur === null) return null;
  }
  return typeof cur === 'number' && Number.isFinite(cur) ? cur : null;
}

/**
 * The project's main-session transcripts on each side of `since` (YYYY-MM-DD, UTC), with `fieldPath` read from each. After = sessions starting
 * after the end of that day, oldest first, capped at COMPARE_CAP; before = as many sessions as after has (at least COMPARE_MIN_BEFORE, same cap)
 * immediately preceding it — a session starting on `since` itself is before. `unplaced` counts the transcripts in the project's folders that neither side
 * can hold: no `cwd`, or this project's `cwd` with no usable timestamp. Throws when no session yields a number for the path.
 *
 * `split` lists the sessions left out because their id has a transcript in more than one folder: one that entered a git worktree midway can go on in a second
 * file, and either file alone measures half a session (#943). `date` is the start of the earliest copy.
 *
 * Only `<root>/<dir>/*.jsonl` is listed, so subagent transcripts (under `<dir>/<session>/subagents/`) never count. The dir-name prefilter and
 * the head read keep it to one full analysis per selected session: for claude-agents-dashboard (353 of 2,291 transcripts on this machine) 0.7–2.5 s warm,
 * 12 s on a cold disk cache, measured 2026-10-28.
 */
export function compareSessions({ root, project, since, fieldPath }) {
  const sinceEnd = Date.parse(`${since}T00:00:00Z`) + DAY_MS;
  const key = '-' + dirKey(project);
  const sessions = [], split = [], copies = new Map();
  let unplaced = 0;
  for (const { id, file } of listTranscripts(root)) copies.set(id, [...(copies.get(id) ?? []), file]);
  for (const [id, files] of copies) {
    let isSplit = false;
    for (const file of files) {
      if (!dirKey(path.basename(path.dirname(file))).endsWith(key)) continue;
      const head = sessionHead(file);
      if (head.cwd && path.basename(normCwd(head.cwd)) !== project) continue;
      if (head.cwd && files.length > 1) { isSplit = true; break; }
      const start = Date.parse(head.ts);
      if (!head.cwd || !Number.isFinite(start)) { unplaced++; continue; }
      sessions.push({ file, id, start, startedAt: head.ts });
    }
    if (!isSplit) continue;
    const starts = files.map(f => sessionHead(f).ts).filter(ts => Number.isFinite(Date.parse(ts))).sort((a, b) => Date.parse(a) - Date.parse(b));
    if (starts.length) split.push({ session: id, date: starts[0].slice(0, 10) });
    else unplaced++;
  }
  split.sort((a, b) => a.date.localeCompare(b.date) || a.session.localeCompare(b.session));
  sessions.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));

  const afterAll = sessions.filter(s => s.start >= sinceEnd);
  const beforeAll = sessions.filter(s => s.start < sinceEnd);
  const after = afterAll.slice(0, COMPARE_CAP);
  const before = beforeAll.slice(-Math.min(COMPARE_CAP, Math.max(after.length, COMPARE_MIN_BEFORE)));

  const side = (picked) => {
    const values = [], missing = [];
    for (const s of picked) {
      const a = analyzeSession(s.file, s.id);
      const v = a ? resolveField(a, fieldPath) : null;
      if (v == null) missing.push({ session: s.id, date: s.startedAt.slice(0, 10) });
      else values.push({ session: s.id, date: s.startedAt.slice(0, 10), value: v });
    }
    return { n: values.length, median: values.length ? median(values.map(v => v.value)) : null, values, missing };
  };
  const result = { project, since, field: fieldPath, cap: COMPARE_CAP, unplaced, split, before: side(before), after: side(after) };
  if (!result.before.n && !result.after.n) {
    const left = [
      ...(unplaced ? [`${unplaced} in its folders could not be placed: no cwd or no timestamp`] : []),
      ...(split.length ? [`${split.length} split over two folders`] : [])
    ];
    throw new Error(sessions.length
      ? `field path ${fieldPath} resolved to a number in none of the ${before.length + after.length} sessions compared`
      : `no main-session transcripts found for project ${project}${left.length ? ` (${left.join('; ')})` : ''}`);
  }
  return result;
}

/* ------------------------------------------------ section size against a byte budget (`--budget`) */

// Measures one section of a CLAUDE.md — by default the global §Learnings, the surface every session of every project pays for — so a promotion can see
// whether it fits before it lands, and name what to merge or displace when it does not. Kaizen-only and read-only, like `--trend`.

const BUDGET_DEFAULTS = { heading: '## Learnings', bytes: 4000 };
const HEADING_RE = /^(#{1,6})\s/;
const bytesOf = (s) => Buffer.byteLength(s, 'utf8');

/** The section is the heading line through the line before the next heading of the same or higher level (fewer or equal `#`), or EOF; a line inside
 *  a fenced code block is neither a heading nor a bullet. `rules` are its top-level bullets, each running to the next top-level bullet, heading or section
 *  end with trailing blank lines dropped, largest first — so a displacement candidate can be named without re-reading the file. */
function measureSection(text, heading, budget) {
  const lines = String(text).split(/(?<=\n)/);
  const want = heading.trim();
  const level = HEADING_RE.exec(want)[1].length;
  const scan = fenceScan();
  const outside = lines.map(l => scan(l) === 'text');
  const start = lines.findIndex((l, i) => outside[i] && l.trimEnd() === want);
  if (start < 0) return { section: false, bytes: 0, budget, remaining: budget, over: false, rules: [] };
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const h = outside[i] && HEADING_RE.exec(lines[i]);
    if (h && h[1].length <= level) { end = i; break; }
  }
  const body = lines.slice(start, end);
  const rules = [];
  let cur = null;
  for (let i = 1; i < body.length; i++) {
    const l = body[i], sample = !outside[start + i];
    if (!sample && /^[-*+]\s/.test(l)) { cur = [l]; rules.push(cur); }
    else if (!sample && HEADING_RE.test(l)) cur = null;
    else if (cur) cur.push(l);
  }
  const sized = rules.map(r => {
    while (r.length > 1 && !r.at(-1).trim()) r.pop();
    return { first: r[0].replace(/^[-*+]\s+/, '').replace(/\s+/g, ' ').trim().slice(0, 60), bytes: bytesOf(r.join('')) };
  }).sort((a, b) => b.bytes - a.bytes);
  const bytes = bytesOf(body.join(''));
  return { section: true, bytes, budget, remaining: budget - bytes, over: bytes > budget, rules: sized };
}

/* ------------------------------------------------ the last N runs of one skill (`--skill`) */

// `/kaizen skill <name>` improves a skill from evidence: the newest finished sessions that ran it, each read with analyzeSession plus one more walk
// for what a single post-mortem does not need — what loaded before the first turn, which errors repeat, which tool output fed the context, and an
// optional outcome the skill's own contract prints. Kaizen-only, like `--trend`. The judgement (classifying outcomes, ranking fixes) stays in SKILL.md.

const SKILL_DEFAULT_LIMIT = 50;
// A transcript written this recently may be a session still running — possibly the one asking — so it is not a finished run yet.
const SKILL_ACTIVE_MS = 5 * 60_000;
// The first prompt sits a few records in, but a hook's output or an older transcript's preload can come first; past 1 MiB it is not a skill run.
const SKILL_HEAD_CAP = 1024 * 1024;
// A request in plain words ("lets run a deep audit") is a run when the reply loads the skill early: in 9 of 10 real /audit runs the Skill call was in
// the reply's first turn (2026-11-25). Three turns leaves room for a look-around first without counting a skill the session reached for later.
const SKILL_REPLY_TURNS = 3;
const SKILL_TOP = 20;
const ANYWHERE_PROGRESS_EVERY = 500;
const COMMAND_NAME_RE = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/;
const COMMAND_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/;
const SLASH_RE = /^\s*\/([A-Za-z0-9_.:-]+)(?:\s+([\s\S]*))?$/;
// What a person did: words, a skill or prompt command, or a `!` command, which the model answers too.
const PERSON_KINDS = new Set(['typed', 'command', 'shell']);
// Attachment fields that carry the text the model sees; the rest (names, digests, hook commands, stdout already folded into `content`) is bookkeeping.
const PRELOAD_TEXT_KEYS = new Set(['content', 'addedLines', 'systemPrompt', 'context', 'snapshot', 'text', 'date', 'prompt']);

/**
 * The text a person typed, without the reminders around it, or null for anything else: a meta record, a tool result, a compaction summary, a subagent's turn,
 * a local command's echo, a harness notice.
 */
function typedPrompt(rec) {
  if (!rec || rec.isMeta === true || rec.isSidechain === true || rec.isCompactSummary === true || !isConversationRecord(rec)) return null;
  const msg = rec.message;
  if (!msg || msg.role !== 'user') return null;
  if (Array.isArray(msg.content) && msg.content.some(b => b && b.type === 'tool_result')) return null;
  const t = userText(msg);
  return PERSON_KINDS.has(turnKind(t)) ? cutReminders(t).trim() : null;
}

/**
 * How the session started the skill, read in chunks from the head: `{ via: 'prompt', args }` when the first typed prompt invokes it, `{ via:
 * 'skill-tool', args }` when that prompt is plain words and the reply's first SKILL_REPLY_TURNS turns call the Skill tool for it; null otherwise,
 * or when an assistant turn or the cap comes before any prompt. A typed slash command for another skill is that skill's run, whatever it loads next.
 */
function skillInvocation(file, skill) {
  let prompted = false;
  const turns = new Set();
  try {
    for (const line of headLines(file, SKILL_HEAD_CAP)) {
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const t = typedPrompt(rec);
      if (t != null) {
        if (prompted) return null;
        const inv = parseInvocation(t);
        if (inv) return invokesSkill(inv.command, skill) ? { via: 'prompt', args: inv.args } : null;
        prompted = true;
        continue;
      }
      if (!(rec && rec.message && rec.message.role === 'assistant' && rec.isSidechain !== true && isConversationRecord(rec))) continue;
      if (!prompted) return null;
      turns.add(rec.message.id ?? `#${turns.size}`);
      if (turns.size > SKILL_REPLY_TURNS) return null;
      for (const b of Array.isArray(rec.message.content) ? rec.message.content : []) {
        if (b && b.type === 'tool_use' && b.name === 'Skill' && typeof b.input?.skill === 'string' && invokesSkill(b.input.skill, skill)) {
          return { via: 'skill-tool', args: typeof b.input.args === 'string' ? b.input.args.trim() : '' };
        }
      }
    }
    return null;
  } catch { return null; }
}

/** The command a prompt ran: `/x` in the tags of a slash command the harness expanded, or plain `/x args` text. A sentence that quotes a tag ran none. */
function parseInvocation(text) {
  const kind = turnKind(text);
  if (kind === 'command') {
    const m = COMMAND_NAME_RE.exec(text), a = COMMAND_ARGS_RE.exec(text);
    return m ? { command: m[1], args: a ? a[1].trim() : '' } : null;
  }
  const s = kind === 'typed' ? SLASH_RE.exec(text) : null;
  return s ? { command: s[1], args: (s[2] ?? '').trim() } : null;
}

const bareName = (s) => s.slice(s.lastIndexOf(':') + 1);
/** `plugin:skill` matches itself and the bare `/skill`; a bare name matches it under any plugin. */
function invokesSkill(command, skill) {
  return skill.includes(':') ? command === skill || command === bareName(skill) : bareName(command) === skill;
}

/**
 * `--anywhere`'s raw-text prefilter: whether a transcript can hold an invocation of `skill`, without parsing it. The skill's name alone says nothing — it
 * stands in the `skill_listing` of every session that has the skill installed — so this looks for the three shapes `skillInvocationAnywhere` accepts: a
 * `"skill"` input, a `<command-name>` tag, a `content` or `text` string that starts with `/name`, reminders around it aside. It may let too much through
 * (any plugin's prefix, a quoted tag), never too little; white space inside a JSON string may stand as an escape.
 */
function invocationPattern(skill) {
  const name = bareName(skill).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ws = String.raw`(?:\s|\\[nrtf]|\\u[0-9a-fA-F]{4})`;
  return new RegExp([
    String.raw`"skill"\s*:\s*"(?:[^"]*:)?${name}"`,
    String.raw`<command-name>${ws}*/?(?:[^<\s]*:)?${name}${ws}*</command-name>`,
    String.raw`(?:"(?:content|text)"\s*:\s*"|</system-reminder>)${ws}*/(?:[A-Za-z0-9_.:-]*:)?${name}(?="|${ws}|<system-reminder>)`
  ].join('|'));
}

/** A main-chain conversation record: not a subagent's, not a compaction summary, not an api-request-blob replay. */
const isMainTurn = (rec) => !!rec && typeof rec === 'object' && rec.isSidechain !== true && rec.isCompactSummary !== true && isConversationRecord(rec) && !!rec.message;

/**
 * `--anywhere`: the first main-chain record anywhere in the transcript that invokes `skill` — a typed prompt (`via: 'prompt'`) or a Skill tool call
 * (`via: 'skill-tool'`) — as `{ via, args, line, at, invocations }`, or null. `line` is that record's 0-based line index, `at` its timestamp (or null),
 * and `invocations` counts distinct invocations: Skill calls by tool_use id, so a turn written in several copies counts once, plus matching typed prompts.
 * A typed slash command for another skill does not end the search — a mid-session run comes after other skills by definition.
 */
function skillInvocationAnywhere(text, skill) {
  let first = null;
  const uses = new Set(), prompts = new Set();
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let rec;
    try { rec = JSON.parse(trimmed); } catch { continue; }
    if (!isMainTurn(rec)) continue;
    const at = typeof rec.timestamp === 'string' ? rec.timestamp : null;
    const t = typedPrompt(rec);
    if (t != null) {
      const inv = parseInvocation(t);
      if (inv && invokesSkill(inv.command, skill)) {
        prompts.add(typeof rec.uuid === 'string' ? rec.uuid : `#${i}`);
        first ??= { via: 'prompt', args: inv.args, line: i, at };
      }
      continue;
    }
    if (rec.message.role !== 'assistant' || !Array.isArray(rec.message.content)) continue;
    for (const b of rec.message.content) {
      if (!(b && b.type === 'tool_use' && b.name === 'Skill' && typeof b.input?.skill === 'string' && invokesSkill(b.input.skill, skill))) continue;
      uses.add(typeof b.id === 'string' ? b.id : `#${i}`);
      first ??= { via: 'skill-tool', args: typeof b.input.args === 'string' ? b.input.args.trim() : '', line: i, at };
    }
  }
  return first && { ...first, invocations: uses.size + prompts.size };
}

/** A typed prompt's identity across a compaction's replay: its uuid, else its text. */
const promptKey = (rec, t) => (typeof rec.uuid === 'string' ? rec.uuid : `text:${t}`);

/**
 * What the main chain wrote before line `start`: message.ids and typed-prompt keys (uuid, else the text). A compaction writes that prefix
 * again after its boundary with the same ids, so the slice walks skip anything keyed here — the invoking record's own message.id and prompt excepted,
 * since a turn split over several records may put an earlier block of it just before `start`.
 */
function prefixKeys(lines, start) {
  const msgIds = new Set(), prompts = new Set();
  for (let i = 0; i <= start && i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let rec;
    try { rec = JSON.parse(trimmed); } catch { continue; }
    if (!isMainTurn(rec)) continue;
    if (i === start) {
      if (typeof rec.message.id === 'string') msgIds.delete(rec.message.id);
      const t = typedPrompt(rec);
      if (t != null) prompts.add(promptKey(rec, t));
      continue;
    }
    const t = typedPrompt(rec);
    if (t != null) { prompts.add(promptKey(rec, t)); continue; }
    if (rec.message.role === 'assistant' && typeof rec.message.id === 'string' && rec.message.id) msgIds.add(rec.message.id);
  }
  // `firstSeen` adds as it checks, so a prompt typed inside the slice that a later compaction writes again also counts once.
  const firstSeen = (rec, t) => { const k = promptKey(rec, t); if (prompts.has(k)) return false; prompts.add(k); return true; };
  return { msgIds, firstSeen };
}

/**
 * The `--anywhere` slice from line `start` on, over main-chain records: usage by the server's main-transcript rule — a turn is spent on its first record,
 * so a compaction replay counts once — turns and models from the records that added usage (analyzeSession's rule), tool calls by distinct tool_use id,
 * every tool_use id the slice emitted (the subagent attribution key), and the last timestamp. A replayed copy of a pre-invocation record (`prefixKeys`) adds
 * nothing.
 */
function sliceFacts(text, start) {
  const tally = createTally();
  const uses = new Set(), models = new Set(), toolCalls = {};
  let turns = 0, lastTs = null;
  const lines = text.split('\n');
  const pre = prefixKeys(lines, start);
  for (let i = start; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let rec;
    try { rec = JSON.parse(trimmed); } catch { continue; }
    if (rec && typeof rec.timestamp === 'string' && (!lastTs || rec.timestamp > lastTs)) lastTs = rec.timestamp;
    if (!isMainTurn(rec) || rec.message.role !== 'assistant') continue;
    if (typeof rec.message.id === 'string' && pre.msgIds.has(rec.message.id)) continue;
    const before = combinedOf(tally);
    onMainRecord(tally, rec);
    if (combinedOf(tally) > before) {
      turns++;
      if (typeof rec.message.model === 'string' && rec.message.model) models.add(rec.message.model);
    }
    for (const b of Array.isArray(rec.message.content) ? rec.message.content : []) {
      if (!(b && b.type === 'tool_use' && typeof b.name === 'string')) continue;
      if (typeof b.id === 'string') { if (uses.has(b.id)) continue; uses.add(b.id); }
      toolCalls[b.name] = (toolCalls[b.name] ?? 0) + 1;
    }
  }
  return { main: totalsOf(tally), turns, models: [...models], toolCalls, uses, lastTs };
}

function leafChars(v) {
  if (typeof v === 'string') return v.length;
  if (Array.isArray(v)) return v.reduce((s, x) => s + leafChars(x), 0);
  return v && typeof v === 'object' ? Object.values(v).reduce((s, x) => s + leafChars(x), 0) : 0;
}
function attachmentChars(a) {
  if (Array.isArray(a)) return a.reduce((s, x) => s + attachmentChars(x), 0);
  if (!a || typeof a !== 'object') return 0;
  let n = 0;
  for (const [k, v] of Object.entries(a)) n += PRELOAD_TEXT_KEYS.has(k) ? leafChars(v) : typeof v === 'object' ? attachmentChars(v) : 0;
  return n;
}

/** Digits and digit-bearing hex runs fold to N so `Exit code 1` and `Exit code 2` are one error; the first 100 characters are the group key. */
function normalizeError(text) {
  return text.replace(/<\/?tool_use_error>/g, '').replace(/\s+/g, ' ').trim()
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{4,}\b/gi, 'N').replace(/\d+/g, 'N').slice(0, 100);
}

function sinkKey(call) {
  if (!call) return 'unknown';
  const input = call.input || {};
  if (call.name === 'Read' && typeof input.file_path === 'string') return `Read:${path.basename(input.file_path)}`;
  if (call.name === 'Skill' && typeof input.skill === 'string') return `Skill:${input.skill}`;
  return call.name;
}

/**
 * The walk analyzeSession does not do: preload before the first turn, typed prompts, error messages, output per sink, and the outcome capture.
 * `start` (line index) begins the walk at an `--anywhere` invocation: earlier records count for nothing, and a result whose call came before it is not a
 * slice sink; with `anywhere`, the invoking prompt itself is not counted in userPrompts, and a compaction's replay of the records before `start`
 * (`prefixKeys`) counts for nothing either. `sidechain` keeps a subagent's own records (`--subagent`).
 */
function skillSessionFacts(text, outcomeRe, { start = 0, anywhere = false, sidechain = false } = {}) {
  const preload = new Map();
  const addPreload = (kind, chars) => {
    const p = preload.get(kind) ?? { kind, count: 0, chars: 0 };
    p.count++; p.chars += chars; preload.set(kind, p);
  };
  const pending = new Map(), seenUse = new Set(), seenResult = new Set(), sinks = new Map(), errors = [], preSlice = new Set();
  let firstTurnCtx = null, userPrompts = 0, outcome = null;
  const capture = (t) => {
    if (!outcomeRe || outcome !== null) return;
    const m = outcomeRe.exec(t);
    if (m) outcome = m[1] ?? m[0];
  };

  const lines = text.split('\n');
  const pre = anywhere ? prefixKeys(lines, start) : null;
  // Without `pre`, a compaction that replays a typed prompt under its own uuid would count it twice (#751).
  const seenPrompts = new Set();
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let rec;
    try { rec = JSON.parse(trimmed); } catch { continue; }
    if (!rec || typeof rec !== 'object' || (rec.isSidechain === true && !sidechain) || rec.compactMetadata || rec.isCompactSummary === true) continue;
    if (i < start) {
      for (const b of Array.isArray(rec.message?.content) ? rec.message.content : []) if (b && b.type === 'tool_use' && typeof b.id === 'string') preSlice.add(b.id);
      continue;
    }
    if (pre && rec.message?.role === 'assistant' && typeof rec.message.id === 'string' && pre.msgIds.has(rec.message.id)) continue;
    const before = firstTurnCtx === null;
    if (rec.type === 'attachment' && rec.attachment && typeof rec.attachment === 'object') {
      if (!before) continue;
      const a = rec.attachment;
      const kind = typeof a.type === 'string' ? a.type : 'unknown';
      addPreload(kind.startsWith('hook_') && typeof a.hookName === 'string' ? `${kind}:${a.hookName}` : kind, attachmentChars(a));
      continue;
    }
    // Claude Code 2.1.302+ writes each request's system prompt as a blob; only the first request's counts as preload.
    if (rec.type === 'api-request-blob' && rec.message && rec.message.role === 'system') {
      if (before && !preload.has('system_prompt')) addPreload('system_prompt', contentText(rec.message.content).length);
      continue;
    }
    if (!isConversationRecord(rec) || !rec.message) continue;
    const msg = rec.message;
    if (msg.role === 'assistant') {
      const u = msg.usage;
      if (before && u && typeof u === 'object') {
        const ctx = num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens);
        if (ctx > 0) firstTurnCtx = ctx;
      }
      if (!Array.isArray(msg.content)) continue;
      for (const b of msg.content) {
        if (b && b.type === 'tool_use' && typeof b.id === 'string' && !seenUse.has(b.id)) { seenUse.add(b.id); pending.set(b.id, { name: b.name, input: b.input }); }
        else if (b && b.type === 'text' && typeof b.text === 'string') capture(b.text);
      }
    } else if (msg.role === 'user') {
      if (rec.isMeta === true) {
        if (before) { const t = contentText(msg.content); addPreload(t.startsWith('Base directory for this skill') ? 'skill_body' : 'meta', t.length); }
        continue;
      }
      const typed = typedPrompt(rec);
      if (typed != null) {
        if (pre ? i > start && pre.firstSeen(rec, typed) : !seenPrompts.has(promptKey(rec, typed)) && seenPrompts.add(promptKey(rec, typed))) userPrompts++;
        continue;
      }
      if (!Array.isArray(msg.content)) continue;
      for (const b of msg.content) {
        if (!b || b.type !== 'tool_result' || typeof b.tool_use_id !== 'string' || seenResult.has(b.tool_use_id) || preSlice.has(b.tool_use_id)) continue;
        seenResult.add(b.tool_use_id);
        const call = pending.get(b.tool_use_id);
        pending.delete(b.tool_use_id);
        const out = toolResultText(b);
        const key = sinkKey(call);
        const s = sinks.get(key) ?? { key, tool: call ? call.name : 'unknown', calls: 0, chars: 0 };
        s.calls++; s.chars += out.length; sinks.set(key, s);
        if (isErrorResult(b)) errors.push({ tool: call ? call.name : 'unknown', message: normalizeError(out) });
        capture(out);
      }
    }
  }
  return { preload: [...preload.values()], firstTurnCtx, userPrompts, errors, sinks: [...sinks.values()], outcome };
}

function skillRun(t, outcomeRe) {
  if (t.line != null) return anywhereRun(t, outcomeRe);
  const a = analyzeSession(t.file, t.id);
  let text;
  try { text = fs.readFileSync(t.file, 'utf8'); } catch { return null; }
  if (!a) return null;
  const f = skillSessionFacts(text, outcomeRe);
  const subs = readSubagentUsage(t.file);
  const sub = emptyTotals();
  for (const s of subs) addTotals(sub, s.usage);
  const main = { input: a.totals.input, cacheCreation: a.totals.cacheCreation, cacheRead: a.totals.cacheRead, output: a.totals.output, billableApprox: a.totals.billableApprox, combined: a.totals.combined };
  const preload = f.preload.map(p => ({ kind: p.kind, count: p.count, approxTokens: Math.round(p.chars / 4) })).sort((x, y) => y.approxTokens - x.approxTokens || x.kind.localeCompare(y.kind));
  const sinks = rankSinks(f.sinks);
  const row = {
    id: t.id, project: a.cwd ? path.basename(normCwd(a.cwd)) : null, startedAt: a.startedAt, durationMs: a.durationMs, args: t.args, via: t.via,
    userPrompts: f.userPrompts, humanContinued: f.userPrompts > 1, models: a.models, turns: a.perTurn.count,
    tokens: {
      main, subagents: { count: subs.length, input: sub.input, cacheCreation: sub.cacheCreation, cacheRead: sub.cacheRead, output: sub.output, billableApprox: sub.billableApprox, combined: sub.combined },
      billableApprox: main.billableApprox + sub.billableApprox, combined: main.combined + sub.combined
    },
    firstTurnCtx: f.firstTurnCtx, preload, preloadApproxTokens: preload.reduce((s, p) => s + p.approxTokens, 0),
    toolCalls: Object.fromEntries(a.byTool.map(x => [x.tool, x.count])), errors: f.errors.length,
    topSinks: sinks.slice(0, 3).map(s => ({ key: s.key, approxTokens: s.approxTokens }))
  };
  if (outcomeRe) row.outcome = f.outcome;
  return { row, errors: f.errors, sinks };
}

const kindsOf = (x) => ({ input: x.input, cacheCreation: x.cacheCreation, cacheRead: x.cacheRead, output: x.output, billableApprox: x.billableApprox, combined: x.combined });
const rankSinks = (ss) => ss.map(s => ({ key: s.key, tool: s.tool, calls: s.calls, approxTokens: Math.round(s.chars / 4) }))
  .sort((x, y) => y.approxTokens - x.approxTokens || x.key.localeCompare(y.key));

/** An `--anywhere` row: the slice from the first invocation, with the whole-session figure beside it. Fields are listed in the plan of #734. */
function anywhereRun(t, outcomeRe) {
  const a = analyzeSession(t.file, t.id);
  let text;
  try { text = fs.readFileSync(t.file, 'utf8'); } catch { return null; }
  if (!a) return null;
  const f = skillSessionFacts(text, outcomeRe, { start: t.line, anywhere: true });
  const sl = sliceFacts(text, t.line);
  const subs = readSubagentUsage(t.file);
  const all = emptyTotals(), sub = emptyTotals();
  let count = 0, unattributed = 0;
  for (const s of subs) {
    addTotals(all, s.usage);
    if (s.toolUseId == null) unattributed++;
    else if (sl.uses.has(s.toolUseId)) { addTotals(sub, s.usage); count++; }
  }
  const sinks = rankSinks(f.sinks);
  const dur = t.at && sl.lastTs ? Date.parse(sl.lastTs) - Date.parse(t.at) : null;
  const row = {
    id: t.id, project: a.cwd ? path.basename(normCwd(a.cwd)) : null, startedAt: t.at, durationMs: Number.isFinite(dur) ? dur : null, at: t.at,
    args: t.args, via: t.via, invocations: t.invocations,
    userPrompts: f.userPrompts, humanContinued: f.userPrompts > 0, models: sl.models, turns: sl.turns,
    tokens: {
      main: kindsOf(sl.main), subagents: { count, ...kindsOf(sub) },
      billableApprox: sl.main.billableApprox + sub.billableApprox, combined: sl.main.combined + sub.combined
    },
    wholeSession: { billableApprox: a.totals.billableApprox + all.billableApprox, combined: a.totals.combined + all.combined },
    subagentsUnattributed: unattributed,
    ctxAtInvocation: f.firstTurnCtx,
    toolCalls: sl.toolCalls, errors: f.errors.length,
    topSinks: sinks.slice(0, 3).map(s => ({ key: s.key, approxTokens: s.approxTokens }))
  };
  if (outcomeRe) row.outcome = f.outcome;
  return { row, errors: f.errors, sinks };
}

const medianOrNull = (xs) => { const v = xs.filter(x => typeof x === 'number'); return v.length ? median(v) : null; };
const tally = (keys) => keys.reduce((m, k) => (m[k] = (m[k] ?? 0) + 1, m), {});

/** Error groups keyed by tool + normalised message, counted per call and per `unit` (session or run), with up to three example ids. */
function errorGroups(runs, idOf, unit) {
  const errors = new Map();
  for (const { row, errors: es } of runs) for (const e of es) {
    const key = `${e.tool}\u0000${e.message}`;
    const g = errors.get(key) ?? { tool: e.tool, message: e.message, count: 0, ids: [] };
    g.count++;
    if (!g.ids.includes(idOf(row))) g.ids.push(idOf(row));
    errors.set(key, g);
  }
  return [...errors.values()]
    .sort((a, b) => b.count - a.count || b.ids.length - a.ids.length || a.tool.localeCompare(b.tool) || a.message.localeCompare(b.message))
    .slice(0, SKILL_TOP).map(g => ({ tool: g.tool, message: g.message, count: g.count, [unit]: g.ids.length, examples: g.ids.slice(0, 3) }));
}
function sinkGroups(runs) {
  const sinks = new Map();
  for (const { sinks: ss } of runs) for (const s of ss) {
    const g = sinks.get(s.key) ?? { key: s.key, tool: s.tool, calls: 0, approxTokens: 0 };
    g.calls += s.calls; g.approxTokens += s.approxTokens; sinks.set(s.key, g);
  }
  return [...sinks.values()].sort((a, b) => b.approxTokens - a.approxTokens || a.key.localeCompare(b.key)).slice(0, SKILL_TOP);
}

function skillSummary(runs, withOutcome, duplicates, anywhere = false) {
  const rows = runs.map(r => r.row);
  const starts = rows.map(r => r.startedAt).filter(Boolean).sort();
  const sumKinds = (pick) => {
    const t = { input: 0, cacheCreation: 0, cacheRead: 0, output: 0, billableApprox: 0, combined: 0 };
    for (const r of rows) for (const k of Object.keys(t)) t[k] += pick(r)[k];
    return t;
  };
  const toolCalls = {};
  for (const r of rows) for (const [k, n] of Object.entries(r.toolCalls)) toolCalls[k] = (toolCalls[k] ?? 0) + n;

  // An --anywhere row has no preload: what loaded before a mid-session invocation describes the session, not the skill.
  const preloadKinds = new Map();
  for (const r of rows) for (const p of r.preload ?? []) { if (!preloadKinds.has(p.kind)) preloadKinds.set(p.kind, []); preloadKinds.get(p.kind).push(p.approxTokens); }
  const ctxKey = anywhere ? 'ctxAtInvocation' : 'firstTurnCtx';

  const summary = {
    sessions: rows.length, duplicates, firstStartedAt: starts[0] ?? null, lastStartedAt: starts.at(-1) ?? null,
    projects: tally(rows.map(r => r.project ?? '(unknown)')), models: tally(rows.flatMap(r => r.models)),
    humanContinued: rows.filter(r => r.humanContinued).length,
    tokens: {
      main: sumKinds(r => r.tokens.main), subagents: { count: rows.reduce((s, r) => s + r.tokens.subagents.count, 0), ...sumKinds(r => r.tokens.subagents) },
      billableApprox: rows.reduce((s, r) => s + r.tokens.billableApprox, 0), combined: rows.reduce((s, r) => s + r.tokens.combined, 0)
    },
    median: {
      durationMs: medianOrNull(rows.map(r => r.durationMs)), billableApprox: medianOrNull(rows.map(r => r.tokens.billableApprox)),
      combined: medianOrNull(rows.map(r => r.tokens.combined)), [ctxKey]: medianOrNull(rows.map(r => r[ctxKey])),
      ...(anywhere ? {} : { preloadApproxTokens: medianOrNull(rows.map(r => r.preloadApproxTokens)) }), turns: medianOrNull(rows.map(r => r.turns)),
      toolCalls: medianOrNull(rows.map(r => Object.values(r.toolCalls).reduce((s, n) => s + n, 0)))
    },
    ...(anywhere ? {} : {
      preload: [...preloadKinds].map(([kind, xs]) => ({ kind, sessions: xs.length, medianApproxTokens: median(xs) }))
        .sort((a, b) => b.medianApproxTokens - a.medianApproxTokens || a.kind.localeCompare(b.kind))
    }),
    toolCalls,
    errors: errorGroups(runs, r => r.id, 'sessions'),
    sinks: sinkGroups(runs)
  };
  if (withOutcome) {
    const key = (r) => r.outcome ?? '(none)';
    summary.outcomes = tally(rows.map(key));
    summary.byOutcome = {};
    for (const k of Object.keys(summary.outcomes)) {
      const rs = rows.filter(r => key(r) === k);
      summary.byOutcome[k] = {
        sessions: rs.length, medianDurationMs: medianOrNull(rs.map(r => r.durationMs)), medianBillable: medianOrNull(rs.map(r => r.tokens.billableApprox)),
        medianCombined: medianOrNull(rs.map(r => r.tokens.combined)),
        [anywhere ? 'medianCtxAtInvocation' : 'medianFirstTurnCtx']: medianOrNull(rs.map(r => r[ctxKey]))
      };
    }
  }
  return summary;
}

/** Whole-file text of a transcript that holds `needle`, else null (unreadable included). The bytes are searched first, so most files are never decoded. */
function textHolding(file, needle) {
  try { const buf = fs.readFileSync(file); return buf.includes(needle) ? buf.toString('utf8') : null; } catch { return null; }
}

/** Whole-file text of a transcript, or null when unreadable. */
function readText(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } }

/**
 * The newest `limit` finished sessions under `root` whose first typed prompt invokes `skill`, by transcript mtime, newest first. A transcript written in
 * the last five minutes is left out as possibly live (`skippedActive`). `outcome` is a regex source: each row's `outcome` is its first capture group
 * (or the whole match) from the first tool result or assistant text that matches, and the summary tallies them.
 * A session that entered a worktree midway can have its transcript in two project folders: the newest copy that invokes the skill stands for the
 * session, live or not, and `duplicates` counts the older copies passed over.
 * `anywhere` widens the cohort to every session that invokes the skill at any point on the main chain, each costed from its first invocation on (the
 * slice) with the whole-session figure beside it. The whole file is read — there is no head cap — but only one that can hold an invocation is parsed
 * (`invocationPattern`). `progress`, when given, gets one line per ANYWHERE_PROGRESS_EVERY files read.
 */
export function reviewSkill({ root, skill, limit = SKILL_DEFAULT_LIMIT, outcome = null, now = Date.now(), anywhere = false, progress = null }) {
  const outcomeRe = outcome == null ? null : new RegExp(outcome);
  const cands = listTranscripts(root).sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id));
  const picked = [], seen = new Set();
  const bare = bareName(skill), pattern = invocationPattern(skill);
  let scanned = 0, skippedActive = 0, duplicates = 0;
  for (const t of cands) {
    if (picked.length >= limit) break;
    if (anywhere && progress && scanned > 0 && scanned % ANYWHERE_PROGRESS_EVERY === 0) {
      progress(`read ${scanned} of ${cands.length} transcripts, ${picked.length} ${picked.length === 1 ? 'run' : 'runs'} found`);
    }
    scanned++;
    if (seen.has(t.id)) { duplicates++; continue; }
    let inv;
    if (anywhere) {
      const text = textHolding(t.file, bare);
      inv = text != null && pattern.test(text) ? skillInvocationAnywhere(text, skill) : null;
    } else inv = skillInvocation(t.file, skill);
    if (!inv) continue;
    seen.add(t.id);
    if (now - t.mtimeMs < SKILL_ACTIVE_MS) { skippedActive++; continue; }
    picked.push({ ...t, ...inv });
  }
  const runs = picked.map(t => skillRun(t, outcomeRe)).filter(Boolean);
  const notes = [
    'tokens.billableApprox = input + output + cacheCreation, main plus subagents; combined adds cacheRead. Subagents are every transcript under <session>/subagents/, each summed once per message.id.',
    'firstTurnCtx is measured (input + cache_creation + cache_read of the first assistant turn). preload[].approxTokens is estimated — the text-bearing fields of each record before that turn at chars ÷ 4 — so firstTurnCtx minus preloadApproxTokens is roughly the tool schemas and any system prompt the transcript did not record.',
    'via is how the run started: "prompt" (a typed /skill) or "skill-tool" (a request in plain words the reply answered by calling the Skill tool). A skill-tool run loads the skill body after the first turn, so its firstTurnCtx and preload carry no skill_body — compare preload within one via, not across.',
    'durationMs runs from the first to the last record, so a session a person continued (humanContinued) reads long; judge time on the others.',
    'sinks and topSinks size each tool result at chars ÷ 4; errors fold digits and hex runs to N and key on the first 100 characters.',
    'A session whose transcript is in two project folders is one row, read from its newest copy; duplicates counts the older copies passed over.'
  ];
  if (anywhere) {
    notes[0] = 'tokens cover the slice from the first invocation to the end of the transcript: main-chain usage once per message.id, plus the subagents whose .meta.json toolUseId names a tool_use inside the slice. A subagent with no sidecar cannot be placed and is left out (subagentsUnattributed counts it). billableApprox = input + output + cacheCreation; combined adds cacheRead.';
    notes[1] = 'ctxAtInvocation is measured (input + cache_creation + cache_read of the first assistant turn at or after the invocation). wholeSession is the whole-session total, main plus every subagent — the default cohort\'s figure, for context; never compare a slice with it as if they were the same unit.';
    notes[2] = 'via names how the FIRST invocation was made: "prompt" (a typed /skill) or "skill-tool" (a Skill tool call). invocations counts distinct invocations; a session that ran the skill twice is one row sliced from the first. userPrompts counts typed prompts after the invocation, so humanContinued is userPrompts > 0.';
    notes[3] = 'startedAt and at are the invocation record\'s timestamp; durationMs runs from it to the last record, so a session a person continued (humanContinued) reads long; judge time on the others.';
  }
  return {
    skill, limit, outcome, ...(anywhere ? { anywhere: true } : {}), scanned, skippedActive, duplicates,
    summary: skillSummary(runs, outcomeRe != null, duplicates, anywhere),
    sessions: runs.map(r => r.row),
    notes
  };
}

/* ------------------------------------------------ one named subagent type, per run (`--subagent`) */

// `/kaizen skill` for a skill that dispatches a named subagent (doc-review's doc-reviewer) also reviews the subagent's own runs: one row per run, read
// from its transcript and `.meta.json` sidecar alone. These agents end with an empty final text — the verdict lives in their SubagentHandback call.
const HANDBACK_CAP = 500;

/** Every `<root>/<project>/<session>/subagents/agent-<id>.meta.json`, as the paths beside it. */
function listSubagentMetas(root) {
  const out = [];
  const dirsOf = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { return []; } };
  for (const project of dirsOf(root)) {
    for (const session of dirsOf(path.join(root, project))) {
      const sub = path.join(root, project, session, SUBAGENT_DIR);
      let names;
      try { names = fs.readdirSync(sub); } catch { continue; }
      for (const name of names) {
        const m = /^agent-(.+)\.meta\.json$/.exec(name);
        if (m) out.push({ meta: path.join(sub, name), file: path.join(sub, `agent-${m[1]}.jsonl`), agentId: m[1], sessionId: session });
      }
    }
  }
  return out;
}

/** The facts of one run's own transcript that neither analyzeSession nor skillSessionFacts gives: models, turns, reads, the handback, the first timestamp. */
function subagentWalk(text) {
  const models = new Set(), turnIds = new Set(), readCalls = new Map(), seenResult = new Set();
  const reads = { whole: 0, ranged: 0, wholeChars: 0, rangedChars: 0 };
  let handback = null, firstTs = null, anon = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try { rec = JSON.parse(trimmed); } catch { continue; }
    if (!rec || typeof rec !== 'object') continue;
    if (firstTs == null && typeof rec.timestamp === 'string') firstTs = rec.timestamp;
    if (!isConversationRecord(rec) || !rec.message) continue;
    const msg = rec.message;
    if (msg.role === 'assistant') {
      turnIds.add(typeof msg.id === 'string' && msg.id ? msg.id : `#anon${anon++}`);
      if (typeof msg.model === 'string' && msg.model) models.add(msg.model);
      for (const b of Array.isArray(msg.content) ? msg.content : []) {
        if (!b || b.type !== 'tool_use') continue;
        if (b.name === 'Read' && typeof b.id === 'string') {
          const input = b.input && typeof b.input === 'object' ? b.input : {};
          readCalls.set(b.id, input.offset !== undefined || input.limit !== undefined);
        }
        if (b.name === 'SubagentHandback' && typeof b.input?.message === 'string') handback = b.input.message;
      }
    } else if (msg.role === 'user' && Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (!b || b.type !== 'tool_result' || typeof b.tool_use_id !== 'string' || seenResult.has(b.tool_use_id) || !readCalls.has(b.tool_use_id)) continue;
        seenResult.add(b.tool_use_id);
        const chars = toolResultText(b).length;
        if (readCalls.get(b.tool_use_id)) { reads.ranged++; reads.rangedChars += chars; } else { reads.whole++; reads.wholeChars += chars; }
      }
    }
  }
  return {
    models: [...models], turns: turnIds.size, handback, firstTs,
    reads: { whole: reads.whole, ranged: reads.ranged, wholeApproxTokens: Math.round(reads.wholeChars / 4), rangedApproxTokens: Math.round(reads.rangedChars / 4) }
  };
}

function subagentRun(c, text, outcomeRe) {
  const a = analyzeSession(c.file, c.agentId, { sidechain: true });
  if (!a) return null;
  const f = skillSessionFacts(text, null, { sidechain: true });
  const w = subagentWalk(text);
  const sinks = rankSinks(f.sinks);
  const meta = c.metaJson;
  const str = (v) => (typeof v === 'string' && v ? v : null);
  const row = {
    agentId: c.agentId, sessionId: c.sessionId, project: a.cwd ? path.basename(normCwd(a.cwd)) : null, startedAt: a.startedAt, durationMs: a.durationMs,
    description: str(meta.description), finished: typeof meta.finished === 'boolean' ? meta.finished : null,
    requestedModel: str(meta.model) ?? str(meta.pickedEffortModel),
    models: w.models, tokens: kindsOf(sumSubagentTranscript(text)), turns: w.turns,
    toolCalls: Object.fromEntries(a.byTool.map(x => [x.tool, x.count])), errors: f.errors.length,
    reads: w.reads, tokenTurns: a.contextLifetime.tokenTurns,
    topSinks: sinks.slice(0, 3).map(s => ({ key: s.key, approxTokens: s.approxTokens })),
    handback: w.handback == null ? null : w.handback.slice(0, HANDBACK_CAP)
  };
  if (outcomeRe) {
    const m = w.handback == null ? null : outcomeRe.exec(w.handback);
    row.outcome = m ? (m[1] ?? m[0]) : null;
  }
  return { row, errors: f.errors, sinks };
}

function subagentSummary(runs, withOutcome, duplicates, skippedActive) {
  const rows = runs.map(r => r.row);
  const starts = rows.map(r => r.startedAt).filter(Boolean).sort();
  const tokens = { input: 0, cacheCreation: 0, cacheRead: 0, output: 0, billableApprox: 0, combined: 0 };
  const reads = { whole: 0, ranged: 0, wholeApproxTokens: 0, rangedApproxTokens: 0 };
  const toolCalls = {};
  for (const r of rows) {
    for (const k of Object.keys(tokens)) tokens[k] += r.tokens[k];
    for (const k of Object.keys(reads)) reads[k] += r.reads[k];
    for (const [k, n] of Object.entries(r.toolCalls)) toolCalls[k] = (toolCalls[k] ?? 0) + n;
  }
  const summary = {
    runs: rows.length, duplicates, skippedActive, firstStartedAt: starts[0] ?? null, lastStartedAt: starts.at(-1) ?? null,
    projects: tally(rows.map(r => r.project ?? '(unknown)')), models: tally(rows.flatMap(r => r.models)),
    tokens,
    median: {
      durationMs: medianOrNull(rows.map(r => r.durationMs)), billableApprox: medianOrNull(rows.map(r => r.tokens.billableApprox)),
      combined: medianOrNull(rows.map(r => r.tokens.combined)), turns: medianOrNull(rows.map(r => r.turns)),
      toolCalls: medianOrNull(rows.map(r => Object.values(r.toolCalls).reduce((s, n) => s + n, 0))), tokenTurns: medianOrNull(rows.map(r => r.tokenTurns))
    },
    reads, toolCalls,
    errors: errorGroups(runs, r => r.agentId, 'runs'),
    sinks: sinkGroups(runs)
  };
  if (withOutcome) {
    const key = (r) => r.outcome ?? '(none)';
    summary.outcomes = tally(rows.map(key));
    summary.byOutcome = {};
    for (const k of Object.keys(summary.outcomes)) {
      const rs = rows.filter(r => key(r) === k);
      summary.byOutcome[k] = {
        runs: rs.length, medianDurationMs: medianOrNull(rs.map(r => r.durationMs)), medianBillable: medianOrNull(rs.map(r => r.tokens.billableApprox)),
        medianCombined: medianOrNull(rs.map(r => r.tokens.combined))
      };
    }
  }
  return summary;
}

/**
 * The newest `limit` finished runs of the subagent type `agentType` under `root`: every `<project>/<session>/subagents/agent-*.meta.json` whose
 * `agentType` is exactly the argument, newest first by its transcript's mtime. A run written in the last five minutes is left out (`skippedActive`);
 * a run copied under two sessions (same agentId and first timestamp) is kept once (`duplicates`). `outcome` is a regex source matched against the
 * full SubagentHandback message only; `scanned` counts the meta files read.
 */
export function reviewSubagent({ root, agentType, limit = SKILL_DEFAULT_LIMIT, outcome = null, now = Date.now() }) {
  const outcomeRe = outcome == null ? null : new RegExp(outcome);
  const metas = listSubagentMetas(root);
  const cands = [];
  for (const m of metas) {
    let metaJson;
    try { metaJson = JSON.parse(fs.readFileSync(m.meta, 'utf8')); } catch { continue; }
    if (!metaJson || typeof metaJson !== 'object' || metaJson.agentType !== agentType) continue;
    let stat;
    try { stat = fs.statSync(m.file); } catch { continue; }
    cands.push({ ...m, metaJson, mtimeMs: stat.mtimeMs });
  }
  cands.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
  const runs = [], seen = new Set();
  let skippedActive = 0, duplicates = 0;
  for (const c of cands) {
    if (runs.length >= limit) break;
    if (now - c.mtimeMs < SKILL_ACTIVE_MS) { skippedActive++; continue; }
    const text = readText(c.file);
    if (text == null) continue;
    const key = `${c.agentId}\u0000${subagentWalk(text).firstTs ?? ''}`;
    if (seen.has(key)) { duplicates++; continue; }
    seen.add(key);
    const r = subagentRun(c, text, outcomeRe);
    if (r) runs.push(r);
  }
  return {
    agentType, limit, outcome, scanned: metas.length, skippedActive, duplicates,
    summary: subagentSummary(runs, outcomeRe != null, duplicates, skippedActive),
    runs: runs.map(r => r.row),
    notes: [
      'One row per run of the subagent type, read from its own transcript and .meta.json only; the parent session is not costed.',
      'Measured: tokens (summed once per message.id; billableApprox = input + output + cacheCreation, combined adds cacheRead), turns (distinct assistant message.id), toolCalls, errors, models (the message.model values the run recorded), durationMs. From the sidecar as written: description, finished, requestedModel (meta.model, else meta.pickedEffortModel). finished: true does not mean the run delivered — a run that died on an API error can carry it.',
      'Estimated at chars ÷ 4: reads (a Read is ranged when its input has offset or limit), sinks / topSinks, and tokenTurns (each tool result\'s tokens times the run\'s turns after it).',
      `The verdict lives in handback — the run's last SubagentHandback message, cut to ${HANDBACK_CAP} characters — because these agents end with an empty final text. outcome (with --outcome) matches the full handback only, never tool results or text.`,
      'A run copied under two session dirs (same agentId and first timestamp) is kept once; duplicates counts the rest.'
    ]
  };
}

/* ------------------------------------------------ CLI (kaizen.ts) */

const ID_RE = /^[A-Za-z0-9._-]+$/;
const PROJECT_RE = /^(?!\.\.?$)[^/\s\]]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FIELD_PATH_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const SKILL_NAME_RE = /^[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)?$/;
const SKILL_USAGE = 'usage: node kaizen.mjs --skill <name | plugin:name> [N 1-9999] [--outcome <regex>] [--anywhere]';
const SUBAGENT_USAGE = 'usage: node kaizen.mjs --subagent <agentType> [N 1-9999] [--outcome <regex>]';
const USAGE = 'usage: node kaizen.mjs <session-id | /abs/path.jsonl | --latest | --trend [/abs/log.md] | --compare <project> <since YYYY-MM-DD> <field.path> | --budget [<file>] [<heading>] [<bytes>] | --skill <name> [N] [--outcome <regex>] [--anywhere] | --subagent <agentType> [N] [--outcome <regex>]>';
function die(msg) { console.error(msg); process.exit(1); }

function main() {
  const arg = process.argv[2];
  if (!arg) die(USAGE);

  if (arg === '--compare') {
    const [project, since, fieldPath] = process.argv.slice(3);
    if (!project || !since || !fieldPath) die('usage: node kaizen.mjs --compare <project> <since YYYY-MM-DD> <field.path>');
    if (!PROJECT_RE.test(project)) die(`invalid project tag: ${project}`);
    if (!DATE_RE.test(since) || !Number.isFinite(Date.parse(`${since}T00:00:00Z`))) die(`invalid date (want YYYY-MM-DD): ${since}`);
    if (!FIELD_PATH_RE.test(fieldPath)) die(`invalid field path: ${fieldPath}`);
    let result;
    try { result = compareSessions({ root: path.join(claudeHome(), 'projects'), project, since, fieldPath }); } catch (e) { die(e.message); }
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }

  if (arg === '--skill') {
    const rest = process.argv.slice(3);
    let name, limit = SKILL_DEFAULT_LIMIT, outcome = null, sawLimit = false, anywhere = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--outcome') { if (i + 1 >= rest.length) die(SKILL_USAGE); outcome = rest[++i]; }
      else if (rest[i] === '--anywhere') { if (name === undefined || anywhere) die(SKILL_USAGE); anywhere = true; }
      else if (name === undefined) name = rest[i];
      else if (!sawLimit && /^[1-9]\d{0,3}$/.test(rest[i])) { limit = Number(rest[i]); sawLimit = true; }
      else die(SKILL_USAGE);
    }
    if (!name || !SKILL_NAME_RE.test(name)) die(SKILL_USAGE);
    if (outcome != null) { try { new RegExp(outcome); } catch (e) { die(`invalid --outcome regex: ${e.message}`); } }
    const review = reviewSkill({
      root: path.join(claudeHome(), 'projects'), skill: name, limit, outcome, anywhere, progress: line => console.error(`[kaizen] --anywhere: ${line}`)
    });
    process.stdout.write(JSON.stringify(review, null, 2) + '\n');
    return;
  }

  if (arg === '--subagent') {
    const rest = process.argv.slice(3);
    let agentType, limit = SKILL_DEFAULT_LIMIT, outcome = null, sawLimit = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--outcome') { if (i + 1 >= rest.length) die(SUBAGENT_USAGE); outcome = rest[++i]; }
      else if (agentType === undefined) agentType = rest[i];
      else if (!sawLimit && /^[1-9]\d{0,3}$/.test(rest[i])) { limit = Number(rest[i]); sawLimit = true; }
      else die(SUBAGENT_USAGE);
    }
    if (!agentType || !SKILL_NAME_RE.test(agentType)) die(SUBAGENT_USAGE);
    if (outcome != null) { try { new RegExp(outcome); } catch (e) { die(`invalid --outcome regex: ${e.message}`); } }
    process.stdout.write(JSON.stringify(reviewSubagent({ root: path.join(claudeHome(), 'projects'), agentType, limit, outcome }), null, 2) + '\n');
    return;
  }

  if (arg === '--trend') {
    const log = process.argv[3] ?? path.join(claudeHome(), 'session-analytics-log.md');
    let text = '';
    try { text = fs.readFileSync(log, 'utf8'); } catch { /* absent log = empty series, not an error */ }
    process.stdout.write(JSON.stringify(contextTrend(text), null, 2) + '\n');
    return;
  }

  if (arg === '--budget') {
    const [file = path.join(claudeHome(), 'CLAUDE.md'), heading = BUDGET_DEFAULTS.heading, raw = String(BUDGET_DEFAULTS.bytes)] = process.argv.slice(3);
    if (!/^[1-9]\d*$/.test(raw) || !HEADING_RE.test(heading.trim())) die(USAGE);
    const abs = path.resolve(file);
    let text = null;
    try { text = fs.readFileSync(abs, 'utf8'); } catch { /* absent file = a fresh machine, under budget, not an error */ }
    const budget = Number(raw);
    const m = text == null
      ? { section: false, bytes: 0, budget, remaining: budget, over: false, rules: [] }
      : measureSection(text, heading, budget);
    process.stdout.write(JSON.stringify({ file: abs, heading: heading.trim(), exists: text != null, ...m }, null, 2) + '\n');
    return;
  }

  let file, id;
  if (arg === '--latest') {
    const { match } = resolveLatest({ root: path.join(claudeHome(), 'projects'), cwd: process.cwd() });
    if (!match) die(`no transcript found for cwd ${normCwd(process.cwd())}`);
    file = match.file; id = match.id;
    console.error(`[kaizen] --latest resolved to session ${id}`);
  } else if (arg.startsWith('/')) {
    if (arg.includes('..') || !arg.endsWith('.jsonl')) die('path must be an absolute .jsonl file');
    file = arg;
  } else {
    if (!ID_RE.test(arg)) die('invalid session id');
    // The newest of every match, never readdir's first: a worktree session can be split across two project dirs, and the server (`newestPerId`,
    // server/lib/scan.ts) and `pnpm session-analytics` both read the newer half.
    const ref = listTranscripts(path.join(claudeHome(), 'projects'))
      .filter(t => t.id === arg)
      .reduce((best, t) => (!best || t.mtimeMs > best.mtimeMs ? t : best), null);
    if (!ref) die(`session not found: ${arg}`);
    file = ref.file; id = ref.id;
  }

  const analysis = analyzeSession(file, id);
  if (!analysis) die(`could not read transcript: ${file}`);
  process.stdout.write(JSON.stringify(analysis, null, 2) + '\n');
}

// Run only as a CLI, so tests can import analyzeSession. argv[1] may reach this file through a symlink; import.meta.url is the real path.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
