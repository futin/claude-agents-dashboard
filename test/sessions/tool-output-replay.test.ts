import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DENY_MESSAGE_BYTES, TRIM_POINTER_BYTES, bashKind, extractResults, simulate, trimmedSize, type ResultRow
} from '../../server/lib/tool-output-replay.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const jsonl = (records: unknown[]): string => records.map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n');

/** One assistant record of turn `id` firing the given tool_use blocks. */
function use(id: string, blocks: Array<{ id: string; name: string; input?: Record<string, unknown> }>, extra: Record<string, unknown> = {}) {
  return {
    type: 'assistant', ...extra,
    message: {
      role: 'assistant', id,
      usage: { input_tokens: 1, output_tokens: 1 },
      content: blocks.map(b => ({ type: 'tool_use', id: b.id, name: b.name, input: b.input ?? {} }))
    }
  };
}
/** A plain assistant turn (text only) — one more replay of everything before it. */
function say(id: string, extra: Record<string, unknown> = {}) {
  return { type: 'assistant', ...extra, message: { role: 'assistant', id, usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: 'ok' }] } };
}
/** One user record carrying a tool_result. */
function result(toolUseId: string, content: unknown, extra: Record<string, unknown> = {}) {
  return { type: 'user', ...extra, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] } };
}
const boundary = { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } };

function row(partial: Partial<ResultRow>): ResultRow {
  return { tool: 'Bash', kind: '', bytes: 0, ranged: false, isError: false, turnsAfter: 0, trimmedBytes: 0, scope: 'main', ...partial };
}

