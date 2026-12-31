/**
 * `readSubagentFacts` and its sliced form for a whole session (#588, #891): the facts a subagent row gets from the subagent's own meta file and
 * transcript tail. Records are shaped like the real ones quoted in the plan's D1 (rate-limit API errors, measured 2026-11-27).
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { _resetSubagentFactsMemo, FACTS_SESSIONS_MAX, readSubagentFacts, readSubagentFactsAsync } from '../../server/lib/subagent-facts.js';
import { setWarmSliceMs } from '../../server/lib/transcript.js';
import { bytesReadAsync, failReads, filesReadAsync } from '../fs-bytes.js';

function test(name: string, fn: () => void): boolean {
  _resetSubagentFactsMemo();
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  _resetSubagentFactsMemo();
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** How often `fn` opened a subagent transcript and a meta file. */
async function reads<T>(fn: () => Promise<T>): Promise<{ result: T; tails: number; metas: number }> {
  const { result: { result, files }, opens } = await bytesReadAsync(
    () => filesReadAsync(fn, p => p.endsWith('.meta.json')), p => /agent-[^/]*\.jsonl$/.test(p));
  return { result, tails: opens, metas: files.length };
}

/** A main transcript path and its `subagents/` dir (created). */
function session(): { main: string; dir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-subfacts-'));
  const main = path.join(root, 'sess.jsonl');
  fs.writeFileSync(main, '');
  const dir = path.join(root, 'sess', 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  return { main, dir };
}

const jsonl = (recs: unknown[]): string => recs.map(r => JSON.stringify(r)).join('\n') + '\n';
const assistantTool = (name: string, input: Record<string, unknown>) =>
  ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't-' + name, name, input }] } });
const assistantText = (text: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'assistant', ...extra, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const userText = (text: string) => ({ type: 'user', message: { role: 'user', content: text } });
const rejected = {
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true,
    content: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file)." }] }
};
const rateLimit = assistantText("You've hit your session limit · resets 5:30pm", { isApiErrorMessage: true, error: 'rate_limit' });

