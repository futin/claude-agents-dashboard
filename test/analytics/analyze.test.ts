import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { readAgents } from '../../server/lib/agents.js';
import { analyzeSession as analyzeSync, analyzeSessionAsync } from '../../server/lib/analyze.js';
import { _setFoldSliceBytes } from '../../server/lib/jsonl-tail.js';
import { _resetSessionSpendCache, _setSpendSliceBytes } from '../../server/lib/session-spend.js';
import { bytesReadAsync } from '../fs-bytes.js';
import { extractResults } from '../../server/lib/tool-output-replay.js';
import { createCorrectionCounter, turnKind, type TurnKind } from '../../server/lib/transcript-text.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Every (file, id) a case analysed, so the async reader can be checked against the sync one on the same fixtures afterwards (#721). */
const analysed = new Map<string, { file: string; id?: string }>();
function analyzeSession(file: string, id?: string): ReturnType<typeof analyzeSync> {
  analysed.set(`${file}\0${id ?? ''}`, { file, id });
  return analyzeSync(file, id);
}

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

function fixture(records: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-analyze-'));
  const file = path.join(dir, 'x.jsonl');
  fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n'));
  return file;
}

/**
 * Assistant record carrying a usage block. NOTE: one `message.id` is one *turn*,
 * and Claude Code writes one record per content block — so several records can
 * share an id and each carries a full copy of that turn's usage. Pass `id` to
 * model a split turn; omit it to model an old/malformed transcript.
 */
function usageRec(
  usage: Record<string, unknown>,
  iso: string,
  opts: { model?: string; content?: unknown[]; sidechain?: boolean; id?: string } = {}
) {
  return {
    ...(opts.sidechain ? { isSidechain: true } : {}),
    timestamp: iso,
    message: {
      role: 'assistant',
      ...(opts.id ? { id: opts.id } : {}),
      model: opts.model ?? 'claude-opus-4-8',
      usage,
      content: opts.content ?? []
    }
  };
}
/** Assistant record emitting tool_use blocks (optionally with usage + a turn id). */
function toolUseRec(blocks: unknown[], iso: string, usage?: Record<string, unknown>, id?: string) {
  return {
    timestamp: iso,
    message: {
      role: 'assistant',
      ...(id ? { id } : {}),
      model: 'claude-opus-4-8',
      ...(usage ? { usage } : {}),
      content: blocks
    }
  };
}
/** A thinking block — the record that most often precedes a turn's tool_use records. */
function think(text = 'hmm') {
  return { type: 'thinking', thinking: text };
}
function tu(id: string, name: string, input: Record<string, unknown> = {}) {
  return { type: 'tool_use', id, name, input };
}
/** User record answering a tool_use. */
function resultRec(toolUseId: string, iso: string, opts: { isError?: boolean; content?: string; toolUseResult?: unknown } = {}) {
  const block: Record<string, unknown> = { type: 'tool_result', tool_use_id: toolUseId, content: opts.content ?? 'ok' };
  if (opts.isError) block.is_error = true;
  return {
    timestamp: iso,
    ...(opts.toolUseResult !== undefined ? { toolUseResult: opts.toolUseResult } : {}),
    message: { role: 'user', content: [block] }
  };
}
/** Human-typed user turn. */
function humanRec(text: string, iso: string) {
  return { timestamp: iso, message: { role: 'user', content: text } };
}
/**
 * Write a subagent transcript where the CLI puts it: `<sessionDir>/<sessionId>/subagents/agent-<agentId>.jsonl`,
 * plus the `.meta.json` sidecar when `meta` is given.
 */
