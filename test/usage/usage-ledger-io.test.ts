import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resetSettings, setSettings } from '../../server/lib/settings.js';
import {
  LEDGER_FILE,
  LEDGER_UNROTATED_MAX_BYTES,
  MAX_LEDGER_BYTES,
  NEW_FILE_READ_CAP,
  PENDING_HORIZON_MS,
  ledgerCursorOffsets,
  ledgerPendingCount,
  ledgerReadStats,
  ledgerStartMs,
  readLedgerSince,
  recordLedgerTick,
  resetLedgerRecorder,
  rotateLedgerIfNeeded
} from '../../server/lib/usage-ledger.js';
import { overrideAtomicRename } from '../../server/lib/atomic-write.js';
import { resetListingCache, sharedListing } from '../../server/lib/transcript-listing.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Run `fn` with `DASHBOARD_STATE_DIR` set to `value` (deleted when undefined), restoring the caller's value after (#407). */
function withStateDir(value: string | undefined, fn: () => void): void {
  const prev = process.env.DASHBOARD_STATE_DIR;
  try {
    if (value === undefined) delete process.env.DASHBOARD_STATE_DIR;
    else process.env.DASHBOARD_STATE_DIR = value;
    fn();
  } finally {
    if (prev === undefined) delete process.env.DASHBOARD_STATE_DIR;
    else process.env.DASHBOARD_STATE_DIR = prev;
  }
}

const T0 = 1_700_000_000_000;
const MIN = 60_000;

/** One assistant transcript record, as Claude Code writes them. */
function assistantLine(
  tsMs: number, model: string, id: string,
  u: { in: number; out: number; cc: number; cr: number },
  extra: Record<string, unknown> = {}
): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: new Date(tsMs).toISOString(),
    ...extra,
    message: {
      role: 'assistant',
      id,
      model,
      usage: {
        input_tokens: u.in,
        output_tokens: u.out,
        cache_creation_input_tokens: u.cc,
        cache_read_input_tokens: u.cr
      }
    }
  });
}

interface Fixture {
  /** Throwaway dir: the ledger's home, the fake `$HOME/.claude/projects`, and cwd. */
  dir: string;
  root: string;
  transcript: string;
  ledgerPath: string;
  ledgerLines(): string[];
  cleanup(): void;
}

