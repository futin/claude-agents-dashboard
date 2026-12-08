/**
 * Characterization of the six readers of an assistant usage line — the ledger (`usage-ledger.ts`), the rates audit (`scripts/lib/transcript-audit.ts`),
 * subagent spend (`readSubagentUsage`) and session spend (`readSessionSpend`), both in `session-spend.ts`, the session analysis (`analyze.ts`) and the
 * token-weight check (`scripts/check-token-weights.ts`). They share one parse (`usage-line.ts`) but keep their own gates on purpose, so each scenario pins
 * every caller's total side by side: a change to one gate shows up as one cell, never as a silent drift between readers. Every fixture puts its tokens in
 * `input_tokens` only, so each reader's figure is that one class — except the weight check, which reads no input class: `weightsCr` moves the same count
 * into `cache_read_input_tokens` for it.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { collect } from '../../scripts/check-token-weights.js';
import { readRecords } from '../../scripts/lib/transcript-audit.js';
import { _resetAgentsCache } from '../../server/lib/agents-cache.js';
import { analyzeSession } from '../../server/lib/analyze.js';
import { _resetSessionSpendCache, readSessionSpend, readSubagentUsage } from '../../server/lib/session-spend.js';
import { resetSettings, setSettings } from '../../server/lib/settings.js';
import { LEDGER_FILE, recordLedgerTick, resetLedgerRecorder } from '../../server/lib/usage-ledger.js';

async function test(name: string, fn: () => void | Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const T0 = 1_700_000_000_000;
const MIN = 60_000;
const SESSION = '11111111-1111-4111-8111-111111111111';

interface Opts { id?: string; model?: string; ts?: boolean }

/** One assistant record spending `input` input tokens and nothing else. */
function rec(input: number, { id, model = 'claude-opus-4-8', ts = true }: Opts = {}): unknown {
  return {
    type: 'assistant',
    ...(ts ? { timestamp: new Date(T0 + 10_000).toISOString() } : {}),
    message: {
      role: 'assistant', content: [],
      ...(id ? { id } : {}),
      ...(model ? { model } : {}),
      usage: { input_tokens: input, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
    }
  };
}

const jsonl = (recs: unknown[]): string => recs.map(r => JSON.stringify(r) + '\n').join('');

/** The ledger's input total for `recs` appended after the seeding tick. */
async function ledgerIn(recs: unknown[]): Promise<number> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-usage-line-ledger-'));
  const root = path.join(dir, 'projects');
  const transcript = path.join(root, '-Users-x-proj', 'sess-1.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '');
  const prevCwd = process.cwd();
  const prevStateDir = process.env.DASHBOARD_STATE_DIR;
  process.chdir(dir); // settings.ts resolves its file from the state dir, set next
  process.env.DASHBOARD_STATE_DIR = dir;
  resetSettings();
  setSettings({ recordUsageHistory: true });
  resetLedgerRecorder();
  try {
    await recordLedgerTick({ dir, root, nowMs: T0 });
    fs.appendFileSync(transcript, jsonl(recs));
    await recordLedgerTick({ dir, root, nowMs: T0 + MIN });
    const file = path.join(dir, LEDGER_FILE);
    const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim()) : [];
    let total = 0;
    for (const l of lines) for (const t of Object.values(JSON.parse(l).tok as Record<string, { in: number }>)) total += t.in;
    return total;
  } finally {
    process.chdir(prevCwd);
    if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir;
    resetSettings();
    resetLedgerRecorder();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The weight check's cache-read total for `recs`, each record's `input_tokens` moved into `cache_read_input_tokens`, the class it sums. */
function weightsCr(recs: unknown[]): number {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-usage-line-weights-'));
  try {
    const moved = recs.map(r => {
      const c = structuredClone(r) as { message: { usage: Record<string, unknown> } };
      c.message.usage.cache_read_input_tokens = c.message.usage.input_tokens;
      c.message.usage.input_tokens = 0;
      return c;
    });
    fs.mkdirSync(path.join(root, '-Users-x-proj'), { recursive: true });
    fs.writeFileSync(path.join(root, '-Users-x-proj', `${SESSION}.jsonl`), jsonl(moved));
    let total = 0;
    for (const s of collect(root, T0).stats.values()) total += s.cr;
    return total;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

interface Totals { ledger: number; audit: number; subagent: number; spend: number; analyze: number; weights: number }

/** Every reader's input total for one transcript holding `recs` (as a main transcript, and as a subagent's for `readSubagentUsage`). */
async function totals(recs: unknown[]): Promise<Totals> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-usage-line-'));
  try {
    const main = path.join(dir, `${SESSION}.jsonl`);
    fs.writeFileSync(main, jsonl(recs));
    const subDir = path.join(dir, SESSION, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'agent-a1.jsonl'), jsonl(recs));

    const audit = readRecords([{ file: main, nested: false, session: SESSION, mtimeMs: 0 }]).reduce((n, r) => n + r.tok.in, 0);
    const subagent = readSubagentUsage(main).reduce((n, s) => n + s.usage.input, 0);
    // Main transcript only: the subagent file is unclaimed by any launch, so session spend never follows it.
    _resetAgentsCache();
    _resetSessionSpendCache();
    const spend = readSessionSpend(main)!.main;
    fs.rmSync(path.join(dir, SESSION), { recursive: true, force: true });
    const analyze = analyzeSession(main)!.totals.input;
    return { ledger: await ledgerIn(recs), audit, subagent, spend, analyze, weights: weightsCr(recs) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function run(): Promise<number> {
  console.log('\n=== usage line: every caller\'s gate, side by side ===\n');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  r(await test('two records sharing a message.id count once in every caller', async () => {
    assert.deepStrictEqual(await totals([rec(5, { id: 'm1' }), rec(5, { id: 'm1' })]), { ledger: 5, audit: 5, subagent: 5, spend: 5, analyze: 5, weights: 5 });
  }));

  r(await test('a zero-token first copy: the ledger counts the second, every other caller lets the first consume the id', async () => {
    assert.deepStrictEqual(await totals([rec(0, { id: 'm1' }), rec(7, { id: 'm1' })]), { ledger: 7, audit: 0, subagent: 0, spend: 0, analyze: 0, weights: 0 });
  }));

  r(await test('a record with no model: dropped by the ledger, the audit and the weight check, counted by the rest', async () => {
    assert.deepStrictEqual(await totals([rec(4, { id: 'm1', model: '' })]), { ledger: 0, audit: 0, subagent: 4, spend: 4, analyze: 4, weights: 0 });
  }));

  r(await test('a record with no timestamp: dropped by the ledger, the audit and the weight check, counted by the rest', async () => {
    assert.deepStrictEqual(await totals([rec(2, { id: 'm1', ts: false })]), { ledger: 0, audit: 0, subagent: 2, spend: 2, analyze: 2, weights: 0 });
  }));

  r(await test('records with no id fail open: each counts once in every caller', async () => {
    assert.deepStrictEqual(await totals([rec(3), rec(3)]), { ledger: 6, audit: 6, subagent: 6, spend: 6, analyze: 6, weights: 6 });
  }));

  r(await test('a non-number token count reads as 0 in every caller', async () => {
    const bad = rec(0, { id: 'm1' }) as { message: { usage: Record<string, unknown> } };
    bad.message.usage.input_tokens = '7';
    assert.deepStrictEqual(await totals([bad, rec(1, { id: 'm2' })]), { ledger: 1, audit: 1, subagent: 1, spend: 1, analyze: 1, weights: 1 });
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