export function run(): number {
  console.log('\ntool-output-replay');
  let p = 0, f = 0;

  if (test('pairs tool_use with tool_result and sizes the result in UTF-8 bytes', () => {
    const rows = extractResults(jsonl([
      use('m1', [{ id: 't1', name: 'Bash', input: { command: 'ls' } }]),
      result('t1', 'é'.repeat(10)),
      say('m2')
    ]), { scope: 'main' });
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].tool, 'Bash');
    assert.strictEqual(rows[0].bytes, 20);
  })) p++; else f++;

  if (test('block-array content is joined text; an image block adds no bytes', () => {
    const rows = extractResults(jsonl([
      use('m1', [{ id: 't1', name: 'mcp__x__y' }]),
      result('t1', [{ type: 'text', text: 'abc' }, { type: 'image', source: { data: 'AAAA' } }, { type: 'text', text: 'de' }])
    ]), { scope: 'main' });
    assert.strictEqual(rows[0].bytes, 5);
  })) p++; else f++;

  if (test('a Read with offset or limit is ranged; a bare Read is not', () => {
    const rows = extractResults(jsonl([
      use('m1', [
        { id: 'a', name: 'Read', input: { file_path: '/x' } },
        { id: 'b', name: 'Read', input: { file_path: '/x', offset: 10 } },
        { id: 'c', name: 'Read', input: { file_path: '/x', limit: 50 } }
      ]),
      result('a', 'x'), result('b', 'x'), result('c', 'x')
    ]), { scope: 'main' });
    assert.deepStrictEqual(rows.map(r => r.ranged), [false, true, true]);
  })) p++; else f++;

  if (test('is_error and <tool_use_error> both mark a row as an error', () => {
    const rows = extractResults(jsonl([
      use('m1', [{ id: 'a', name: 'Bash' }, { id: 'b', name: 'Read' }]),
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'boom', is_error: true }] } },
      result('b', '<tool_use_error>File does not exist.</tool_use_error>')
    ]), { scope: 'main' });
    assert.deepStrictEqual(rows.map(r => r.isError), [true, true]);
  })) p++; else f++;

  if (test('text + image content is the text alone; plain text is not an error', () => {
    const rows = extractResults(jsonl([
      use('m1', [{ id: 'a', name: 'mcp__x__y' }, { id: 'b', name: 'Bash' }]),
      result('a', [{ type: 'text', text: 'a' }, { type: 'image', source: {} }]),
      result('b', 'all fine')
    ]), { scope: 'main' });
    assert.deepStrictEqual(rows.map(r => r.bytes), [1, 8]);
    assert.deepStrictEqual(rows.map(r => r.isError), [false, false]);
  })) p++; else f++;

  if (test('<tool_use_error> inside block-array content marks an error too', () => {
    const rows = extractResults(jsonl([
      use('m1', [{ id: 'a', name: 'Read' }]),
      result('a', [{ type: 'text', text: '<tool_use_error>nope</tool_use_error>' }])
    ]), { scope: 'main' });
    assert.deepStrictEqual(rows.map(r => r.isError), [true]);
  })) p++; else f++;

  // Delta, pinned on purpose: the shared toolResultText keeps any inner block carrying a string `.text`, whatever its type.
  if (test('an inner block of a non-text type with a string text contributes it', () => {
    const rows = extractResults(jsonl([
      use('m1', [{ id: 'a', name: 'mcp__x__y' }]),
      result('a', [{ type: 'other', text: 'x' }])
    ]), { scope: 'main' });
    assert.strictEqual(rows[0].bytes, 1);
  })) p++; else f++;

  if (test('a tool_result replayed after compaction is counted once', () => {
    const rows = extractResults(jsonl([
      use('m1', [{ id: 't1', name: 'Bash' }]),
      result('t1', 'hello'),
      boundary,
      use('m1', [{ id: 't1', name: 'Bash' }]),
      result('t1', 'hello')
    ]), { scope: 'main' });
    assert.strictEqual(rows.length, 1);
  })) p++; else f++;

  if (test('turnsAfter counts distinct assistant turns after the result, up to the next compact boundary', () => {
    const rows = extractResults(jsonl([
      use('m1', [{ id: 'a', name: 'Bash' }]),
      result('a', 'x'),
      say('m2'), say('m2'),            // one turn split over two records
      say('m3'),
      use('m4', [{ id: 'b', name: 'Bash' }]),
      result('b', 'y'),
      say('m5'),
      boundary,
      say('m6'), say('m7')
    ]), { scope: 'main' });
    assert.strictEqual(rows[0].turnsAfter, 4, 'a is replayed by m2, m3, m4, m5');
    assert.strictEqual(rows[1].turnsAfter, 1, 'b is replayed by m5 only; m6 and m7 come after the boundary');
  })) p++; else f++;

  if (test('main scope skips sidechain records; subagent scope keeps them', () => {
    const text = jsonl([
      use('m1', [{ id: 't1', name: 'Bash' }], { isSidechain: true }),
      result('t1', 'hello', { isSidechain: true }),
      say('m2', { isSidechain: true })
    ]);
    assert.strictEqual(extractResults(text, { scope: 'main' }).length, 0);
    const sub = extractResults(text, { scope: 'subagent' });
    assert.strictEqual(sub.length, 1);
    assert.strictEqual(sub[0].scope, 'subagent');
    assert.strictEqual(sub[0].turnsAfter, 1);
  })) p++; else f++;

  if (test('malformed lines and results without a matching tool_use are skipped', () => {
    const rows = extractResults(jsonl(['{not json', result('ghost', 'x'), use('m1', [{ id: 't1', name: 'Grep' }]), result('t1', 'ok')]), { scope: 'main' });
    assert.deepStrictEqual(rows.map(r => r.tool), ['Grep']);
  })) p++; else f++;

  if (test('trimmedSize leaves short output whole', () => {
    const text = Array.from({ length: 80 }, (_, i) => 'line ' + i).join('\n');
    assert.strictEqual(trimmedSize(text), Buffer.byteLength(text));
  })) p++; else f++;

  if (test('trimmedSize keeps 40 head + 40 tail lines plus the pointer line', () => {
    const lines = Array.from({ length: 1000 }, (_, i) => 'line-' + String(i).padStart(4, '0'));
    const text = lines.join('\n');
    const expected = Buffer.byteLength(lines.slice(0, 40).join('\n')) + Buffer.byteLength(lines.slice(-40).join('\n')) + TRIM_POINTER_BYTES;
    assert.strictEqual(trimmedSize(text), expected);
  })) p++; else f++;

  if (test('trimmedSize caps a single huge line at 2 KB a side', () => {
    const text = 'x'.repeat(50_000);
    assert.strictEqual(trimmedSize(text), 2048 + 2048 + TRIM_POINTER_BYTES);
  })) p++; else f++;

  if (test('extractResults fills trimmedBytes from the result text', () => {
    const big = Array.from({ length: 500 }, (_, i) => 'row ' + i).join('\n');
    const rows = extractResults(jsonl([use('m1', [{ id: 't1', name: 'Bash' }]), result('t1', big)]), { scope: 'main' });
    assert.strictEqual(rows[0].trimmedBytes, trimmedSize(big));
  })) p++; else f++;

  if (test('simulate: read-guard denies only bare Reads over the threshold, net of a ranged re-read', () => {
    const rows = [
      row({ tool: 'Read', bytes: 10_000, turnsAfter: 5 }),
      row({ tool: 'Read', bytes: 20_000, ranged: true, turnsAfter: 5 }),
      row({ tool: 'Read', bytes: 3_000, turnsAfter: 5 }),
      row({ tool: 'Read', bytes: 30_000, isError: true, turnsAfter: 5 })
    ];
    const s = simulate(rows, [4096, 16384]);
    const at4 = s.readGuard.find(r => r.threshold === 4096)!;
    assert.strictEqual(at4.calls, 1);
    assert.strictEqual(at4.savedBytes, 10_000 - DENY_MESSAGE_BYTES);
    assert.strictEqual(at4.savedBytesNet, 10_000 - DENY_MESSAGE_BYTES - 4096);
    assert.strictEqual(at4.savedByteTurns, (10_000 - DENY_MESSAGE_BYTES - 4096) * 5);
    const at16 = s.readGuard.find(r => r.threshold === 16384)!;
    assert.strictEqual(at16.calls, 0);
    assert.strictEqual(at16.savedBytes, 0);
  })) p++; else f++;

  if (test('simulate: bash-trim saves bytes minus the trimmed size, weighted by turnsAfter', () => {
    const rows = [
      row({ tool: 'Bash', bytes: 10_000, trimmedBytes: 1_500, turnsAfter: 2 }),
      row({ tool: 'Bash', bytes: 2_000, trimmedBytes: 2_000, turnsAfter: 9 }),
      row({ tool: 'Grep', bytes: 50_000, trimmedBytes: 1_000, turnsAfter: 9 })
    ];
    const at4 = simulate(rows, [4096]).bashTrim[0];
    assert.deepStrictEqual(at4, { threshold: 4096, calls: 1, savedBytes: 8_500, savedByteTurns: 17_000 });
  })) p++; else f++;

  if (test('simulate: byTool totals and per-threshold over-counts, sorted by byte-turns', () => {
    const rows = [
      row({ tool: 'Bash', bytes: 5_000, turnsAfter: 1 }),
      row({ tool: 'Read', bytes: 20_000, turnsAfter: 10 }),
      row({ tool: 'Read', bytes: 1_000, turnsAfter: 10 })
    ];
    const s = simulate(rows, [4096, 16384]);
    assert.deepStrictEqual(s.totals, { calls: 3, bytes: 26_000, byteTurns: 5_000 + 210_000 });
    assert.deepStrictEqual(s.byTool.map(t => t.tool), ['Read', 'Bash']);
    const read = s.byTool[0];
    assert.strictEqual(read.calls, 2);
    assert.strictEqual(read.bytes, 21_000);
    assert.strictEqual(read.byteTurns, 210_000);
    assert.deepStrictEqual(read.over, { 4096: { calls: 1, bytes: 20_000 }, 16384: { calls: 1, bytes: 20_000 } });
    assert.deepStrictEqual(s.byTool[1].over, { 4096: { calls: 1, bytes: 5_000 }, 16384: { calls: 0, bytes: 0 } });
  })) p++; else f++;

  if (test('bashKind sorts deliberate file reads first, then by what the command ran', () => {
    assert.strictEqual(bashKind("cd /repo && sed -n '10,80p' server/lib/scan.ts"), 'read: range (sed -n, awk NR)');
    assert.strictEqual(bashKind("grep -n foo x.ts; sed -n '1,9p' x.ts"), 'read: range (sed -n, awk NR)', 'a chained read counts as a read');
    assert.strictEqual(bashKind('head -n 40 docs/overview.md'), 'read: head/tail');
    assert.strictEqual(bashKind('cat client/src/App.tsx'), 'read: cat');
    assert.strictEqual(bashKind("cat <<'EOF' > out.md\nhi\nEOF"), 'other', 'a heredoc write is not a read');
    assert.strictEqual(bashKind('git diff main...HEAD'), 'git diff/show');
    assert.strictEqual(bashKind('pnpm test'), 'tests');
    assert.strictEqual(bashKind('pnpm typecheck'), 'build/typecheck/lint');
    assert.strictEqual(bashKind('make'), 'other');
  })) p++; else f++;

  if (test('extractResults tags Bash rows with their kind and leaves other tools blank', () => {
    const rows = extractResults(jsonl([
      use('m1', [{ id: 'a', name: 'Bash', input: { command: 'pnpm test' } }, { id: 'b', name: 'Read', input: { file_path: '/x' } }]),
      result('a', 'ok'), result('b', 'x')
    ]), { scope: 'main' });
    assert.deepStrictEqual(rows.map(r => r.kind), ['tests', '']);
  })) p++; else f++;

  if (test('simulate: bashByKind sums Bash rows per kind with bash-trim savings per threshold, sorted by byte-turns', () => {
    const rows = [
      row({ kind: 'tests', bytes: 1_000, trimmedBytes: 1_000, turnsAfter: 1 }),
      row({ kind: 'read: cat', bytes: 10_000, trimmedBytes: 1_500, turnsAfter: 2 }),
      row({ kind: 'read: cat', bytes: 3_000, trimmedBytes: 3_000, turnsAfter: 2 }),
      row({ tool: 'Read', bytes: 50_000, turnsAfter: 9 })
    ];
    const s = simulate(rows, [4096, 16384]);
    assert.deepStrictEqual(s.bashByKind, [
      { kind: 'read: cat', calls: 2, bytes: 13_000, byteTurns: 26_000, trimSavedByteTurns: { 4096: 17_000, 16384: 0 } },
      { kind: 'tests', calls: 1, bytes: 1_000, byteTurns: 1_000, trimSavedByteTurns: { 4096: 0, 16384: 0 } }
    ]);
  })) p++; else f++;

  // The CLI's numeric flags: a value Number() cannot read is refused with exit 1, never carried on as NaN — `st.size > NaN * MB` is always false, so a
  // NaN --max-file-mb would silently switch the size skip off. A valid value still runs (an empty --root, so it finishes at once). --days, and a flag
  // with no value, are refused by the shared reader (`scripts/lib/cli-args.ts`) with its exit 2.
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'tor-cli-'));
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'scripts/tool-output-replay.ts', '--root', empty, ...args], { cwd: ROOT, encoding: 'utf8' });
  for (const [flag, value] of [['--max-file-mb', 'abc'], ['--max-file-mb', '0'], ['--max-file-mb', '-5']] as const) {
    if (test(`CLI: ${flag} ${value} exits 1 naming the flag`, () => {
      const r = cli(flag, value);
      assert.strictEqual(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, new RegExp(`${flag} must be a positive number`));
    })) p++; else f++;
  }
  for (const value of ['4,abc', '4,0', '-4', '']) {
    if (test(`CLI: --thresholds "${value}" exits 1 with nothing printed`, () => {
      const r = cli('--thresholds', value);
      assert.strictEqual(r.status, 1, r.stdout + r.stderr);
      assert.strictEqual(r.stdout, '');
      assert.ok(r.stderr.includes('--thresholds must be positive KB values, comma-separated'), r.stderr);
    })) p++; else f++;
  }
  if (test('CLI: --days abc exits 2 with the shared reader\'s message', () => {
    const r = cli('--days', 'abc');
    assert.strictEqual(r.status, 2, r.stdout + r.stderr);
    assert.strictEqual(r.stderr.trim(), '--days must be a positive whole number, got "abc"');
    assert.strictEqual(r.stdout, '');
  })) p++; else f++;
  for (const [flag, ...rest] of [['--project', '--json'], ['--project'], ['--thresholds', '--json']]) {
    if (test(`CLI: ${[flag, ...rest].join(' ')} exits 2, never taking the next flag as the value`, () => {
      const r = cli(flag, ...rest);
      assert.strictEqual(r.status, 2, r.stdout + r.stderr);
      assert.strictEqual(r.stderr.trim(), `${flag} needs a value, got nothing`);
      assert.strictEqual(r.stdout, '');
    })) p++; else f++;
  }
  if (test('CLI: --project foo --json runs, and prints JSON', () => {
    const r = cli('--project', 'foo', '--json');
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(typeof JSON.parse(r.stdout), 'object');
  })) p++; else f++;
  if (test('CLI: an unknown argument, a stray word included, exits 1 naming it', () => {
    for (const bad of ['--bogus', 'stray']) {
      const r = cli(bad);
      assert.strictEqual(r.status, 1, r.stdout + r.stderr);
      assert.ok(r.stderr.startsWith(`unknown argument ${bad}\nusage: `), r.stderr);
    }
  })) p++; else f++;
  // The shared reader reads the first occurrence only, so a second one is refused: skipping it would let an unknown flag, a missing value or an
  // unreadable value through unseen.
  for (const args of [['--days', '5', '--days', '--bogus'], ['--project', 'a', '--project'], ['--days', '7', '--days', '30'], ['--root', empty]]) {
    const flag = args[0];
    if (test(`CLI: a repeated ${flag} (${flag === '--root' ? 'after the one every case passes' : args.join(' ')}) exits 1 naming it`, () => {
      const r = cli(...args);
      assert.strictEqual(r.status, 1, r.stdout + r.stderr);
      assert.ok(r.stderr.startsWith(`${flag} given more than once\nusage: `), r.stderr);
      assert.strictEqual(r.stdout, '');
    })) p++; else f++;
  }
  if (test('CLI: each value flag given once runs', () => {
    const r = cli('--days', '7', '--project', 'a', '--thresholds', '4,8', '--max-file-mb', '64', '--json');
    assert.strictEqual(r.status, 0, r.stderr);
  })) p++; else f++;
  if (test('CLI: a valid --max-file-mb runs to the end', () => {
    const r = cli('--max-file-mb', '64', '--json');
    assert.strictEqual(r.status, 0, r.stderr);
  })) p++; else f++;
  fs.rmSync(empty, { recursive: true, force: true });

  // The walk, the filters and both outputs over a filled root. Two main sessions and one subagent count; one main is 40 days old; one file is over the size
  // cap. The Read is 2 MB replayed over 3 turns, the subagent's Bash 1 MB over 2, the Grep 100 bytes over 1.
  const filled = fs.mkdtempSync(path.join(os.tmpdir(), 'tor-filled-'));
  const put = (rel: string, records: unknown[]): string => {
    const file = path.join(filled, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, jsonl(records) + '\n');
    return file;
  };
  const x = (bytes: number): string => 'x'.repeat(bytes);
  const side = { isSidechain: true };
  put('-w-alpha/s1.jsonl', [
    use('a1', [{ id: 't1', name: 'Read', input: { file_path: '/big.ts' } }]), result('t1', x(2_097_152)), say('a2'), say('a3'), say('a4')
  ]);
  put('-w-alpha/s1/subagents/agent-a.jsonl', [
    use('b1', [{ id: 't2', name: 'Bash', input: { command: 'cat notes.md' } }], side), result('t2', x(1_048_576), side), say('b2', side), say('b3', side)
  ]);
  put('-w-beta/s2.jsonl', [use('c1', [{ id: 't3', name: 'Grep', input: { pattern: 'x' } }]), result('t3', x(100)), say('c2')]);
  const old = put('-w-beta/old.jsonl', [use('d1', [{ id: 't4', name: 'Grep', input: { pattern: 'x' } }]), result('t4', x(50))]);
  const past = new Date(Date.now() - 40 * 86_400_000);
  fs.utimesSync(old, past, past);
  fs.truncateSync(put('-w-beta/big.jsonl', []), 4 * 1024 * 1024);
  const replay = (...args: string[]): string => {
    const r = spawnSync(process.execPath,
      ['--import', 'tsx', 'scripts/tool-output-replay.ts', '--root', filled, '--max-file-mb', '3', '--thresholds', '1024,512', ...args],
      { cwd: ROOT, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout;
  };

  if (test('CLI --json: the corpus counts, the sorted byte thresholds, and what each hook would have saved, subagents apart', () => {
    const out = JSON.parse(replay('--json'));
    assert.deepStrictEqual(out.meta, { files: 3, mainFiles: 2, subFiles: 1, skipped: 1, days: 30, project: '' });
    assert.deepStrictEqual(out.thresholds, [524_288, 1_048_576]);
    assert.deepStrictEqual(out.summary.totals, { calls: 3, bytes: 3_145_828, byteTurns: 8_388_708 });
    // A denied Read costs a 200-byte message, and net of a ranged re-read of up to the threshold.
    assert.deepStrictEqual(out.summary.readGuard, [
      { threshold: 524_288, calls: 1, savedBytes: 2_096_952, savedBytesNet: 1_572_664, savedByteTurns: 4_717_992 },
      { threshold: 1_048_576, calls: 1, savedBytes: 2_096_952, savedBytesNet: 1_048_376, savedByteTurns: 3_145_128 }
    ]);
    // The Bash result is exactly the larger threshold, so only the smaller one trims it.
    const trim = [
      { threshold: 524_288, calls: 1, savedBytes: 1_044_320, savedByteTurns: 2_088_640 },
      { threshold: 1_048_576, calls: 0, savedBytes: 0, savedByteTurns: 0 }
    ];
    assert.deepStrictEqual(out.summary.bashTrim, trim);
    assert.deepStrictEqual(out.subagentOnly.totals, { calls: 1, bytes: 1_048_576, byteTurns: 2_097_152 });
    assert.deepStrictEqual(out.subagentOnly.readGuard.map((g: { calls: number }) => g.calls), [0, 0]);
    assert.deepStrictEqual(out.subagentOnly.bashTrim, trim);
  })) p++; else f++;

  if (test('CLI --project keeps the matching project directories only', () => {
    const out = JSON.parse(replay('--json', '--project', 'alpha'));
    assert.deepStrictEqual(out.meta, { files: 2, mainFiles: 1, subFiles: 1, skipped: 0, days: 30, project: 'alpha' });
    assert.deepStrictEqual(out.summary.totals, { calls: 2, bytes: 3_145_728, byteTurns: 8_388_608 });
  })) p++; else f++;

  if (test('CLI --days 60 reaches a transcript last written 40 days ago', () => {
    const out = JSON.parse(replay('--json', '--days', '60'));
    assert.deepStrictEqual(out.meta, { files: 4, mainFiles: 3, subFiles: 1, skipped: 1, days: 60, project: '' });
    assert.strictEqual(out.summary.totals.calls, 4);
    assert.strictEqual(out.summary.totals.bytes, 3_145_878);
  })) p++; else f++;

  if (test('CLI markdown: the corpus line and a row of each table, figures in their own columns', () => {
    const lines = replay().split('\n');
    for (const want of [
      'Corpus: 3 transcripts (2 main, 1 subagent) modified in the last 30 days; 1 skipped as too large.',
      '| Tool | Calls | MB | Replay Mtok | Share | > 512 KB | > 1024 KB |',
      '| Read | 1 | 2.0 | 1.6 | 75.0 % | 1 (2.0 MB) | 1 (2.0 MB) |',
      '| Bash | 1 | 1.0 | 0.5 | 25.0 % | 1 (1.0 MB) | 0 (0.0 MB) |',
      '| 512 KB | 1 | 2.0 | 1.5 | 1.2 | 56.2 % |',
      '| 512 KB | 1 | 1.0 | 0.5 | 24.9 % |',
      '| read: cat | 1 | 1.0 | 100.0 % | 100.0 % | 0.0 % |'
    ]) assert.ok(lines.includes(want), `no line "${want}" in:\n${lines.join('\n')}`);
  })) p++; else f++;
  fs.rmSync(filled, { recursive: true, force: true });

  console.log('\nPassed: ' + p + '  Failed: ' + f + '\n');
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