function fixture(recording = true): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-io-'));
  const root = path.join(dir, 'projects');
  const projectDir = path.join(root, '-Users-x-proj');
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = path.join(projectDir, 'sess-1.jsonl');
  fs.writeFileSync(transcript, '', 'utf8');

  const prevCwd = process.cwd();
  const prevStateDir = process.env.DASHBOARD_STATE_DIR;
  process.chdir(dir);          // settings.ts resolves its file from the state dir, set next
  process.env.DASHBOARD_STATE_DIR = dir;
  resetSettings();
  setSettings({ recordUsageHistory: recording });
  resetLedgerRecorder();

  const ledgerPath = path.join(dir, LEDGER_FILE);
  return {
    dir, root, transcript, ledgerPath,
    ledgerLines: () => {
      if (!fs.existsSync(ledgerPath)) return [];
      return fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(l => l.trim() !== '');
    },
    cleanup: () => {
      process.chdir(prevCwd);
      if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir;
      resetSettings();
      resetLedgerRecorder();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function withFixture(fn: (f: Fixture) => void, recording = true): void {
  const f = fixture(recording);
  try { fn(f); } finally { f.cleanup(); }
}

export function run(): number {
  console.log('\n=== usage-ledger.ts (recorder I/O) ===\n');
  let p = 0, f = 0;

  if (test('first tick after start only seeds offsets — no line written', () => {
    withFixture(fx => {
      fs.appendFileSync(fx.transcript, assistantLine(T0 - 30_000, 'opus-5', 'm1', { in: 1, out: 1, cc: 1, cr: 1 }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      assert.deepStrictEqual(fx.ledgerLines(), [], 'the seeding tick must write nothing');
    });
  })) p++; else f++;

  if (test('the seeding tick stats transcripts but reads none — only bytes appended after it are read', () => {
    withFixture(fx => {
      // Stamped inside the first real window, so only "never read" keeps it out of the line.
      const history = assistantLine(T0 + 10_000, 'opus-5', 'm0', { in: 900, out: 0, cc: 0, cr: 0 }) + '\n';
      fs.appendFileSync(fx.transcript, history.repeat(50));
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      assert.strictEqual(ledgerReadStats().bytes, 0, 'a restart must not re-read every transcript (a 2.7 GB block on 2026-10-15)');

      const fresh = assistantLine(T0 + 20_000, 'opus-5', 'm1', { in: 4, out: 0, cc: 0, cr: 0 }) + '\n';
      fs.appendFileSync(fx.transcript, fresh);
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      assert.strictEqual(ledgerReadStats().bytes, Buffer.byteLength(fresh));
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[0]).tok, { 'opus-5': { in: 4, out: 0, cc: 0, cr: 0 } });
    });
  })) p++; else f++;

  if (test('every tick stats each transcript once — the listing\'s stat, not a second one', () => {
    withFixture(fx => {
      const realStat = fs.statSync;
      let stats = 0;
      (fs as any).statSync = (...args: Parameters<typeof fs.statSync>) => {
        if (args[0] === fx.transcript) stats++;
        return (realStat as any)(...args);
      };
      try {
        recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
        assert.strictEqual(stats, 1, 'seeding tick');
        stats = 0;
        fs.appendFileSync(fx.transcript, assistantLine(T0 + 20_000, 'opus-5', 'm1', { in: 4, out: 0, cc: 0, cr: 0 }) + '\n');
        recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
        assert.strictEqual(stats, 1, 'reading tick');
      } finally {
        (fs as any).statSync = realStat;
      }
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[0]).tok, { 'opus-5': { in: 4, out: 0, cc: 0, cr: 0 } });
    });
  })) p++; else f++;

  if (test('a transcript caught mid-line at seeding drops only that fragment', () => {
    withFixture(fx => {
      const partial = assistantLine(T0 - 5_000, 'opus-5', 'm0', { in: 900, out: 0, cc: 0, cr: 0 });
      const cut = Math.floor(partial.length / 2);
      fs.appendFileSync(fx.transcript, partial.slice(0, cut));
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });

      fs.appendFileSync(fx.transcript, partial.slice(cut) + '\n' +
        assistantLine(T0 + 20_000, 'opus-5', 'm1', { in: 4, out: 0, cc: 0, cr: 0 }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[0]).tok, { 'opus-5': { in: 4, out: 0, cc: 0, cr: 0 } },
        'the tail of the cut line is junk and skipped; the next whole line still counts');
    });
  })) p++; else f++;

  if (test('one line per tick, summed per model per type, stamped prevT→t', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript,
        assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 10, out: 20, cc: 30, cr: 40 }) + '\n' +
        assistantLine(T0 + 20_000, 'opus-5', 'm2', { in: 1, out: 2, cc: 3, cr: 4 }) + '\n' +
        assistantLine(T0 + 30_000, 'fable-5', 'm3', { in: 5, out: 6, cc: 7, cr: 8 }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });

      const lines = fx.ledgerLines();
      assert.strictEqual(lines.length, 1);
      assert.deepStrictEqual(JSON.parse(lines[0]), {
        t: T0 + MIN,
        prevT: T0,
        tok: {
          'opus-5': { in: 11, out: 22, cc: 33, cr: 44 },
          'fable-5': { in: 5, out: 6, cc: 7, cr: 8 }
        },
        req: { 'opus-5': 2, 'fable-5': 1 },
        sur: {}
      });
    });
  })) p++; else f++;

  if (test('each record\'s entrypoint splits its model\'s counts; a record with none is in tok only', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript,
        assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 10, out: 20, cc: 30, cr: 40 }, { entrypoint: 'sdk-cli' }) + '\n' +
        assistantLine(T0 + 20_000, 'opus-5', 'm2', { in: 1, out: 2, cc: 3, cr: 4 }, { entrypoint: 'claude-desktop' }) + '\n' +
        assistantLine(T0 + 25_000, 'opus-5', 'm3', { in: 2, out: 0, cc: 0, cr: 0 }, { entrypoint: 'sdk-cli' }) + '\n' +
        assistantLine(T0 + 30_000, 'fable-5', 'm4', { in: 5, out: 6, cc: 7, cr: 8 }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });

      const line = JSON.parse(fx.ledgerLines()[0]);
      assert.deepStrictEqual(line.tok['opus-5'], { in: 13, out: 22, cc: 33, cr: 44 }, 'tok stays the whole total');
      assert.deepStrictEqual(line.sur, {
        'opus-5': {
          'sdk-cli': { in: 12, out: 20, cc: 30, cr: 40 },
          'claude-desktop': { in: 1, out: 2, cc: 3, cr: 4 }
        }
      }, 'raw entrypoints kept; fable-5 had none, so it has no surface entry at all');
    });
  })) p++; else f++;

  if (test('a quiet minute writes an empty line — a measured zero is data', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      const lines = fx.ledgerLines();
      assert.strictEqual(lines.length, 1);
      assert.deepStrictEqual(JSON.parse(lines[0]), { t: T0 + MIN, prevT: T0, tok: {}, req: {}, sur: {} },
        'an empty `req` is the tell that counts were recorded and nothing was spent');
    });
  })) p++; else f++;

  if (test('a truncated transcript is re-read from 0, and its line counted once', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 100, out: 0, cc: 0, cr: 0 }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });

      // Rotated away under us: the file is now shorter than the stored offset.
      fs.writeFileSync(fx.transcript, assistantLine(T0 + MIN + 10_000, 'opus-5', 'm2', { in: 7, out: 0, cc: 0, cr: 0 }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 2 * MIN });

      const lines = fx.ledgerLines().map(l => JSON.parse(l));
      assert.strictEqual(lines.length, 2);
      assert.deepStrictEqual(lines[1].tok, { 'opus-5': { in: 7, out: 0, cc: 0, cr: 0 } });
    });
  })) p++; else f++;

  if (test('junk, user turns and usage-less records are skipped; a repeated message id counts once', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      const dup = assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 10, out: 5, cc: 0, cr: 0 });
      fs.appendFileSync(fx.transcript,
        'not json at all\n' +
        JSON.stringify({ type: 'user', timestamp: new Date(T0 + 5_000).toISOString(), message: { role: 'user', content: 'hi' } }) + '\n' +
        JSON.stringify({ type: 'assistant', timestamp: new Date(T0 + 6_000).toISOString(), message: { role: 'assistant', model: 'opus-5' } }) + '\n' +
        dup + '\n' + dup + '\n' +
        assistantLine(T0 + 20_000, 'opus-5', 'm2', { in: 1, out: 1, cc: 0, cr: 0 }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });

      const line = JSON.parse(fx.ledgerLines()[0]);
      assert.deepStrictEqual(line.tok, { 'opus-5': { in: 11, out: 6, cc: 0, cr: 0 } });
      assert.deepStrictEqual(line.req, { 'opus-5': 2 },
        'the duplicated message id is one request, not two');
    });
  })) p++; else f++;

  if (test('subagent (sidechain) turns are counted — they spend real tokens', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript,
        assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 3, out: 0, cc: 0, cr: 0 }, { isSidechain: true }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[0]).tok, {
        'opus-5': { in: 3, out: 0, cc: 0, cr: 0 }
      });
    });
  })) p++; else f++;

  if (test('a record written after the held listing was walked, before the tick, is counted in that tick — the ledger walks for itself (#662)', () => {
    withFixture(fx => {
      resetListingCache();
      try {
        // A real-clock base, not T0: a ledger that read the held listing with either clock — the tick's nowMs or its own Date.now() — would find
        // that listing under a second old and reuse it.
        const t = Date.now();
        recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: t - MIN });
        // The sessions poll walks and holds the listing a second before the tick; the record lands in between.
        sharedListing(fx.root, t - 1_000);
        fs.appendFileSync(fx.transcript, assistantLine(t - 500, 'opus-5', 'gap', { in: 4, out: 2, cc: 0, cr: 0 }) + '\n');
        recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: t });
        recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: t + MIN });
        const lines = fx.ledgerLines().map(l => JSON.parse(l));
        assert.deepStrictEqual(lines[0].tok, { 'opus-5': { in: 4, out: 2, cc: 0, cr: 0 } },
          'read through the held listing, the record would wait a tick and then fall before prevT — dropped, not late');
        assert.deepStrictEqual(lines[1].tok, {});
      } finally { resetListingCache(); }
    });
  })) p++; else f++;

  if (test('a subagent transcript under <session>/subagents is counted in the tick', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      // The nested dir appears mid-session, after the seeding tick — which is
      // how it really shows up: the first `Task` call creates it.
      const nested = path.join(fx.root, '-Users-x-proj', 'sess-1', 'subagents');
      fs.mkdirSync(nested, { recursive: true });
      const agent = path.join(nested, 'agent-a1b2.jsonl');
      fs.writeFileSync(agent,
        assistantLine(T0 + 20_000, 'sonnet-5', 'a1', { in: 7, out: 1, cc: 0, cr: 0 }, { isSidechain: true }) + '\n', 'utf8');
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 10, out: 0, cc: 0, cr: 0 }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });

      const line = JSON.parse(fx.ledgerLines()[0]);
      assert.deepStrictEqual(line.tok, {
        'opus-5': { in: 10, out: 0, cc: 0, cr: 0 },
        'sonnet-5': { in: 7, out: 1, cc: 0, cr: 0 }
      }, 'subagent turns live only in the nested file — the parent never replays them');
      assert.deepStrictEqual(line.req, { 'opus-5': 1, 'sonnet-5': 1 });
    });
  })) p++; else f++;

  if (test('recording off → nothing is written at all', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 9, out: 9, cc: 9, cr: 9 }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      assert.deepStrictEqual(fx.ledgerLines(), []);
      assert.strictEqual(fs.existsSync(fx.ledgerPath), false);
    }, false);
  })) p++; else f++;

  if (test('switching recording back on reseeds rather than dumping the backlog', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      setSettings({ recordUsageHistory: false });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 70_000, 'opus-5', 'm1', { in: 500, out: 0, cc: 0, cr: 0 }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 2 * MIN });

      setSettings({ recordUsageHistory: true });
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 3 * MIN });   // reseeding tick
      assert.deepStrictEqual(fx.ledgerLines(), [], 'the first tick back on must reseed, not backfill');

      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 4 * MIN });
      const lines = fx.ledgerLines().map(l => JSON.parse(l));
      assert.strictEqual(lines.length, 1);
      assert.deepStrictEqual(lines[0], { t: T0 + 4 * MIN, prevT: T0 + 3 * MIN, tok: {}, req: {}, sur: {} });
    });
  })) p++; else f++;

  if (test('readLedgerSince: from the cutoff, oldest first, junk skipped', () => {
    withFixture(fx => {
      fs.writeFileSync(fx.ledgerPath,
        JSON.stringify({ t: T0, prevT: T0 - MIN, tok: {} }) + '\n' +
        'garbage\n' +
        JSON.stringify({ t: T0 + MIN, prevT: T0, tok: { A: { in: 1, out: 2, cc: 3, cr: 4 } } }) + '\n' +
        JSON.stringify({ prevT: T0 + MIN, tok: {} }) + '\n' +
        JSON.stringify({ t: T0 + 2 * MIN, prevT: T0 + MIN, tok: {} }) + '\n', 'utf8');

      const out = readLedgerSince(T0 + MIN, fx.dir);
      assert.deepStrictEqual(out, [
        { t: T0 + MIN, prevT: T0, tok: { A: { in: 1, out: 2, cc: 3, cr: 4 } } },
        { t: T0 + 2 * MIN, prevT: T0 + MIN, tok: {} }
      ]);
    });
  })) p++; else f++;

  if (test('readLedgerSince: a missing file reads as no data, not a throw', () => {
    withFixture(fx => {
      assert.deepStrictEqual(readLedgerSince(0, path.join(fx.dir, 'nope')), []);
    });
  })) p++; else f++;

  // ── ledgerStartMs: when recording provably began ──

  if (test('the never-rotated ceiling is exactly half the maximum', () => {
    // Tied to the constant rather than to a literal: `rotateLedgerIfNeeded`
    // trims to `floor(MAX_LEDGER_BYTES / 2)`, so moving either alone would
    // silently make the guard wrong.
    assert.strictEqual(LEDGER_UNROTATED_MAX_BYTES, MAX_LEDGER_BYTES / 2);
  })) p++; else f++;

  if (test('ledgerStartMs is the first line\'s prevT, not its t', () => {
    withFixture(fx => {
      fs.writeFileSync(fx.ledgerPath,
        JSON.stringify({ t: T0, prevT: T0 - MIN, tok: {} }) + '\n' +
        JSON.stringify({ t: T0 + MIN, prevT: T0, tok: {} }) + '\n' +
        JSON.stringify({ t: T0 + 2 * MIN, prevT: T0 + MIN, tok: {} }) + '\n', 'utf8');
      assert.strictEqual(ledgerStartMs(fx.dir), T0 - MIN,
        'the first line covers (prevT, t], so prevT is the instant before recording');
    });
  })) p++; else f++;

  if (test('ledgerStartMs: absent, empty and junk-headed files', () => {
    withFixture(fx => {
      assert.strictEqual(ledgerStartMs(path.join(fx.dir, 'nope')), null, 'absent');
      fs.writeFileSync(fx.ledgerPath, '', 'utf8');
      assert.strictEqual(ledgerStartMs(fx.dir), null, 'empty');
      fs.writeFileSync(fx.ledgerPath, 'garbage\n{"t":1}\n' +
        JSON.stringify({ t: T0 + MIN, prevT: T0, tok: {} }) + '\n', 'utf8');
      assert.strictEqual(ledgerStartMs(fx.dir), T0, 'junk at the head is skipped, exactly as readLedgerSince skips it');
      fs.writeFileSync(fx.ledgerPath, 'garbage\nmore garbage\n', 'utf8');
      assert.strictEqual(ledgerStartMs(fx.dir), null, 'nothing parseable at all');
    });
  })) p++; else f++;

  if (test('a file big enough to have rotated proves nothing, however good its first line', () => {
    withFixture(fx => {
      const first = JSON.stringify({ t: T0, prevT: T0 - MIN, tok: {} }) + '\n';
      const filler = JSON.stringify({ t: T0 + MIN, prevT: T0, tok: {} }) + '\n';
      const repeats = Math.ceil(LEDGER_UNROTATED_MAX_BYTES / filler.length);
      fs.writeFileSync(fx.ledgerPath, first + filler.repeat(repeats), 'utf8');
      assert.ok(fs.statSync(fx.ledgerPath).size >= LEDGER_UNROTATED_MAX_BYTES);
      assert.strictEqual(ledgerStartMs(fx.dir), null,
        'past half the maximum the first surviving line is a floor, not a start');
    });
  })) p++; else f++;

  if (test('DASHBOARD_STATE_DIR set: the ledger goes there when no dir is passed (#407)', () => {
    withFixture(fx => {
      const stateA = fs.mkdtempSync(path.join(fx.dir, 'state-a-'));
      withStateDir(stateA, () => {
        recordLedgerTick({ root: fx.root, nowMs: T0 });
        fs.appendFileSync(fx.transcript, assistantLine(T0 + 20_000, 'opus-5', 'm1', { in: 4, out: 0, cc: 0, cr: 0 }) + '\n');
        recordLedgerTick({ root: fx.root, nowMs: T0 + MIN });
        assert.ok(fs.existsSync(path.join(stateA, LEDGER_FILE)), 'the ledger must land in DASHBOARD_STATE_DIR');
        assert.deepStrictEqual(fx.ledgerLines(), [], 'nothing may appear in the cwd');
        assert.strictEqual(readLedgerSince(0).length, 1, 'and the default read finds it there');
      });
    });
  })) p++; else f++;

  if (test('DASHBOARD_STATE_DIR set: an explicit dir argument still wins', () => {
    withFixture(fx => {
      const stateA = fs.mkdtempSync(path.join(fx.dir, 'state-a-'));
      withStateDir(stateA, () => {
        recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
        fs.appendFileSync(fx.transcript, assistantLine(T0 + 20_000, 'opus-5', 'm1', { in: 4, out: 0, cc: 0, cr: 0 }) + '\n');
        recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
        assert.strictEqual(fx.ledgerLines().length, 1);
        assert.deepStrictEqual(fs.readdirSync(stateA), [], 'the env var must not pull a seam write away from dir');
      });
    });
  })) p++; else f++;

  if (test('rotation keeps the newest half from a whole line; a rotation whose swap fails leaves the ledger unchanged byte for byte', () => {
    withFixture(fx => {
      const lines = Array.from({ length: 40 }, (_, i) => JSON.stringify({ t: T0 + i * MIN, prevT: T0 + (i - 1) * MIN, tok: {} }) + '\n');
      fs.writeFileSync(fx.ledgerPath, lines.join(''), 'utf8');
      const cap = Math.floor(fs.statSync(fx.ledgerPath).size / 2);
      const before = fs.readFileSync(fx.ledgerPath);

      overrideAtomicRename(() => { throw new Error('ENOSPC'); });
      try {
        rotateLedgerIfNeeded(fx.dir, cap);
      } finally {
        overrideAtomicRename(null);
      }
      assert.ok(fs.readFileSync(fx.ledgerPath).equals(before), 'the ledger changed');
      assert.deepStrictEqual(fs.readdirSync(fx.dir).filter(n => n.endsWith('.tmp')), []);

      rotateLedgerIfNeeded(fx.dir, cap);
      const kept = fs.readFileSync(fx.ledgerPath, 'utf8');
      assert.ok(kept.length > 0 && kept.length <= Math.floor(cap / 2), 'not trimmed to the newest half');
      assert.ok(lines.join('').endsWith(kept), 'not the newest lines');
      assert.ok(lines.includes(kept.split('\n')[0] + '\n'), 'does not start on a whole line');
    });
  })) p++; else f++;

  // ── cursor prune and the first-read cap (#472) ──

  if (test('a transcript deleted from disk loses its cursor on the next tick', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      const a = path.join(path.dirname(fx.transcript), 'a.jsonl');
      fs.writeFileSync(a, assistantLine(T0 + 10_000, 'opus-5', 'a1', { in: 1, out: 0, cc: 0, cr: 0 }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      assert.ok(ledgerCursorOffsets().has(a), 'the new file got a cursor');
      fs.rmSync(a);
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 2 * MIN });
      assert.strictEqual(ledgerCursorOffsets().has(a), false);
    });
  })) p++; else f++;

  if (test('a transcript still on disk keeps its cursor and offset across the prune', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      const line = assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 1, out: 0, cc: 0, cr: 0 }) + '\n';
      fs.appendFileSync(fx.transcript, line);
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 2 * MIN });
      assert.strictEqual(ledgerCursorOffsets().get(fx.transcript), Buffer.byteLength(line));
    });
  })) p++; else f++;

  if (test('a big transcript first seen after the seed is read from its last NEW_FILE_READ_CAP bytes only', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      const before = ledgerReadStats().bytes;
      const big = path.join(path.dirname(fx.transcript), 'fork.jsonl');
      const pad = JSON.stringify({ type: 'user', pad: 'x'.repeat(1000) }) + '\n';
      const padLines = Math.ceil((NEW_FILE_READ_CAP + 3 * 1024 * 1024) / pad.length);
      const fd = fs.openSync(big, 'w');
      try {
        for (let i = 0; i < padLines; i++) fs.writeSync(fd, pad);
        fs.writeSync(fd, assistantLine(T0 + 10_000, 'opus-5', 'tail', { in: 7, out: 0, cc: 0, cr: 0 }) + '\n');
      } finally { fs.closeSync(fd); }
      assert.ok(fs.statSync(big).size > NEW_FILE_READ_CAP + 3 * 1024 * 1024 - pad.length);
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      const read = ledgerReadStats().bytes - before;
      assert.ok(read > 0 && read <= NEW_FILE_READ_CAP, `read ${read} bytes, cap ${NEW_FILE_READ_CAP}`);
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[0]).tok, { 'opus-5': { in: 7, out: 0, cc: 0, cr: 0 } },
        'a record in the tail is still counted');
    });
  })) p++; else f++;

  if (test('a small transcript first seen after the seed is read from offset 0', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      const before = ledgerReadStats().bytes;
      const small = path.join(path.dirname(fx.transcript), 'new.jsonl');
      const text = assistantLine(T0 + 10_000, 'opus-5', 'first', { in: 3, out: 0, cc: 0, cr: 0 }) + '\n';
      fs.writeFileSync(small, text);
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      assert.strictEqual(ledgerReadStats().bytes - before, Buffer.byteLength(text));
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[0]).tok, { 'opus-5': { in: 3, out: 0, cc: 0, cr: 0 } });
    });
  })) p++; else f++;

  if (test('a record stamped past its tick (written during the walk) is carried to the next tick, not dropped', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 5_000, 'opus-5', 'late', { in: 9, out: 1, cc: 0, cr: 0 }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 3_000 });
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 6_000 });
      const lines = fx.ledgerLines().map(l => JSON.parse(l));
      assert.deepStrictEqual(lines[0].tok, {}, 'not yet due at the tick that read it');
      assert.deepStrictEqual(lines[1].tok, { 'opus-5': { in: 9, out: 1, cc: 0, cr: 0 } }, 'counted by the tick whose window holds it');
    });
  })) p++; else f++;

  if (test('a backwards-clock tick keeps its reads for the next forward tick', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 5_000, 'opus-5', 'late', { in: 9, out: 1, cc: 0, cr: 0 }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 3_000 });
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 1_000 });   // clock went backwards
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 6_000 });
      const lines = fx.ledgerLines().map(l => JSON.parse(l));
      assert.strictEqual(lines.length, 2, 'the backwards tick writes no line');
      assert.deepStrictEqual(lines[1].tok, { 'opus-5': { in: 9, out: 1, cc: 0, cr: 0 } }, 'counted once, at the forward tick');
    });
  })) p++; else f++;

  if (test('a backwards-clock tick does not throw away a record it read inside the next window', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + MIN + 10_000, 'opus-5', 'm1', { in: 4, out: 0, cc: 0, cr: 0 }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });            // clock went backwards
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 2 * MIN });
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[0]).tok, { 'opus-5': { in: 4, out: 0, cc: 0, cr: 0 } });
    });
  })) p++; else f++;

  if (test(`a record stamped beyond PENDING_HORIZON_MS is never counted and is not carried`, () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + MIN + PENDING_HORIZON_MS + 60 * MIN, 'opus-5', 'skew', { in: 50, out: 0, cc: 0, cr: 0 }) + '\n');
      for (let i = 1; i <= 3; i++) {
        recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + i * MIN });
        assert.strictEqual(ledgerPendingCount(), 0, `tick ${i} carried a far-future record`);
      }
      // Advance the clock past the record's stamp: a carried record would be counted here.
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN + PENDING_HORIZON_MS + 61 * MIN });
      for (const l of fx.ledgerLines()) assert.deepStrictEqual(JSON.parse(l).tok, {});
    });
  })) p++; else f++;

  if (test('resetLedgerRecorder drops carried records — a reseed does not count them', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 5_000, 'opus-5', 'late', { in: 9, out: 1, cc: 0, cr: 0 }) + '\n');
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 3_000 });
      assert.strictEqual(ledgerPendingCount(), 1);
      resetLedgerRecorder();
      assert.strictEqual(ledgerPendingCount(), 0);
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 4_000 });   // reseed
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 6_000 });
      const lines = fx.ledgerLines().map(l => JSON.parse(l));
      assert.deepStrictEqual(lines[lines.length - 1].tok, {}, 'the pre-reset read is gone with the offsets it came from');
    });
  })) p++; else f++;

  if (test('records written ahead of their ticks are each counted exactly once across three ticks', () => {
    withFixture(fx => {
      recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      const rows: Array<[number, number]> = [[T0 + 10_000, 1], [T0 + MIN + 5_000, 2], [T0 + 2 * MIN + 30_000, 4], [T0 + 3 * MIN - 1, 8]];
      fs.appendFileSync(fx.transcript, rows.map(([ts, n], i) => assistantLine(ts, 'opus-5', 'r' + i, { in: n, out: 0, cc: 0, cr: 0 }) + '\n').join(''));
      for (let i = 1; i <= 3; i++) recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + i * MIN });
      const total = fx.ledgerLines().reduce((sum, l) => sum + (JSON.parse(l).tok['opus-5']?.in ?? 0), 0);
      assert.strictEqual(total, 15);
      assert.strictEqual(ledgerPendingCount(), 0);
    });
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