function subagentFile(mainFile: string, agentId: string, records: unknown[], meta?: Record<string, unknown>): void {
  const dir = path.join(mainFile.replace(/\.jsonl$/, ''), 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `agent-${agentId}.jsonl`), records.map(r => JSON.stringify({ isSidechain: true, ...(r as object) })).join('\n'));
  if (meta) fs.writeFileSync(path.join(dir, `agent-${agentId}.meta.json`), JSON.stringify(meta));
}
function taskRec(id: string, type: string, iso: string) {
  return { timestamp: iso, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Task', input: { subagent_type: type, description: 'do' } }] } };
}

export async function run(): Promise<number> {
  console.log('\n=== analyze.ts ===\n');
  let p = 0, f = 0;

  if (test('four-field totals + billableApprox excludes cacheRead', () => {
    const file = fixture([
      usageRec({ input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 10, cache_read_input_tokens: 900 }, '2026-07-01T10:00:00Z')
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.totals.input, 100);
    assert.strictEqual(a.totals.output, 50);
    assert.strictEqual(a.totals.cacheCreation, 10);
    assert.strictEqual(a.totals.cacheRead, 900);
    assert.strictEqual(a.totals.combined, 1060);
    assert.strictEqual(a.totals.billableApprox, 160); // excludes the 900 cacheRead
  })) p++; else f++;

  if (test('totals sum across turns; perTurn max + index', () => {
    const file = fixture([
      usageRec({ input_tokens: 100 }, '2026-07-01T10:00:00Z'),
      usageRec({ input_tokens: 500 }, '2026-07-01T10:01:00Z'),
      usageRec({ input_tokens: 200 }, '2026-07-01T10:02:00Z')
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.totals.combined, 800);
    assert.strictEqual(a.perTurn.count, 3);
    assert.strictEqual(a.perTurn.maxCombined, 500);
    assert.strictEqual(a.perTurn.maxTurnIndex, 1);
    assert.strictEqual(a.perTurn.avgCombined, 267); // round(800/3)
  })) p++; else f++;

  // --- split turns (bug-1) -------------------------------------------------
  // Claude Code writes one record per content block, each with a full copy of
  // the turn's usage under the same message.id. Summing per record double-counts.

  if (test('a turn split across records sharing one message.id counts once', () => {
    const u = { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 10, cache_read_input_tokens: 900 };
    const file = fixture([
      usageRec(u, '2026-07-01T10:00:00Z', { id: 'msg_a', content: [think()] }),
      usageRec(u, '2026-07-01T10:00:01Z', { id: 'msg_a', content: [tu('b1', 'Bash')] })
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.totals.input, 100);
    assert.strictEqual(a.totals.output, 50);
    assert.strictEqual(a.totals.cacheCreation, 10);
    assert.strictEqual(a.totals.cacheRead, 900);
    assert.strictEqual(a.totals.combined, 1060);
    assert.strictEqual(a.totals.billableApprox, 160);
    assert.strictEqual(a.perTurn.count, 1);
    assert.strictEqual(a.perTurn.avgCombined, 1060);
  })) p++; else f++;

  if (test('api-request-blob replays count no tool call and no correction', () => {
    // Claude Code 2.1.302 replays each API request's turns as `type: "api-request-blob"` records — same role and content, no uuid, no timestamp.
    const file = fixture([
      humanRec('no, that is wrong', '2026-07-01T10:00:00Z'),
      toolUseRec([tu('b1', 'Bash')], '2026-07-01T10:00:01Z', { output_tokens: 10 }, 'msg_a'),
      { type: 'api-request-blob', sessionId: 's', hash: 'h1', message: { role: 'user', content: 'no, that is wrong' } },
      { type: 'api-request-blob', sessionId: 's', hash: 'h2', message: { role: 'assistant', content: [tu('b1', 'Bash')] } }
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.byTool.find(t => t.tool === 'Bash')!.count, 1);
    assert.strictEqual(a.errorSignals.userCorrections, 1);
  })) p++; else f++;

  if (test('parallel tool_use in separate records split that turn\'s output once', () => {
    const u = { output_tokens: 100 };
    const file = fixture([
      toolUseRec([tu('b1', 'Bash')], '2026-07-01T10:00:00Z', u, 'msg_a'),
      toolUseRec([tu('r1', 'Read')], '2026-07-01T10:00:01Z', u, 'msg_a')
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.totals.output, 100);
    assert.strictEqual(a.byTool.find(t => t.tool === 'Bash')!.approxOutputTokens, 50);
    assert.strictEqual(a.byTool.find(t => t.tool === 'Read')!.approxOutputTokens, 50);
    assert.strictEqual(a.byTool.find(t => t.tool === 'Bash')!.count, 1);
    assert.strictEqual(a.byTool.find(t => t.tool === 'Read')!.count, 1);
  })) p++; else f++;

  if (test('same tool across three records of one turn: count 3, one turn\'s output', () => {
    const u = { output_tokens: 90 };
    const file = fixture([
      toolUseRec([tu('b1', 'Bash')], '2026-07-01T10:00:00Z', u, 'msg_a'),
      toolUseRec([tu('b2', 'Bash')], '2026-07-01T10:00:01Z', u, 'msg_a'),
      toolUseRec([tu('b3', 'Bash')], '2026-07-01T10:00:02Z', u, 'msg_a')
    ]);
    const a = analyzeSession(file)!;
    const bash = a.byTool.find(t => t.tool === 'Bash')!;
    assert.strictEqual(bash.count, 3);              // three real calls
    assert.strictEqual(bash.approxOutputTokens, 90); // but one turn's output
  })) p++; else f++;

  if (test('maxTurnIndex indexes deduped turns, not records', () => {
    const file = fixture([
      usageRec({ input_tokens: 100 }, '2026-07-01T10:00:00Z', { id: 'msg_a', content: [think()] }),
      usageRec({ input_tokens: 100 }, '2026-07-01T10:00:01Z', { id: 'msg_a', content: [tu('b1', 'Bash')] }),
      usageRec({ input_tokens: 500 }, '2026-07-01T10:01:00Z', { id: 'msg_b', content: [think()] }),
      usageRec({ input_tokens: 500 }, '2026-07-01T10:01:01Z', { id: 'msg_b', content: [tu('b2', 'Bash')] }),
      usageRec({ input_tokens: 200 }, '2026-07-01T10:02:00Z', { id: 'msg_c' })
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.totals.combined, 800);
    assert.strictEqual(a.perTurn.count, 3);
    assert.strictEqual(a.perTurn.maxCombined, 500);
    assert.strictEqual(a.perTurn.maxTurnIndex, 1);   // 2nd deduped turn, not the 2nd record
  })) p++; else f++;

  if (test('records with no message.id each still count (fail-open)', () => {
    const file = fixture([
      usageRec({ input_tokens: 100 }, '2026-07-01T10:00:00Z'),
      usageRec({ input_tokens: 100 }, '2026-07-01T10:00:01Z')
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.totals.combined, 200);
    assert.strictEqual(a.perTurn.count, 2);
  })) p++; else f++;

  if (test('a split sidechain turn stays fully excluded', () => {
    const u = { input_tokens: 999 };
    const file = fixture([
      usageRec({ input_tokens: 100 }, '2026-07-01T10:00:00Z', { id: 'msg_a' }),
      usageRec(u, '2026-07-01T10:00:01Z', { id: 'msg_s', sidechain: true, content: [think()] }),
      usageRec(u, '2026-07-01T10:00:02Z', { id: 'msg_s', sidechain: true, content: [tu('x1', 'Grep')] })
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.totals.combined, 100);
    assert.strictEqual(a.perTurn.count, 1);
    assert.strictEqual(a.byTool.length, 0);
  })) p++; else f++;

  if (test('sidechain usage excluded from totals but Task shows in bySubagent', () => {
    const file = fixture([
      usageRec({ input_tokens: 100 }, '2026-07-01T10:00:00Z'),                       // main
      usageRec({ input_tokens: 999 }, '2026-07-01T10:00:10Z', { sidechain: true }),  // subagent-internal
      taskRec('t1', 'Explore', '2026-07-01T10:00:20Z'),
      resultRec('t1', '2026-07-01T10:00:50Z', { toolUseResult: { status: 'completed', totalTokens: 5000, totalToolUseCount: 3, totalDurationMs: 30000 } })
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.totals.combined, 100);         // 999 sidechain NOT counted
    assert.strictEqual(a.bySubagent.length, 1);
    assert.strictEqual(a.bySubagent[0].tokens, 5000);
    assert.strictEqual(a.subagentTotals.count, 1);
    assert.strictEqual(a.subagentTotals.tokens, 5000);
    assert.strictEqual(a.subagentTotals.unknownTokenCount, 0);
  })) p++; else f++;

  if (test('per-tool even-split approxOutputTokens', () => {
    const file = fixture([
      toolUseRec([tu('b1', 'Bash', { command: 'ls' }), tu('r1', 'Read', { file_path: '/x' })], '2026-07-01T10:00:00Z', { output_tokens: 100 })
    ]);
    const a = analyzeSession(file)!;
    const bash = a.byTool.find(t => t.tool === 'Bash')!;
    const read = a.byTool.find(t => t.tool === 'Read')!;
    assert.strictEqual(bash.approxOutputTokens, 50);
    assert.strictEqual(read.approxOutputTokens, 50);
    assert.strictEqual(bash.count, 1);
  })) p++; else f++;

  if (test('toolErrors counts both is_error and <tool_use_error>', () => {
    const file = fixture([
      toolUseRec([tu('b1', 'Bash')], '2026-07-01T10:00:00Z'),
      resultRec('b1', '2026-07-01T10:00:01Z', { isError: true }),
      toolUseRec([tu('r1', 'Read')], '2026-07-01T10:00:02Z'),
      resultRec('r1', '2026-07-01T10:00:03Z', { content: '<tool_use_error>boom</tool_use_error>' })
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.errorSignals.toolErrors, 2);
    assert.strictEqual(a.byTool.find(t => t.tool === 'Bash')!.errors, 1);
  })) p++; else f++;

  if (test('retries: a tool re-invoked after it errored', () => {
    const file = fixture([
      toolUseRec([tu('b1', 'Bash')], '2026-07-01T10:00:00Z'),
      resultRec('b1', '2026-07-01T10:00:01Z', { isError: true }),
      toolUseRec([tu('b2', 'Bash')], '2026-07-01T10:00:02Z'),
      resultRec('b2', '2026-07-01T10:00:03Z')
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.errorSignals.retries, 1);
  })) p++; else f++;

  if (test('userCorrections counts human turns, ignores tool_result + task-notification + agent-message', () => {
    const file = fixture([
      toolUseRec([tu('b1', 'Bash')], '2026-07-01T10:00:00Z'),
      resultRec('b1', '2026-07-01T10:00:01Z'),                                 // tool_result-only user turn
      humanRec('No, that is wrong — revert it', '2026-07-01T10:00:02Z'),       // correction
      humanRec('<task-notification><status>completed</status> no</task-notification>', '2026-07-01T10:00:03Z'), // ignored
      humanRec('Another Claude session sent a message: <agent-message from="a1">No findings — the claim is wrong, revert</agent-message>', '2026-07-01T10:00:04Z'), // ignored
      humanRec('great, continue', '2026-07-01T10:00:05Z')                      // not a correction
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.errorSignals.userCorrections, 1);
  })) p++; else f++;

  // Every text holds a correction word, so the counter shows that only a typed turn is read.
  const KINDS: [TurnKind, string][] = [
    ['command', '<command-message>audit</command-message>\n<command-name>/audit</command-name>\n<command-args>no</command-args>'],
    ['command', '<command-args>no</command-args>'],
    ['shell', '<bash-input>git checkout --no-track x</bash-input>'],
    ['shell-output', '<bash-stdout>no changes added to commit</bash-stdout><bash-stderr></bash-stderr>'],
    ['shell-output', '<bash-stderr>no such file</bash-stderr>'],
    ['echo', '<command-name>/undo</command-name>\n<command-message>undo</command-message>\n<command-args></command-args>'],
    ['echo', '<local-command-stdout>There is no active session</local-command-stdout>'],
    ['echo', '<local-command-stderr>wrong</local-command-stderr>'],
    ['notice', '<task-notification>wrong exit</task-notification>'],
    ['notice', '<agent-message from="a1">no</agent-message>'],
    ['notice', '<ci-monitor-event>no</ci-monitor-event>'],
    ['notice', '<create-pr-command>no</create-pr-command>'],
    ['notice', '<side-sessions-event>no</side-sessions-event>'],
    ['notice', '[Request interrupted by user] no'],
    ['notice', 'Another Claude session sent a message: <agent-message from="a1">no</agent-message>'],
    ['notice', 'Another Claude session sent a message:\n<agent-message from="a1">no</agent-message>'],
    ['typed', 'no, that is wrong'],
    ['typed', '  \n no, that is wrong'],
    ['typed', '/undo no'],
    ['typed', 'why does <command-name> not work? no idea'],
    ['typed', 'no, <bash-stdout> is the wrong tag'],
    ['typed', 'Another Claude session sent a message: no, I never got it']
  ];

  if (test('turnKind: what a user turn is, read from its start; only a typed one can be a correction (#943)', () => {
    const reminder = "<system-reminder>\ndon't\n</system-reminder>";
    for (const [kind, text] of KINDS) {
      for (const t of [text, `${reminder}\n${text}`, `${reminder}${reminder} ${text}`]) {
        assert.strictEqual(turnKind(t), kind, t);
        assert.strictEqual(createCorrectionCounter()({ message: { role: 'user', content: t } }), kind === 'typed', `counted: ${t}`);
      }
    }
    for (const t of ['', ' \n', reminder, `${reminder}\n${reminder}\n`]) {
      assert.strictEqual(turnKind(t), 'empty', JSON.stringify(t));
      assert.strictEqual(createCorrectionCounter()({ message: { role: 'user', content: t } }), false);
    }
  })) p++; else f++;

  if (test('userCorrections skips isMeta records (an injected skill body) and slash-command wrapper records (#505)', () => {
    const file = fixture([
      { ...humanRec("Base directory for this skill: /x\n\nDon't do that; use the tool instead. No exceptions.", '2026-07-01T10:00:00Z'), isMeta: true },
      humanRec('<command-message>backlog-tick</command-message>\n<command-name>/backlog-tick</command-name>\n<command-args>no instead</command-args>', '2026-07-01T10:00:01Z'),
      humanRec('<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args>undo</command-args>', '2026-07-01T10:00:02Z'),
      humanRec('No, that is the wrong file', '2026-07-01T10:00:03Z')       // the one human correction
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.errorSignals.userCorrections, 1);
  })) p++; else f++;

  if (test('userCorrections reads only the human text: a <system-reminder> block is stripped, harness event records are skipped (#505)', () => {
    const reminder = "<system-reminder>\nThe user started this session without choosing a project folder, so don't assume one; ask instead.\n</system-reminder>\n";
    const file = fixture([
      humanRec(reminder + 'hi', '2026-07-01T10:00:00Z'),                                   // keywords only in the reminder
      humanRec(reminder + 'no, wrong file', '2026-07-01T10:00:01Z'),                       // the one human correction
      humanRec('<ci-monitor-event>checks failed, no retry</ci-monitor-event>', '2026-07-01T10:00:02Z'),
      humanRec('<create-pr-command>do not push instead</create-pr-command>', '2026-07-01T10:00:03Z'),
      humanRec('<side-sessions-event>no change</side-sessions-event>', '2026-07-01T10:00:04Z')
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.errorSignals.userCorrections, 1);
  })) p++; else f++;

  if (test('unknown-token subagent → unknownTokenCount + note', () => {
    const file = fixture([
      usageRec({ input_tokens: 100 }, '2026-07-01T10:00:00Z'),
      taskRec('t1', 'Plan', '2026-07-01T10:00:10Z')   // launched, never completed → tokens null
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.subagentTotals.count, 1);
    assert.strictEqual(a.subagentTotals.unknownTokenCount, 1);
    assert.ok(a.notes.some(n => /unknown token/i.test(n)));
  })) p++; else f++;

  if (test('killed background subagent → counted from its transcript, not unknown (#420)', () => {
    const file = fixture([
      taskRec('tK', 'Explore', '2026-07-01T10:00:00Z'),
      resultRec('tK', '2026-07-01T10:00:01Z', { content: 'Async agent launched successfully.\nagentId: aKill (internal)' }),
      humanRec('<task-notification>\n<task-id>aKill</task-id>\n<status>killed</status>\n</task-notification>', '2026-07-01T10:02:00Z')
    ]);
    subagentFile(file, 'aKill', [
      usageRec({ input_tokens: 3, output_tokens: 7, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, '2026-07-01T10:00:30Z', { id: 'msg_k' })
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.subagentTotals.unknownTokenCount, 0);
    assert.strictEqual(a.subagentTotals.tokens, 10);
  })) p++; else f++;

  if (test('multi-model models[]', () => {
    const file = fixture([
      usageRec({ input_tokens: 100 }, '2026-07-01T10:00:00Z', { model: 'claude-opus-4-8' }),
      usageRec({ input_tokens: 100 }, '2026-07-01T10:01:00Z', { model: 'claude-haiku-4-5-20251001' })
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.models.length, 2);
    assert.ok(a.models.includes('claude-opus-4-8'));
    assert.ok(a.models.includes('claude-haiku-4-5-20251001'));
  })) p++; else f++;

  if (test('serverTools + duration span', () => {
    const file = fixture([
      usageRec({ input_tokens: 100, server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 } }, '2026-07-01T10:00:00Z'),
      usageRec({ input_tokens: 100 }, '2026-07-01T10:05:00Z')
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.serverTools.webSearch, 2);
    assert.strictEqual(a.serverTools.webFetch, 1);
    assert.strictEqual(a.durationMs, 5 * 60 * 1000);
  })) p++; else f++;

  // ── Subagent spend is read from the subagents' own transcripts (bug-27) ──
  // The harness figure (toolUseResult.totalTokens / <subagent_tokens>) is the
  // subagent's FINAL context size, not what it spent; it survives only as the
  // fallback for a subagent whose transcript is missing or incomplete.

  if (test('subagent files, zero harness figures → the transcripts\' real total, split by class', () => {
    const file = fixture([
      taskRec('t1', 'Explore', '2026-07-01T10:00:00Z'),
      resultRec('t1', '2026-07-01T10:00:30Z', { toolUseResult: { status: 'completed', agentId: 'aOne' } }),
      taskRec('t2', 'Plan', '2026-07-01T10:01:00Z'),
      resultRec('t2', '2026-07-01T10:01:01Z', { content: 'Async agent launched successfully.\nagentId: aTwo (internal)' }),
      humanRec('<task-notification>\n<task-id>aTwo</task-id>\n<status>completed</status>\n</task-notification>', '2026-07-01T10:02:00Z')
    ]);
    // aOne: two turns, the second split across two records (one usage copy each).
    const u2 = { input_tokens: 1, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000 };
    subagentFile(file, 'aOne', [
      usageRec({ input_tokens: 5, output_tokens: 10, cache_creation_input_tokens: 500, cache_read_input_tokens: 0 }, '2026-07-01T10:00:05Z', { id: 'msg_1' }),
      usageRec(u2, '2026-07-01T10:00:06Z', { id: 'msg_2', content: [think()] }),
      usageRec(u2, '2026-07-01T10:00:07Z', { id: 'msg_2', content: [tu('g1', 'Grep')] })
    ]);
    subagentFile(file, 'aTwo', [
      usageRec({ input_tokens: 2, output_tokens: 30, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000 }, '2026-07-01T10:01:30Z', { id: 'msg_3' })
    ]);
    const a = analyzeSession(file)!;
    assert.deepStrictEqual(a.subagentTotals.usage, {
      input: 8, output: 60, cacheCreation: 600, cacheRead: 3000, combined: 3668, billableApprox: 668
    });
    assert.strictEqual(a.subagentTotals.tokens, 3668);
    assert.strictEqual(a.subagentTotals.fallbackCount, 0);
    assert.strictEqual(a.subagentTotals.unknownTokenCount, 0);
    const byId = new Map(a.bySubagent.map(s => [s.id, s.tokens]));
    assert.strictEqual(byId.get('t1'), 1536);
    assert.strictEqual(byId.get('t2'), 2132);
    // The subagents' turns never leak into the main-agent totals.
    assert.strictEqual(a.totals.combined, 0);
  })) p++; else f++;

  if (test('SendMessage resumes share one transcript → spent once, on the launch row', () => {
    const file = fixture([
      taskRec('t1', 'general-purpose', '2026-07-01T10:00:00Z'),
      resultRec('t1', '2026-07-01T10:00:30Z', { toolUseResult: { status: 'completed', agentId: 'aRes', totalTokens: 100 } }),
      { timestamp: '2026-07-01T10:01:00Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'sm1', name: 'SendMessage', input: { to: 'aRes', summary: 'round 1', message: 'x' } }] } },
      resultRec('sm1', '2026-07-01T10:01:01Z', { toolUseResult: { success: true, resumedAgentId: 'aRes' } }),
      humanRec('<task-notification>\n<task-id>aRes</task-id>\n<status>completed</status>\n<usage><subagent_tokens>200</subagent_tokens></usage>\n</task-notification>', '2026-07-01T10:02:00Z')
    ]);
    subagentFile(file, 'aRes', [
      usageRec({ input_tokens: 3000 }, '2026-07-01T10:00:10Z', { id: 'msg_r1' }),
      usageRec({ input_tokens: 4000 }, '2026-07-01T10:01:30Z', { id: 'msg_r2' })   // the resumed run's turn
    ]);
    const a = analyzeSession(file)!;
    assert.deepStrictEqual(a.bySubagent.map(s => [s.id, s.tokens]), [['t1', 7000]]);
    assert.strictEqual(a.subagentTotals.count, 1);
    assert.strictEqual(a.subagentTotals.tokens, 7000);
    assert.strictEqual(a.subagentTotals.usage.combined, 7000);
    assert.strictEqual(a.subagentTotals.unknownTokenCount, 0);
  })) p++; else f++;

  if (test('two launch rows on two distinct transcripts → tokens is their sum', () => {
    const file = fixture([
      taskRec('t1', 'Explore', '2026-07-01T10:00:00Z'),
      resultRec('t1', '2026-07-01T10:00:30Z', { toolUseResult: { status: 'completed', agentId: 'aN' } }),
      taskRec('t2', 'Explore', '2026-07-01T10:01:00Z'),
      resultRec('t2', '2026-07-01T10:01:30Z', { toolUseResult: { status: 'completed', agentId: 'aM' } })
    ]);
    subagentFile(file, 'aN', [usageRec({ input_tokens: 4000 }, '2026-07-01T10:00:10Z', { id: 'msg_n' })]);
    subagentFile(file, 'aM', [usageRec({ input_tokens: 1500 }, '2026-07-01T10:01:10Z', { id: 'msg_m' })]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.subagentTotals.usage.combined, 5500);
    assert.strictEqual(a.subagentTotals.tokens, 5500);
  })) p++; else f++;

  if (test('harness figure on some dispatches only → transcript wins where present, no double count', () => {
    const file = fixture([
      taskRec('t1', 'Explore', '2026-07-01T10:00:00Z'),
      resultRec('t1', '2026-07-01T10:00:30Z', { toolUseResult: { status: 'completed', agentId: 'aTagged', totalTokens: 500 } }),
      taskRec('t2', 'Explore', '2026-07-01T10:01:00Z'),
      resultRec('t2', '2026-07-01T10:01:30Z', { toolUseResult: { status: 'completed', agentId: 'aBare' } }),
      taskRec('t3', 'Explore', '2026-07-01T10:02:00Z'),
      resultRec('t3', '2026-07-01T10:02:30Z', { toolUseResult: { status: 'completed', agentId: 'aNoFile', totalTokens: 700 } })
    ]);
    subagentFile(file, 'aTagged', [usageRec({ input_tokens: 3000 }, '2026-07-01T10:00:10Z', { id: 'msg_a' })]);
    subagentFile(file, 'aBare', [usageRec({ input_tokens: 2000 }, '2026-07-01T10:01:10Z', { id: 'msg_b' })]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.subagentTotals.usage.combined, 5000);
    assert.strictEqual(a.subagentTotals.tokens, 5700);    // 3000 + 2000 from files, 700 fallback
    assert.strictEqual(a.subagentTotals.fallbackCount, 1);
    assert.strictEqual(a.subagentTotals.unknownTokenCount, 0);
    const byId = new Map(a.bySubagent.map(s => [s.id, s.tokens]));
    assert.deepStrictEqual([byId.get('t1'), byId.get('t2'), byId.get('t3')], [3000, 2000, 700]);
  })) p++; else f++;

  if (test('mid-write subagent file → falls back to the harness figure; running subagent stays unknown', () => {
    const file = fixture([
      taskRec('t1', 'Explore', '2026-07-01T10:00:00Z'),
      resultRec('t1', '2026-07-01T10:00:30Z', { toolUseResult: { status: 'completed', agentId: 'aPartial', totalTokens: 10000 } }),
      taskRec('t2', 'Explore', '2026-07-01T10:01:00Z'),
      resultRec('t2', '2026-07-01T10:01:01Z', { content: 'Async agent launched successfully.\nagentId: aRunning (internal)' })
    ]);
    // Final context was 10000, so a complete transcript sums to at least that;
    // 4000 means the file has not caught up yet.
    subagentFile(file, 'aPartial', [usageRec({ input_tokens: 4000 }, '2026-07-01T10:00:10Z', { id: 'msg_p' })]);
    subagentFile(file, 'aRunning', [usageRec({ input_tokens: 900 }, '2026-07-01T10:01:10Z', { id: 'msg_r' })]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.subagentTotals.tokens, 10000);
    assert.strictEqual(a.subagentTotals.usage.combined, 0);
    assert.strictEqual(a.subagentTotals.fallbackCount, 1);
    assert.strictEqual(a.subagentTotals.unknownTokenCount, 1);
    assert.strictEqual(a.bySubagent.find(s => s.id === 't2')!.tokens, null);
  })) p++; else f++;

  if (test('no agentId in the result → matched through the file\'s meta.json toolUseId', () => {
    const file = fixture([
      taskRec('toolu_m', 'Explore', '2026-07-01T10:00:00Z'),
      resultRec('toolu_m', '2026-07-01T10:00:30Z', { toolUseResult: { status: 'completed', totalTokens: 100 } })
    ]);
    subagentFile(file, 'aMeta', [usageRec({ input_tokens: 800 }, '2026-07-01T10:00:10Z', { id: 'msg_m' })], { toolUseId: 'toolu_m' });
    subagentFile(file, 'aStray', [usageRec({ input_tokens: 99999 }, '2026-07-01T10:00:10Z', { id: 'msg_s' })]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.subagentTotals.tokens, 800);     // the stray, unmatched file is not a launch
    assert.strictEqual(a.subagentTotals.fallbackCount, 0);
  })) p++; else f++;

  if (test('no subagents dir → harness figure as before, counted as fallback', () => {
    const file = fixture([
      taskRec('t1', 'Explore', '2026-07-01T10:00:20Z'),
      resultRec('t1', '2026-07-01T10:00:50Z', { toolUseResult: { status: 'completed', totalTokens: 5000 } })
    ]);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.subagentTotals.tokens, 5000);
    assert.strictEqual(a.subagentTotals.usage.combined, 0);
    assert.strictEqual(a.subagentTotals.fallbackCount, 1);
    assert.ok(a.notes.some(n => /lower bound/i.test(n)));
  })) p++; else f++;

  if (test('plugin kaizen.mjs reports the same subagent figures as analyzeSession', () => {
    const file = fixture([
      taskRec('t1', 'Explore', '2026-07-01T10:00:00Z'),
      resultRec('t1', '2026-07-01T10:00:30Z', { toolUseResult: { status: 'completed', agentId: 'aK1', totalTokens: 50 } }),
      taskRec('t2', 'Explore', '2026-07-01T10:01:00Z'),
      resultRec('t2', '2026-07-01T10:01:30Z', { toolUseResult: { status: 'completed', totalTokens: 70 } }),
      taskRec('t3', 'Explore', '2026-07-01T10:02:00Z'),
      resultRec('t3', '2026-07-01T10:02:30Z', { toolUseResult: { status: 'completed', totalTokens: 1 } }),
      // Async, completed by a notification absorbed mid-turn: no `message`, payload in top-level `content`.
      taskRec('t4', 'Explore', '2026-07-01T10:03:00Z'),
      resultRec('t4', '2026-07-01T10:03:01Z', { content: 'Async agent launched successfully.\nagentId: aK4 (internal)' }),
      { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-07-01T10:04:00Z',
        content: '<task-notification>\n<task-id>aK4</task-id>\n<status>completed</status>\n</task-notification>' },
      // Async, ended by a non-completed terminal status (#506).
      taskRec('t5', 'Explore', '2026-07-01T10:05:00Z'),
      resultRec('t5', '2026-07-01T10:05:01Z', { content: 'Async agent launched successfully.\nagentId: aK5 (internal)' }),
      humanRec('<task-notification>\n<task-id>aK5</task-id>\n<status>failed</status>\n</task-notification>', '2026-07-01T10:06:00Z'),
      // Async, resumed by SendMessage while still open: the resume closes the launch row and is no row of its own (#506).
      taskRec('t6', 'Explore', '2026-07-01T10:07:00Z'),
      resultRec('t6', '2026-07-01T10:07:01Z', { content: 'Async agent launched successfully.\nagentId: aK6 (internal)' }),
      { timestamp: '2026-07-01T10:08:00Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'smK6', name: 'SendMessage', input: { to: 'aK6', summary: 'again', message: 'x' } }] } },
      resultRec('smK6', '2026-07-01T10:08:01Z', { toolUseResult: { success: true, resumedAgentId: 'aK6' } }),
      // A sync result naming an agentId t1 already claims: shown on its row, counted into the totals once.
      taskRec('t7', 'Explore', '2026-07-01T10:09:00Z'),
      resultRec('t7', '2026-07-01T10:09:30Z', { toolUseResult: { status: 'completed', agentId: 'aK1', totalTokens: 50 } })
    ]);
    subagentFile(file, 'aK4', [usageRec({ input_tokens: 9 }, '2026-07-01T10:03:10Z', { id: 'msg_k4' })]);
    subagentFile(file, 'aK5', [usageRec({ input_tokens: 11 }, '2026-07-01T10:05:10Z', { id: 'msg_k5' })]);
    subagentFile(file, 'aK6', [
      usageRec({ input_tokens: 13 }, '2026-07-01T10:07:10Z', { id: 'msg_k6a' }),
      usageRec({ input_tokens: 17 }, '2026-07-01T10:08:10Z', { id: 'msg_k6b' })
    ]);
    subagentFile(file, 'aK1', [usageRec({ input_tokens: 5, cache_read_input_tokens: 600 }, '2026-07-01T10:00:10Z', { id: 'msg_k' })]);
    subagentFile(file, 'aK3', [usageRec({ output_tokens: 40 }, '2026-07-01T10:02:10Z', { id: 'msg_k3' })], { toolUseId: 't3' });
    const kaizen = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../plugin/skills/kaizen/kaizen.mjs');
    const r = spawnSync(process.execPath, [kaizen, file], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    const k = JSON.parse(r.stdout);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.subagentTotals.tokens, 765);
    assert.strictEqual(a.subagentTotals.unknownTokenCount, 0);
    assert.deepStrictEqual(k.subagentTotals, a.subagentTotals);
    assert.deepStrictEqual(k.bySubagent.map((s: any) => [s.id, s.agentId, s.tokens]), a.bySubagent.map(s => [s.id, s.agentId, s.tokens]));
  })) p++; else f++;

  if (test('resultTokens: one 30k-char Read outweighs ten 500-char Bash calls and sorts first', () => {
    const recs: unknown[] = [
      toolUseRec([tu('r1', 'Read', { file_path: '/big' })], '2026-07-01T10:00:00Z', { output_tokens: 10 }, 'msg_r'),
      resultRec('r1', '2026-07-01T10:00:01Z', { content: 'x'.repeat(30000) })
    ];
    for (let i = 0; i < 10; i++) {
      // Each Bash turn carries far more output than the Read turn — the old sort key would rank Bash first.
      recs.push(toolUseRec([tu(`b${i}`, 'Bash', { command: 'ls' })], `2026-07-01T10:01:${String(i * 2).padStart(2, '0')}Z`, { output_tokens: 200 }, `msg_b${i}`));
      recs.push(resultRec(`b${i}`, `2026-07-01T10:01:${String(i * 2 + 1).padStart(2, '0')}Z`, { content: 'y'.repeat(500) }));
    }
    const a = analyzeSession(fixture(recs))!;
    const read = a.byTool.find(t => t.tool === 'Read')!;
    const bash = a.byTool.find(t => t.tool === 'Bash')!;
    assert.strictEqual(read.resultTokens, 7500);
    assert.strictEqual(bash.resultTokens, 1250);
    assert.ok(read.resultTokens > bash.resultTokens);
    assert.ok(bash.approxOutputTokens > read.approxOutputTokens); // output ranks the other way
    assert.strictEqual(a.byTool[0].tool, 'Read');                  // context contributor leads
    assert.ok(a.notes.some(n => /resultTokens/.test(n) && /injected into context/.test(n)));
  })) p++; else f++;

  if (test('resultTokens counts is_error text, and errors still increments independently', () => {
    const file = fixture([
      toolUseRec([tu('b1', 'Bash')], '2026-07-01T10:00:00Z'),
      resultRec('b1', '2026-07-01T10:00:01Z', { isError: true, content: 'e'.repeat(400) })
    ]);
    const bash = analyzeSession(file)!.byTool.find(t => t.tool === 'Bash')!;
    assert.strictEqual(bash.errors, 1);
    assert.strictEqual(bash.resultTokens, 100);
  })) p++; else f++;

  if (test('resultTokens is per call, not split across a shared message.id like approxOutputTokens', () => {
    const u = { output_tokens: 100 };
    const file = fixture([
      toolUseRec([tu('r1', 'Read')], '2026-07-01T10:00:00Z', u, 'msg_a'),
      toolUseRec([tu('b1', 'Bash')], '2026-07-01T10:00:01Z', u, 'msg_a'),
      resultRec('r1', '2026-07-01T10:00:02Z', { content: 'r'.repeat(4000) }),
      resultRec('b1', '2026-07-01T10:00:03Z', { content: 'b'.repeat(40) })
    ]);
    const a = analyzeSession(file)!;
    const read = a.byTool.find(t => t.tool === 'Read')!;
    const bash = a.byTool.find(t => t.tool === 'Bash')!;
    assert.strictEqual(read.approxOutputTokens, 50);  // the turn's output, split evenly
    assert.strictEqual(bash.approxOutputTokens, 50);
    assert.strictEqual(read.resultTokens, 1000);      // each call's own result, unsplit
    assert.strictEqual(bash.resultTokens, 10);
  })) p++; else f++;

  if (test('resultTokens: no tool calls → byTool empty, no crash', () => {
    const a = analyzeSession(fixture([usageRec({ input_tokens: 5 }, '2026-07-01T10:00:00Z'), humanRec('hi', '2026-07-01T10:00:01Z')]))!;
    assert.deepStrictEqual(a.byTool, []);
  })) p++; else f++;

  if (test('resultTokens: malformed tool_result content is skipped without throwing', () => {
    const file = fixture([
      toolUseRec([tu('b1', 'Bash'), tu('b2', 'Bash'), tu('b3', 'Bash')], '2026-07-01T10:00:00Z'),
      { timestamp: '2026-07-01T10:00:01Z', message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'b1', content: { weird: true } },
        { type: 'tool_result', tool_use_id: 'b2', content: [null, 7, { type: 'image', source: {} }, { type: 'text', text: 'abcd' }] },
        { type: 'tool_result', tool_use_id: 'b3', content: 42 }
      ] } }
    ]);
    const bash = analyzeSession(file)!.byTool.find(t => t.tool === 'Bash')!;
    assert.strictEqual(bash.count, 3);
    assert.strictEqual(bash.resultTokens, 1); // only the one text block counts
  })) p++; else f++;

  if (test('plugin kaizen.mjs reports the same byTool as analyzeSession', () => {
    const file = fixture([
      toolUseRec([tu('r1', 'Read')], '2026-07-01T10:00:00Z', { output_tokens: 30 }, 'msg_a'),
      toolUseRec([tu('b1', 'Bash')], '2026-07-01T10:00:01Z', { output_tokens: 30 }, 'msg_a'),
      resultRec('r1', '2026-07-01T10:00:02Z', { content: 'r'.repeat(8000) }),
      resultRec('b1', '2026-07-01T10:00:03Z', { isError: true, content: 'b'.repeat(90) })
    ]);
    const kaizen = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../plugin/skills/kaizen/kaizen.mjs');
    const r = spawnSync(process.execPath, [kaizen, file], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    const k = JSON.parse(r.stdout);
    const a = analyzeSession(file)!;
    assert.strictEqual(a.byTool[0].resultTokens, 2000);
    assert.deepStrictEqual(k.byTool, a.byTool);
    assert.deepStrictEqual(k.notes, a.notes);
  })) p++; else f++;

  // #617: kaizen's text helpers are now generated from transcript-text.ts, and its fold stays a hand port. The other parity cases pin byTool, perTurn,
  // subagents, compactions and contextLifetime; this one pins the rest of the report — totals, models, timing, serverTools and every errorSignals input
  // (an orphan error result, a retry after an error, typed vs harness-written vs reminder-wrapped user text).
  if (test('plugin kaizen.mjs reports the same totals, models, timing, serverTools and errorSignals as analyzeSession', () => {
    const turnA = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000 };
    const file = fixture([
      { ...humanRec('please list the files', '2026-07-01T10:00:00Z'), cwd: '/repo/x' },
      usageRec({ ...turnA, server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 } }, '2026-07-01T10:00:01Z',
        { id: 'msg_a', model: 'claude-opus-4-8', content: [tu('b1', 'Bash')] }),
      // A second record of the same turn: its usage copy must not count twice, its server_tool_use neither.
      usageRec({ ...turnA, server_tool_use: { web_search_requests: 2 } }, '2026-07-01T10:00:02Z',
        { id: 'msg_a', model: 'claude-opus-4-8', content: [think()] }),
      resultRec('b1', '2026-07-01T10:00:03Z', { isError: true, content: 'boom' }),
      usageRec({ input_tokens: 20, output_tokens: 7 }, '2026-07-01T10:00:04Z', { id: 'msg_b', model: 'claude-sonnet-4-6', content: [tu('b2', 'Bash')] }),
      resultRec('b2', '2026-07-01T10:00:05Z'),
      resultRec('orphan', '2026-07-01T10:00:06Z', { isError: true }),
      humanRec('no, that is wrong — revert it', '2026-07-01T10:00:07Z'),
      { ...humanRec('actually the skill body says no', '2026-07-01T10:00:08Z'), isMeta: true },
      humanRec('<system-reminder>do not revert</system-reminder>keep going', '2026-07-01T10:00:09Z'),
      humanRec('<command-name>/undo</command-name>', '2026-07-01T10:00:10Z'),
      humanRec('<task-notification>wrong exit</task-notification>', '2026-07-01T10:00:11Z'),
      humanRec('<bash-stdout>no changes added</bash-stdout>', '2026-07-01T10:00:12Z'),
      humanRec('<local-command-stdout>There is no active session</local-command-stdout>', '2026-07-01T10:00:13Z')
    ]);
    const kaizen = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../plugin/skills/kaizen/kaizen.mjs');
    const r = spawnSync(process.execPath, [kaizen, file], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    const k = JSON.parse(r.stdout);
    const a = analyzeSession(file)!;
    assert.deepStrictEqual(a.errorSignals, { toolErrors: 2, retries: 1, userCorrections: 1 });
    assert.deepStrictEqual(a.serverTools, { webSearch: 2, webFetch: 1 });
    assert.strictEqual(a.totals.combined, 1142);
    for (const key of ['cwd', 'models', 'startedAt', 'endedAt', 'durationMs', 'totals', 'serverTools', 'errorSignals'] as const) {
      assert.deepStrictEqual(k[key], a[key], key);
    }
  })) p++; else f++;

  // --- never-compacted inference (task-27) --------------------------------
  // A turn's combined is its whole context, so it only grows between compactions. One record per turn at
  // each size models that growth; the threshold is 250k and a compaction is a fall below half the running peak.
  const ctx = (sizes: number[]) => fixture(sizes.map((n, i) => usageRec({ cache_read_input_tokens: n }, `2026-07-01T10:${String(i).padStart(2, '0')}:00Z`)));

  if (test('neverCompacted: a session that grows to ~600k reads true', () => {
    const a = analyzeSession(ctx([20_000, 150_000, 400_000, 600_000]))!;
    assert.strictEqual(a.perTurn.maxCombined, 600_000);
    assert.strictEqual(a.perTurn.neverCompacted, true);
  })) p++; else f++;

  if (test('neverCompacted: a session peaking at ~140k reads false', () => {
    assert.strictEqual(analyzeSession(ctx([20_000, 90_000, 140_000]))!.perTurn.neverCompacted, false);
  })) p++; else f++;

  if (test('neverCompacted: the 250k boundary is exclusive — 250,000 false, 250,001 true', () => {
    assert.strictEqual(analyzeSession(ctx([100_000, 250_000]))!.perTurn.neverCompacted, false);
    assert.strictEqual(analyzeSession(ctx([100_000, 250_001]))!.perTurn.neverCompacted, true);
  })) p++; else f++;

  if (test('neverCompacted: a big early peak followed by a compaction drop reads false', () => {
    // The shape compaction leaves: peak, then a fall well below half of it, then regrowth. `max > threshold` alone says true.
    const a = analyzeSession(ctx([100_000, 600_000, 40_000, 80_000]))!;
    assert.strictEqual(a.perTurn.maxCombined, 600_000);
    assert.strictEqual(a.perTurn.maxTurnIndex, 1);
    assert.strictEqual(a.perTurn.neverCompacted, false);
  })) p++; else f++;

  if (test('neverCompacted: a compaction before the peak still reads false — the session did compact', () => {
    assert.strictEqual(analyzeSession(ctx([150_000, 30_000, 600_000]))!.perTurn.neverCompacted, false);
  })) p++; else f++;

  if (test('neverCompacted: its notes[] entry names compact_boundary and no longer claims the transcript has no compaction marker', () => {
    const notes = analyzeSession(ctx([20_000, 90_000]))!.notes;
    assert.ok(notes.some(n => /perTurn\.neverCompacted/.test(n) && /compact_boundary/.test(n)), notes.join('\n'));
    assert.ok(!notes.some(n => /neither the window nor a compaction/.test(n)), notes.join('\n'));
  })) p++; else f++;

  if (test('neverCompacted: one turn, and no usage at all, read false rather than undefined', () => {
    assert.strictEqual(analyzeSession(ctx([12_000]))!.perTurn.neverCompacted, false);
    const empty = analyzeSession(fixture([{ timestamp: '2026-07-01T10:00:00Z', message: { role: 'user', content: 'hi' } }]))!;
    assert.strictEqual(empty.perTurn.count, 0);
    assert.strictEqual(empty.perTurn.neverCompacted, false);
  })) p++; else f++;

  if (test('plugin kaizen.mjs reports the same perTurn (neverCompacted included) as analyzeSession', () => {
    const kaizen = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../plugin/skills/kaizen/kaizen.mjs');
    for (const sizes of [[20_000, 400_000, 600_000], [100_000, 600_000, 40_000], [100_000, 250_000]]) {
      const file = ctx(sizes);
      const r = spawnSync(process.execPath, [kaizen, file], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stderr);
      const k = JSON.parse(r.stdout);
      const a = analyzeSession(file)!;
      assert.deepStrictEqual(k.perTurn, a.perTurn);
      assert.deepStrictEqual(k.notes, a.notes);
    }
    assert.strictEqual(JSON.parse(spawnSync(process.execPath, [kaizen, ctx([20_000, 600_000])], { encoding: 'utf8' }).stdout).perTurn.neverCompacted, true);
  })) p++; else f++;

  // --- compaction replays and compact_boundary (#174, #226) ----------------
  // Each case mirrors one in plugin/skills/kaizen/test/compactions.test.mjs, so the two implementations are pinned to the same answers.
  const boundaryRec = (iso: string, opts: { sidechain?: boolean } = {}) => ({
    type: 'system', subtype: 'compact_boundary', ...(opts.sidechain ? { isSidechain: true } : {}), timestamp: iso,
    content: 'Conversation compacted', compactMetadata: { trigger: 'auto', preTokens: 999, durationMs: 1000 }
  });
  const summaryRec = (iso: string, text = 's') => ({ type: 'user', isCompactSummary: true, timestamp: iso, message: { role: 'user', content: text } });
  const subUsage = { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 400, cache_read_input_tokens: 1000 };
  const withSubagent = (records: unknown[]) => {
    const file = fixture(records);
    subagentFile(file, 'abc123', [1, 2].map(i => usageRec(subUsage, `2026-07-01T10:00:0${i}Z`, { id: `sub_${i}` })));
    return file;
  };
  const callUsage = { input_tokens: 0, output_tokens: 4, cache_creation_input_tokens: 10, cache_read_input_tokens: 0 };
  /** Agent launch + ack + notification, a Bash call + result, a typed correction, then a boundary, its summary, that whole prefix replayed, and one more turn. */
  const replayWorld = (bashResult: (iso: string) => unknown) => {
    const pre = [
      toolUseRec([tu('toolu_A', 'Agent', { subagent_type: 'Explore', description: 'look' })], '2026-07-01T10:00:00Z', callUsage, 'msg_A'),
      resultRec('toolu_A', '2026-07-01T10:00:01Z', { content: 'Async agent launched successfully. agentId: abc123', toolUseResult: { isAsync: true, agentId: 'abc123' } }),
      humanRec('<task-notification><task-id>abc123</task-id><status>completed</status><subagent_tokens>500</subagent_tokens></task-notification>', '2026-07-01T10:00:02Z'),
      toolUseRec([tu('toolu_B', 'Bash', { command: 'ls' })], '2026-07-01T10:00:03Z', callUsage, 'msg_B'),
      bashResult('2026-07-01T10:00:04Z'),
      { ...humanRec('no, wrong file', '2026-07-01T10:00:04Z'), uuid: 'u_fix' }
    ];
    return withSubagent([...pre, boundaryRec('2026-07-01T10:00:05Z'), summaryRec('2026-07-01T10:00:06Z'), ...pre,
      usageRec({ cache_read_input_tokens: 50 }, '2026-07-01T10:00:07Z', { id: 'msg_end' })]);
  };
  const okBash = (iso: string) => resultRec('toolu_B', iso, { content: 'x'.repeat(40) });
  const errBash = (iso: string) => resultRec('toolu_B', iso, { isError: true, content: '<tool_use_error>boom</tool_use_error>' });
  const toolOf = (a: { byTool: { tool: string }[] }, name: string) => a.byTool.find(t => t.tool === name) as any;

  if (test('tool calls, results and Agent launches replayed after a compaction are counted once', () => {
    const a = analyzeSession(replayWorld(okBash))!;
    assert.strictEqual(toolOf(a, 'Bash').count, 1);
    assert.strictEqual(toolOf(a, 'Agent').count, 1);
    assert.strictEqual(toolOf(a, 'Bash').resultTokens, 10);
    assert.strictEqual(a.bySubagent.length, 1);
    assert.strictEqual(a.subagentTotals.count, 1);
    assert.deepStrictEqual(a.subagentTotals.usage, { input: 200, output: 100, cacheCreation: 800, cacheRead: 2000, combined: 3100, billableApprox: 1100 });
  })) p++; else f++;

  if (test('a replayed error result is one tool error, and its replayed call is not a retry', () => {
    const a = analyzeSession(replayWorld(errBash))!;
    assert.strictEqual(a.errorSignals.toolErrors, 1);
    assert.strictEqual(a.errorSignals.retries, 0);
    assert.strictEqual(toolOf(a, 'Bash').errors, 1);
  })) p++; else f++;

  if (test('two launch rows resolving to one subagent file add its transcript to usage and tokens once', () => {
    const tur = { toolUseResult: { agentId: 'abc123', totalTokens: 500 }, content: 'done' };
    const a = analyzeSession(withSubagent([
      toolUseRec([tu('toolu_A', 'Agent', { subagent_type: 'Explore', description: 'look' })], '2026-07-01T10:00:00Z', callUsage, 'msg_A'),
      resultRec('toolu_A', '2026-07-01T10:00:01Z', tur),
      toolUseRec([tu('toolu_C', 'Agent', { subagent_type: 'Explore', description: 'again' })], '2026-07-01T10:00:02Z', callUsage, 'msg_C'),
      resultRec('toolu_C', '2026-07-01T10:00:03Z', tur)
    ]))!;
    assert.strictEqual(a.bySubagent.length, 2);
    assert.strictEqual(a.subagentTotals.count, 2);
    assert.strictEqual(a.subagentTotals.usage.combined, 3100);
    assert.strictEqual(a.subagentTotals.tokens, 3100, 'tokens and usage.combined describe the same file');
    assert.deepStrictEqual(a.bySubagent.map(s => s.tokens), [3100, 3100], 'each row still shows what its launch read');
  })) p++; else f++;

  if (test('a compact summary quoting correction words is not counted as a user correction', () => {
    const a = analyzeSession(fixture([
      usageRec({ cache_read_input_tokens: 100 }, '2026-07-01T10:00:00Z', { id: 'msg_1' }),
      summaryRec('2026-07-01T10:00:01Z', "The user said: no, that's wrong, don't do it, revert"),
      humanRec('no, wrong file', '2026-07-01T10:00:02Z')
    ]))!;
    assert.strictEqual(a.errorSignals.userCorrections, 1);
  })) p++; else f++;

  /** Turns growing to 600k with no drop below half the peak, and a compact_boundary record after the first turn. */
  const ctxWithBoundary = (opts: { sidechain?: boolean } = {}) => fixture([
    usageRec({ cache_read_input_tokens: 20_000 }, '2026-07-01T10:00:00Z'),
    boundaryRec('2026-07-01T10:00:30Z', opts), summaryRec('2026-07-01T10:00:31Z'),
    usageRec({ cache_read_input_tokens: 400_000 }, '2026-07-01T10:01:00Z'),
    usageRec({ cache_read_input_tokens: 600_000 }, '2026-07-01T10:02:00Z')
  ]);

  if (test('neverCompacted: a main-chain compact_boundary reads false even with no drop below half the peak', () => {
    const a = analyzeSession(ctxWithBoundary())!;
    assert.strictEqual(a.perTurn.maxCombined, 600_000);
    assert.strictEqual(a.perTurn.neverCompacted, false);
  })) p++; else f++;

  if (test('neverCompacted: a compact_boundary on a sidechain record only does not count — still true', () => {
    assert.strictEqual(analyzeSession(ctxWithBoundary({ sidechain: true }))!.perTurn.neverCompacted, true);
  })) p++; else f++;

  // Claude Code 2.1.302 replays each request's turns as `api-request-blob` records: same role and content, no uuid, no timestamp. The assistant replay
  // here carries usage and no message.id, so a reader that keys on role alone counts it as a turn of its own as well as a second correction.
  const blobWorld = () => fixture([
    humanRec('no, that is wrong', '2026-07-01T10:00:00Z'),
    toolUseRec([tu('b1', 'Bash')], '2026-07-01T10:00:01Z', { input_tokens: 100, output_tokens: 10 }, 'msg_a'),
    resultRec('b1', '2026-07-01T10:00:02Z', { content: 'ok' }),
    boundaryRec('2026-07-01T10:00:30Z'), summaryRec('2026-07-01T10:00:31Z'),
    usageRec({ cache_read_input_tokens: 2_000 }, '2026-07-01T10:01:00Z'),
    { type: 'api-request-blob', sessionId: 's', hash: 'h1', message: { role: 'user', content: 'no, that is wrong' } },
    { type: 'api-request-blob', sessionId: 's', hash: 'h2', message: { role: 'assistant', content: [tu('b1', 'Bash')], usage: { input_tokens: 100, output_tokens: 10 } } },
    { type: 'api-request-blob', sessionId: 's', hash: 'h3', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'ok' }] } }
  ]);

  if (test('userCorrections: a prompt a compaction writes again counts once, by uuid, else by text (#869)', () => {
    const fix = { ...humanRec('no, wrong file', '2026-07-01T10:00:00Z'), uuid: 'u1' };
    const cut = [boundaryRec('2026-07-01T10:00:05Z'), summaryRec('2026-07-01T10:00:06Z')];
    const cut2 = [boundaryRec('2026-07-01T10:00:08Z'), summaryRec('2026-07-01T10:00:09Z')];
    const corrections = (recs: unknown[]) => analyzeSession(fixture(recs))!.errorSignals.userCorrections;
    assert.strictEqual(corrections([fix, ...cut, fix]), 1, 'one replay');
    assert.strictEqual(corrections([fix, ...cut, fix, ...cut2, fix]), 1, 'two replays');
    assert.strictEqual(corrections([fix, { ...fix, uuid: 'u2' }]), 2, 'the same words typed twice are two corrections');
    const bare = humanRec('no, wrong file', '2026-07-01T10:00:00Z');
    assert.strictEqual(corrections([bare, ...cut, bare]), 1, 'without a uuid the text is the key');
  })) p++; else f++;

  if (test('plugin kaizen.mjs agrees with analyzeSession on a compacted session with a replayed correction', () => {
    assert.strictEqual(analyzeSession(replayWorld(okBash))!.errorSignals.userCorrections, 1);
    const kaizen = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../plugin/skills/kaizen/kaizen.mjs');
    for (const file of [replayWorld(okBash), replayWorld(errBash), ctxWithBoundary(), ctxWithBoundary({ sidechain: true }), blobWorld()]) {
      const r = spawnSync(process.execPath, [kaizen, file], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stderr);
      const k = JSON.parse(r.stdout);
      const a = analyzeSession(file)!;
      assert.deepStrictEqual(k.byTool, a.byTool);
      assert.deepStrictEqual(k.errorSignals, a.errorSignals);
      assert.deepStrictEqual(k.perTurn, a.perTurn);
      assert.deepStrictEqual(k.subagentTotals, a.subagentTotals);
      assert.strictEqual(k.bySubagent.length, a.bySubagent.length);
    }
  })) p++; else f++;

  if (test('plugin kaizen.mjs contextLifetime agrees with extractResults on results and turns lived', () => {
    const kaizen = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../plugin/skills/kaizen/kaizen.mjs');
    const boundary = { type: 'system', subtype: 'compact_boundary', timestamp: '2026-07-01T10:00:10Z', compactMetadata: { trigger: 'auto', preTokens: 9 } };
    const u = { input_tokens: 10, output_tokens: 1 };
    const file = fixture([
      toolUseRec([tu('L1', 'Read', { file_path: '/a.ts' })], '2026-07-01T10:00:00Z', u, 'msg_1'),
      resultRec('L1', '2026-07-01T10:00:01Z', { content: 'a'.repeat(800) }),
      usageRec(u, '2026-07-01T10:00:02Z', { id: 'msg_2' }),
      boundary,
      toolUseRec([tu('L2', 'Read', { file_path: '/b.ts', offset: 1, limit: 5 })], '2026-07-01T10:00:11Z', u, 'msg_3'),
      resultRec('L2', '2026-07-01T10:00:12Z', { content: 'b'.repeat(400) }),
      // one turn split across two records — a thinking record, then the tool_use record
      toolUseRec([think()], '2026-07-01T10:00:13Z', u, 'msg_4'),
      toolUseRec([tu('L3', 'Bash', { command: 'ls -la' })], '2026-07-01T10:00:13Z', u, 'msg_4'),
      resultRec('L3', '2026-07-01T10:00:14Z', { content: 'c'.repeat(1200) }),
      // turns without usage still count
      toolUseRec([], '2026-07-01T10:00:15Z', undefined, 'msg_5'),
      toolUseRec([], '2026-07-01T10:00:16Z', undefined, 'msg_6'),
      boundary,
      toolUseRec([], '2026-07-01T10:00:17Z', undefined, 'msg_7')
    ]);
    const r = spawnSync(process.execPath, [kaizen, file], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    const k = JSON.parse(r.stdout);
    const rows = extractResults(fs.readFileSync(file, 'utf8'), { scope: 'main' });
    const want = new Map<string, { results: number; maxTurnsAfter: number }>();
    for (const row of rows) {
      const w = want.get(row.tool) ?? { results: 0, maxTurnsAfter: 0 };
      w.results++; w.maxTurnsAfter = Math.max(w.maxTurnsAfter, row.turnsAfter);
      want.set(row.tool, w);
    }
    const got = new Map<string, { results: number; maxTurnsAfter: number }>(
      k.contextLifetime.byTool.map((t: any) => [t.tool, { results: t.results, maxTurnsAfter: t.maxTurnsAfter }])
    );
    assert.deepStrictEqual(got, want);
    // Pins the fixture itself: Read /a.ts lives 1 turn (msg_2), Read /b.ts 3 (msg_4..msg_6, the duplicate boundary ends it), Bash 2.
    assert.deepStrictEqual(rows.map(x => [x.tool, x.turnsAfter]), [['Read', 1], ['Read', 3], ['Bash', 2]]);
  })) p++; else f++;

  if (test('missing file → null', () => {
    assert.strictEqual(analyzeSession('/no/such/transcript.jsonl'), null);
    assert.strictEqual(analyzeSession('/nonexistent.jsonl'), null);
  })) p++; else f++;

  if (test('the main transcript is read once — the agent scan shares the analysis read (#459)', () => {
    const main = fixture([
      toolUseRec([tu('toolu_A', 'Agent', { subagent_type: 'Explore', description: 'look' })], '2026-07-01T10:00:00Z', undefined, 'msg_A'),
      resultRec('toolu_A', '2026-07-01T10:00:05Z', { toolUseResult: { agentId: 'abc123', totalTokens: 500 }, content: 'done' })
    ]);
    subagentFile(main, 'abc123', [
      usageRec({ input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 400, cache_read_input_tokens: 1000 }, '2026-07-01T10:00:01Z', { id: 'm1' })
    ]);
    const orig = fs.readFileSync;
    let mainReads = 0;
    (fs as any).readFileSync = (p: any, ...rest: any[]) => {
      if (p === main) mainReads++;
      return (orig as any)(p, ...rest);
    };
    let a;
    try { a = analyzeSession(main)!; } finally { (fs as any).readFileSync = orig; }
    assert.strictEqual(mainReads, 1);
    assert.deepStrictEqual(a.bySubagent.map(s => [s.id, s.tokens]), [['toolu_A', 1550]]);
  })) p++; else f++;

  // A background completion landing mid-turn is written without a `message` (test/sessions/agents.test.ts queueOpRec / attachmentRec), so it fails
  // isConversationRecord — the agent scan has to see it before the loop's skips, or the launch reads as running forever.
  const notifyXml = (agentId: string) =>
    `<task-notification>\n<task-id>${agentId}</task-id>\n<status>completed</status>\n<usage><subagent_tokens>4321</subagent_tokens><tool_uses>3</tool_uses><duration_ms>9000</duration_ms></usage>\n</task-notification>`;
  const asyncWorld = (completion: unknown) => fixture([
    toolUseRec([tu('toolu_Q', 'Agent', { subagent_type: 'Explore', description: 'bg' })], '2026-07-01T10:00:00Z', undefined, 'msg_Q'),
    resultRec('toolu_Q', '2026-07-01T10:00:01Z', { content: 'Async agent launched successfully. agentId: q1', toolUseResult: { isAsync: true, agentId: 'q1' } }),
    completion,
    usageRec({ input_tokens: 10 }, '2026-07-01T10:00:20Z', { id: 'msg_after' })
  ]);
  const shapes: [string, unknown][] = [
    ['queue-operation', { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-07-01T10:00:10Z', sessionId: 's1', content: notifyXml('q1') }],
    ['attachment', {
      type: 'attachment', timestamp: '2026-07-01T10:00:10Z',
      attachment: { type: 'queued_command', commandMode: 'prompt', timestamp: '2026-07-01T10:00:10Z', prompt: notifyXml('q1') }
    }]
  ];
  for (const [shape, rec] of shapes) {
    if (test(`a completion shaped as ${shape} (no message) still reaches the agent scan`, () => {
      const file = asyncWorld(rec);
      const a = analyzeSession(file)!;
      assert.strictEqual(a.bySubagent.length, 1);
      assert.strictEqual(a.bySubagent[0].status, 'done');
      assert.strictEqual(a.bySubagent[0].tokens, 4321);
      assert.deepStrictEqual(a.bySubagent, readAgents(file)!.filter(x => !x.resumed));
    })) p++; else f++;
  }

  // ── #721: analyzeSessionAsync is the same fold read in slices — the sync reader is its oracle ──
  const bothAgree = async (file: string, id?: string): Promise<void> => {
    const want = analyzeSync(file, id);
    assert.ok(want !== undefined);
    assert.deepStrictEqual(await analyzeSessionAsync(file, id), want, file);
  };
  for (const [label, slice] of [['64-byte slices', 64], ['the default slice', undefined]] as const) {
    if (await testAsync(`analyzeSessionAsync deep-equals analyzeSession on every fixture above, at ${label}`, async () => {
      assert.ok(analysed.size > 50, `only ${analysed.size} fixtures recorded`);
      _setFoldSliceBytes(slice);
      try {
        for (const { file, id } of analysed.values()) await bothAgree(file, id);
      } finally { _setFoldSliceBytes(); }
    })) p++; else f++;
  }

  if (await testAsync('a final record with no trailing newline is analysed by both readers, and its mirror with one too', async () => {
    const recs = [
      usageRec({ input_tokens: 10, output_tokens: 5 }, '2026-07-01T10:00:00Z', { id: 'm1' }),
      usageRec({ input_tokens: 20, output_tokens: 7 }, '2026-07-01T10:00:01Z', { id: 'm2', model: 'claude-sonnet-4-5' })
    ];
    const bare = fixture(recs);
    const ended = fixture(recs);
    fs.appendFileSync(ended, '\n');
    _setFoldSliceBytes(64);
    try {
      for (const file of [bare, ended]) {
        const a = await analyzeSessionAsync(file);
        assert.deepStrictEqual(a, analyzeSync(file));
        // The last record's turn and model are counted, so the unterminated line was read.
        assert.strictEqual(a!.totals.output, 12);
        assert.ok(a!.models.includes('claude-sonnet-4-5'));
      }
    } finally { _setFoldSliceBytes(); }
  })) p++; else f++;

  if (await testAsync('a multibyte character straddling a slice boundary decodes the same in both readers', async () => {
    // Pad the first line so that 'é' (2 bytes) and '🙂' (4 bytes) land across a 64-byte boundary for some padding length.
    for (let pad = 0; pad < 8; pad++) {
      const text = 'x'.repeat(pad) + 'é🙂é🙂é🙂é🙂é🙂é🙂é🙂é🙂';
      const file = fixture([
        { timestamp: '2026-07-01T10:00:00Z', cwd: '/tmp/' + text, message: { role: 'user', content: text } },
        usageRec({ input_tokens: 1 }, '2026-07-01T10:00:01Z', { id: 'm1' })
      ]);
      _setFoldSliceBytes(64);
      try {
        const a = await analyzeSessionAsync(file);
        assert.deepStrictEqual(a, analyzeSync(file));
        assert.strictEqual(a!.cwd, '/tmp/' + text);
      } finally { _setFoldSliceBytes(); }
    }
  })) p++; else f++;

  if (await testAsync('analyzeSessionAsync reads subagent files one slice per event-loop turn, to the sync reader’s figures (#803)', async () => {
    const file = fixture([
      toolUseRec([{ type: 'tool_use', id: 't1', name: 'Agent', input: { subagent_type: 'Explore', description: 'one' } }], '2026-07-01T10:00:00Z'),
      resultRec('t1', '2026-07-01T10:01:00Z', { toolUseResult: { agentId: 'aOne', totalTokens: 10 } }),
      toolUseRec([{ type: 'tool_use', id: 't2', name: 'Agent', input: { subagent_type: 'Explore', description: 'two' } }], '2026-07-01T10:02:00Z'),
      resultRec('t2', '2026-07-01T10:03:00Z', { toolUseResult: { totalTokens: 10 } })
    ]);
    for (const [id, meta] of [['aOne', undefined], ['aTwo', { toolUseId: 't2' }]] as const) {
      subagentFile(file, id, Array.from({ length: 10 }, (_, i) => usageRec({ input_tokens: 100 }, '2026-07-01T10:00:10Z', { id: `${id}-${i}` })), meta);
    }
    _resetSessionSpendCache();
    const want = analyzeSync(file)!;
    assert.strictEqual(want.subagentTotals.count, 2);
    assert.strictEqual(want.subagentTotals.tokens, 2000);
    _resetSessionSpendCache();
    _setSpendSliceBytes(64);
    let turn = 0;
    let on = true;
    const tick = (): void => { if (on) { turn++; setImmediate(tick); } };
    setImmediate(tick);
    const perTurn = new Map<number, number>();
    try {
      const { result } = await bytesReadAsync(
        () => analyzeSessionAsync(file), p => p.includes(`${path.sep}subagents${path.sep}`), n => { perTurn.set(turn, (perTurn.get(turn) ?? 0) + n); }
      );
      assert.deepStrictEqual(result, want);
      assert.ok(Math.max(...perTurn.values()) <= 64, `one turn read ${Math.max(...perTurn.values())} subagent bytes`);
    } finally { on = false; _resetSessionSpendCache(); }
  })) p++; else f++;

  if (await testAsync('analyzeSessionAsync on a missing file → null', async () => {
    assert.strictEqual(await analyzeSessionAsync('/no/such/transcript.jsonl'), null);
  })) p++; else f++;

  console.log('\nPassed: ' + p + '  Failed: ' + f + '\n');
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