export async function run(): Promise<number> {
  console.log('\n=== subagent-facts.ts ===\n');
  let p = 0, f = 0;

  if (test('9: meta background/model — requestShape and model, then pickedEffortModel, else null; malformed and missing read as absent', () => {
    const cases: [string | null, { background: boolean | null; model: string | null }][] = [
      [JSON.stringify({ requestShape: 'background', model: 'm1' }), { background: true, model: 'm1' }],
      [JSON.stringify({ requestShape: 'foreground', pickedEffortModel: 'm2' }), { background: false, model: 'm2' }],
      [JSON.stringify({ agentType: 'x' }), { background: null, model: null }],
      ['{not json', { background: null, model: null }],
      [null, { background: null, model: null }]
    ];
    for (const [meta, want] of cases) {
      _resetSubagentFactsMemo();
      const { main, dir } = session();
      fs.writeFileSync(path.join(dir, 'agent-a1.jsonl'), jsonl([assistantText('hi')]));
      if (meta !== null) fs.writeFileSync(path.join(dir, 'agent-a1.meta.json'), meta);
      const got = readSubagentFacts(main, 'a1', true);
      assert.deepStrictEqual({ background: got.background, model: got.model }, want, String(meta));
    }
  })) p++; else f++;

  if (test('10: lastWriteAt is the transcript mtime; a missing transcript nulls all three file facts', () => {
    const { main, dir } = session();
    const file = path.join(dir, 'agent-a1.jsonl');
    fs.writeFileSync(file, jsonl([assistantTool('Read', { file_path: '/a' })]));
    const when = new Date('2026-11-27T10:00:00.000Z');
    fs.utimesSync(file, when, when);
    assert.strictEqual(readSubagentFacts(main, 'a1', true).lastWriteAt, new Date(fs.statSync(file).mtimeMs).toISOString());
    assert.strictEqual(readSubagentFacts(main, 'a1', true).lastWriteAt, '2026-11-27T10:00:00.000Z');
    const none = readSubagentFacts(main, 'nope', true);
    assert.deepStrictEqual([none.lastWriteAt, none.lastTool, none.blockedReason], [null, null, null]);
  })) p++; else f++;

  if (test('11: lastTool is the newest tool_use as Name(label), cut to 80 with …; none → null', () => {
    const { main, dir } = session();
    const file = path.join(dir, 'agent-a1.jsonl');
    fs.writeFileSync(file, jsonl([assistantTool('Read', { file_path: '/a/b.ts' }), assistantTool('Bash', { command: 'pnpm test' }), userText('ok')]));
    assert.strictEqual(readSubagentFacts(main, 'a1', false).lastTool, 'Bash(pnpm test)');
    _resetSubagentFactsMemo();
    const long = 'x'.repeat(200);
    fs.writeFileSync(file, jsonl([assistantTool('Bash', { command: long })]));
    assert.strictEqual(readSubagentFacts(main, 'a1', false).lastTool, 'Bash(' + 'x'.repeat(79) + '…)');
    _resetSubagentFactsMemo();
    fs.writeFileSync(file, jsonl([assistantTool('SubagentHandback', { report: 'APPROVE\n\n  [I] a.ts:1' })]));
    assert.strictEqual(readSubagentFacts(main, 'a1', false).lastTool, 'SubagentHandback(APPROVE [I] a.ts:1)', 'whitespace runs collapse to one space');
    _resetSubagentFactsMemo();
    fs.writeFileSync(file, jsonl([assistantTool('TodoWrite', {})]));
    assert.strictEqual(readSubagentFacts(main, 'a1', false).lastTool, 'TodoWrite', 'an empty label gives the bare name');
    _resetSubagentFactsMemo();
    fs.writeFileSync(file, jsonl([assistantText('no tools here'), userText('fine')]));
    assert.strictEqual(readSubagentFacts(main, 'a1', false).lastTool, null);
  })) p++; else f++;

  if (test('12: blockedReason on a running subagent, one case per last record (D1)', () => {
    const cases: [unknown[], string | null, string][] = [
      [[rateLimit], 'rate-limit', 'error: rate_limit'],
      [[assistantText('API Error: 429 {"type":"error"}', { isApiErrorMessage: true })], 'rate-limit', '429 text on an API error'],
      [[assistantText('Rate limit exceeded', { isApiErrorMessage: true })], 'rate-limit', '"rate limit" text on an API error'],
      [[assistantText('usage limit reached', { isApiErrorMessage: true })], 'rate-limit', '"usage limit" text on an API error'],
      [[assistantText('the rate limit is fine')], null, 'an ordinary reply mentioning rate limit'],
      [[assistantText('API Error: 500 overloaded', { isApiErrorMessage: true, error: 'server_error' })], null, 'server_error'],
      [[rejected], 'rejected', 'rejected tool use'],
      [[userText('[Request interrupted by user]')], 'interrupted', 'interrupted'],
      [[rateLimit, { type: 'attachment', attachment: { type: 'x' } }, { type: 'api-request', requestId: 'r' }], 'rate-limit', 'non-message records skipped']
    ];
    for (const [recs, want, label] of cases) {
      _resetSubagentFactsMemo();
      const { main, dir } = session();
      fs.writeFileSync(path.join(dir, 'agent-a1.jsonl'), jsonl(recs));
      assert.strictEqual(readSubagentFacts(main, 'a1', true).blockedReason, want, label);
    }
  })) p++; else f++;

  if (test('12b: tool_result and content-array text read through the shared transcript-text reader', () => {
    const rejectedText = "The user doesn't want to proceed with this tool use. The tool use was rejected.";
    const cases: [unknown[], string | null, string][] = [
      // an image beside the text block adds nothing and hides nothing
      [[{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1',
        content: [{ type: 'text', text: rejectedText }, { type: 'image', source: {} }] }] } }], 'rejected', 'text + image tool_result'],
      // delta, pinned on purpose: a bare string block inside a content array now counts (contentText accepts it)
      [[{ type: 'user', message: { role: 'user', content: ['[Request interrupted by user]'] } }], 'interrupted', 'bare string block']
    ];
    for (const [recs, want, label] of cases) {
      _resetSubagentFactsMemo();
      const { main, dir } = session();
      fs.writeFileSync(path.join(dir, 'agent-a1.jsonl'), jsonl(recs));
      assert.strictEqual(readSubagentFacts(main, 'a1', true).blockedReason, want, label);
    }
  })) p++; else f++;

  if (test('13: a finished subagent gets blockedReason null, rate-limit tail or not', () => {
    const { main, dir } = session();
    fs.writeFileSync(path.join(dir, 'agent-a1.jsonl'), jsonl([rateLimit]));
    assert.strictEqual(readSubagentFacts(main, 'a1', false).blockedReason, null);
    assert.strictEqual(readSubagentFacts(main, 'a1', true).blockedReason, 'rate-limit', 'mirror: the same memo entry answers running');
  })) p++; else f++;

  if (test('14: memo — an unchanged file is not re-read; a size change is', () => {
    const { main, dir } = session();
    const file = path.join(dir, 'agent-a1.jsonl');
    fs.writeFileSync(file, jsonl([assistantTool('Read', { file_path: '/a' })]));
    const pinned = new Date('2026-11-27T10:00:00.000Z');
    fs.utimesSync(file, pinned, pinned);
    const first = readSubagentFacts(main, 'a1', true);
    assert.deepStrictEqual(readSubagentFacts(main, 'a1', true), first);
    fs.chmodSync(file, 0o000);
    try {
      assert.deepStrictEqual(readSubagentFacts(main, 'a1', true), first, 'a memo hit never opens the file');
    } finally { fs.chmodSync(file, 0o644); }
    fs.appendFileSync(file, jsonl([assistantTool('Grep', { pattern: 'needle' })]));
    fs.utimesSync(file, pinned, pinned); // only the size moved
    assert.strictEqual(readSubagentFacts(main, 'a1', true).lastTool, 'Grep(needle)');
  })) p++; else f++;

  if (test('15: a 100,000-character tool result as the last record hides neither lastTool nor blockedReason (#854)', () => {
    const { main, dir } = session();
    const file = path.join(dir, 'agent-a1.jsonl');
    const result = (content: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content }] } });
    fs.writeFileSync(file, jsonl([assistantTool('Bash', { command: 'pnpm test' }), result('x'.repeat(100_000))]));
    assert.strictEqual(readSubagentFacts(main, 'a1', true).lastTool, 'Bash(pnpm test)');
    fs.writeFileSync(file, jsonl([assistantTool('Bash', { command: 'pnpm test' }), result('The tool use was rejected' + 'x'.repeat(100_000))]));
    assert.strictEqual(readSubagentFacts(main, 'a1', true).blockedReason, 'rejected');
  })) p++; else f++;

  /** `n` subagents in `dir`, each with a transcript and a meta file. */
  const plant = (dir: string, n: number): { agentId: string; running: boolean }[] => Array.from({ length: n }, (_, i) => {
    fs.writeFileSync(path.join(dir, `agent-a${i}.jsonl`), jsonl([assistantTool('Read', { file_path: `/f${i}` }), ...(i % 3 === 0 ? [rateLimit] : [])]));
    fs.writeFileSync(path.join(dir, `agent-a${i}.meta.json`), JSON.stringify({ requestShape: i % 2 ? 'background' : 'foreground', model: `m${i}` }));
    return { agentId: `a${i}`, running: i % 4 !== 0 };
  });

  if (await testAsync('16: 600 subagents of one session — the second read opens no transcript and no meta file; one that grew is the only one read (#891)', async () => {
    const { main, dir } = session();
    const rows = plant(dir, 600);
    const first = await reads(() => readSubagentFactsAsync(main, rows));
    assert.deepStrictEqual([first.tails, first.metas], [600, 600], 'the watch sees the cold reads');
    const second = await reads(() => readSubagentFactsAsync(main, rows));
    assert.deepStrictEqual([second.tails, second.metas], [0, 0]);
    assert.deepStrictEqual(second.result, first.result);
    fs.appendFileSync(path.join(dir, 'agent-a5.jsonl'), jsonl([assistantTool('Grep', { pattern: 'needle' })]));
    const third = await reads(() => readSubagentFactsAsync(main, rows));
    assert.deepStrictEqual([third.tails, third.metas], [1, 1]);
    assert.strictEqual(third.result[5]!.lastTool, 'Grep(needle)');
    assert.deepStrictEqual(third.result.filter((_, i) => i !== 5), first.result.filter((_, i) => i !== 5));
  })) p++; else f++;

  if (await testAsync('17: the sliced read equals the synchronous one, in the rows\' order, one subagent per turn, missing files included (#891)', async () => {
    const { main, dir } = session();
    const planted = plant(dir, 12);
    fs.rmSync(path.join(dir, 'agent-a3.jsonl'));
    fs.rmSync(path.join(dir, 'agent-a4.meta.json'));
    // A resumed run is a second row of the same subagent, so an id can come twice, with another `running`.
    const rows = [...planted.reverse(), { agentId: 'gone', running: true }, { agentId: 'a7', running: false }];
    const want = rows.map(r => readSubagentFacts(main, r.agentId, r.running));
    _resetSubagentFactsMemo();
    setWarmSliceMs(0);
    let turn = 0;
    let on = true;
    const tick = (): void => { if (!on) return; turn++; setImmediate(tick); };
    setImmediate(tick);
    const perTurn = new Map<number, Set<string>>();
    const saw = (p: string): void => {
      perTurn.set(turn, (perTurn.get(turn) ?? new Set()).add(path.basename(p).replace(/\.meta\.json$|\.jsonl$/, '')));
    };
    try {
      const { result } = await filesReadAsync(() => readSubagentFactsAsync(main, rows), p => p.endsWith('.meta.json'), saw);
      assert.deepStrictEqual(result, want);
      assert.ok(perTurn.size > 1);
      for (const ids of perTurn.values()) assert.strictEqual(ids.size, 1, `one turn read ${[...ids].join(', ')}`);
    } finally {
      on = false;
      setWarmSliceMs(null);
    }
  })) p++; else f++;

  if (await testAsync('18: one session past the cap drops the longest-unused session only, with all its subagents (#891)', async () => {
    const all = Array.from({ length: FACTS_SESSIONS_MAX + 1 }, () => { const s = session(); return { main: s.main, rows: plant(s.dir, 2) }; });
    assert.strictEqual(all.length, 33);
    for (const s of all.slice(0, -1)) await readSubagentFactsAsync(s.main, s.rows);
    // The first one is used again, so the second is now the longest unused.
    assert.strictEqual((await reads(() => readSubagentFactsAsync(all[0]!.main, all[0]!.rows))).tails, 0);
    await readSubagentFactsAsync(all.at(-1)!.main, all.at(-1)!.rows);
    for (const i of [0, 2, 32]) {
      assert.strictEqual((await reads(() => readSubagentFactsAsync(all[i]!.main, all[i]!.rows))).tails, 0, `session ${i} is still held`);
    }
    assert.strictEqual((await reads(() => readSubagentFactsAsync(all[1]!.main, all[1]!.rows))).tails, 2);
  })) p++; else f++;

  if (await testAsync('19: a subagent the session no longer lists is forgotten, the others are not (#891)', async () => {
    const { main, dir } = session();
    const rows = plant(dir, 3);
    await readSubagentFactsAsync(main, rows);
    assert.strictEqual((await reads(() => readSubagentFactsAsync(main, rows.slice(1)))).tails, 0);
    assert.strictEqual((await reads(() => readSubagentFactsAsync(main, rows))).tails, 1);
  })) p++; else f++;

  const readers: [string, (main: string) => Promise<{ background: boolean | null; model: string | null }>][] = [
    ['readSubagentFacts', async main => readSubagentFacts(main, 'a1', true)],
    ['readSubagentFactsAsync', async main => (await readSubagentFactsAsync(main, [{ agentId: 'a1', running: true }]))[0]!]
  ];
  for (const [name, read] of readers) {
    if (await testAsync(`20: a meta file written or changed after the first read is read again, the transcript unchanged — ${name}`, async () => {
      const { main, dir } = session();
      const meta = path.join(dir, 'agent-a1.meta.json');
      const facts = async () => { const { background, model } = await read(main); return { background, model }; };
      const writeMeta = (body: unknown, at: string): void => {
        fs.writeFileSync(meta, JSON.stringify(body));
        fs.utimesSync(meta, new Date(at), new Date(at));
      };
      fs.writeFileSync(path.join(dir, 'agent-a1.jsonl'), jsonl([assistantText('hi')]));
      assert.deepStrictEqual(await facts(), { background: null, model: null }, 'no meta file');
      writeMeta({ requestShape: 'background', model: 'm1' }, '2026-11-27T10:00:00.000Z');
      assert.deepStrictEqual(await facts(), { background: true, model: 'm1' }, 'meta file written');
      writeMeta({ requestShape: 'foreground', model: 'm2' }, '2026-11-27T10:01:00.000Z');
      assert.deepStrictEqual(await facts(), { background: false, model: 'm2' }, 'meta file changed');
    })) p++; else f++;
  }

  if (await testAsync('21: a malformed meta file is read once for two calls; one that cannot be opened is read again at the next call (#949)', async () => {
    const { main, dir } = session();
    fs.writeFileSync(path.join(dir, 'agent-a1.jsonl'), jsonl([assistantText('hi')]));
    const meta = path.join(dir, 'agent-a1.meta.json');
    fs.writeFileSync(meta, '{not json');
    const twice = await reads(async () => [readSubagentFacts(main, 'a1', true).background, readSubagentFacts(main, 'a1', true).background]);
    assert.deepStrictEqual([twice.result, twice.metas], [[null, null], 1]);

    fs.writeFileSync(meta, JSON.stringify({ requestShape: 'background', model: 'm1' }));
    const broken = failReads(q => q === meta);
    try { assert.strictEqual(readSubagentFacts(main, 'a1', true).model, null); } finally { broken.restore(); }
    assert.strictEqual(readSubagentFacts(main, 'a1', true).model, 'm1');
  })) p++; else f++;

  console.log('\nPassed: ' + p + '  Failed: ' + f + '\n');
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
