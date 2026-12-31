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
import { setWarmSliceMs } from '../../server/lib/transcript.js';
import { resetRecorder, startUsageRecording, stopUsageRecording } from '../../server/lib/usage-history.js';
import { resetPaceStore, setActiveTimeSource, setForecastProfile } from '../../server/lib/usage-pace.js';

async function test(name: string, fn: () => void | Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Run `fn` with `DASHBOARD_STATE_DIR` set to `value` (deleted when undefined), restoring the caller's value after (#407). */
async function withStateDir(value: string | undefined, fn: () => void | Promise<void>): Promise<void> {
  const prev = process.env.DASHBOARD_STATE_DIR;
  try {
    if (value === undefined) delete process.env.DASHBOARD_STATE_DIR;
    else process.env.DASHBOARD_STATE_DIR = value;
    await fn();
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

async function withFixture(fn: (f: Fixture) => void | Promise<void>, recording = true): Promise<void> {
  const f = fixture(recording);
  try { await fn(f); } finally { f.cleanup(); }
}

export async function run(): Promise<number> {
  console.log('\n=== usage-ledger.ts (recorder I/O) ===\n');
  let p = 0, f = 0;

  if (await test('first tick after start only seeds offsets — no line written', async () => {
    await withFixture(async fx => {
      fs.appendFileSync(fx.transcript, assistantLine(T0 - 30_000, 'opus-5', 'm1', { in: 1, out: 1, cc: 1, cr: 1 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      assert.deepStrictEqual(fx.ledgerLines(), [], 'the seeding tick must write nothing');
    });
  })) p++; else f++;

  if (await test('the seeding tick stats transcripts but reads none — only bytes appended after it are read', async () => {
    await withFixture(async fx => {
      // Stamped inside the first real window, so only "never read" keeps it out of the line.
      const history = assistantLine(T0 + 10_000, 'opus-5', 'm0', { in: 900, out: 0, cc: 0, cr: 0 }) + '\n';
      fs.appendFileSync(fx.transcript, history.repeat(50));
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      assert.strictEqual(ledgerReadStats().bytes, 0, 'a restart must not re-read every transcript (a 2.7 GB block on 2026-10-15)');

      const fresh = assistantLine(T0 + 20_000, 'opus-5', 'm1', { in: 4, out: 0, cc: 0, cr: 0 }) + '\n';
      fs.appendFileSync(fx.transcript, fresh);
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      assert.strictEqual(ledgerReadStats().bytes, Buffer.byteLength(fresh));
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[0]).tok, { 'opus-5': { in: 4, out: 0, cc: 0, cr: 0 } });
    });
  })) p++; else f++;

  if (await test('a turn carried over to the next tick is not counted again from a copy of its transcript', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      const turn = assistantLine(T0 + MIN + 5_000, 'opus-5', 'm1', { in: 4, out: 0, cc: 0, cr: 0 }) + '\n';
      fs.appendFileSync(fx.transcript, turn);
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      fs.writeFileSync(path.join(path.dirname(fx.transcript), 'copy.jsonl'), turn);
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 2 * MIN });
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[1]).tok, { 'opus-5': { in: 4, out: 0, cc: 0, cr: 0 } });
    });
  })) p++; else f++;

  if (await test('every tick stats each transcript once — the listing\'s stat, not a second one', async () => {
    await withFixture(async fx => {
      const realStat = fs.statSync;
      let stats = 0;
      (fs as any).statSync = (...args: Parameters<typeof fs.statSync>) => {
        if (args[0] === fx.transcript) stats++;
        return (realStat as any)(...args);
      };
      try {
        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
        assert.strictEqual(stats, 1, 'seeding tick');
        stats = 0;
        fs.appendFileSync(fx.transcript, assistantLine(T0 + 20_000, 'opus-5', 'm1', { in: 4, out: 0, cc: 0, cr: 0 }) + '\n');
        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
        assert.strictEqual(stats, 1, 'reading tick');
      } finally {
        (fs as any).statSync = realStat;
      }
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[0]).tok, { 'opus-5': { in: 4, out: 0, cc: 0, cr: 0 } });
    });
  })) p++; else f++;

  if (await test('a transcript caught mid-line at seeding drops only that fragment', async () => {
    await withFixture(async fx => {
      const partial = assistantLine(T0 - 5_000, 'opus-5', 'm0', { in: 900, out: 0, cc: 0, cr: 0 });
      const cut = Math.floor(partial.length / 2);
      fs.appendFileSync(fx.transcript, partial.slice(0, cut));
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });

      fs.appendFileSync(fx.transcript, partial.slice(cut) + '\n' +
        assistantLine(T0 + 20_000, 'opus-5', 'm1', { in: 4, out: 0, cc: 0, cr: 0 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[0]).tok, { 'opus-5': { in: 4, out: 0, cc: 0, cr: 0 } },
        'the tail of the cut line is junk and skipped; the next whole line still counts');
    });
  })) p++; else f++;

  if (await test('one line per tick, summed per model per type, stamped prevT→t', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript,
        assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 10, out: 20, cc: 30, cr: 40 }) + '\n' +
        assistantLine(T0 + 20_000, 'opus-5', 'm2', { in: 1, out: 2, cc: 3, cr: 4 }) + '\n' +
        assistantLine(T0 + 30_000, 'fable-5', 'm3', { in: 5, out: 6, cc: 7, cr: 8 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });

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

  if (await test('each record\'s entrypoint splits its model\'s counts; a record with none is in tok only', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript,
        assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 10, out: 20, cc: 30, cr: 40 }, { entrypoint: 'sdk-cli' }) + '\n' +
        assistantLine(T0 + 20_000, 'opus-5', 'm2', { in: 1, out: 2, cc: 3, cr: 4 }, { entrypoint: 'claude-desktop' }) + '\n' +
        assistantLine(T0 + 25_000, 'opus-5', 'm3', { in: 2, out: 0, cc: 0, cr: 0 }, { entrypoint: 'sdk-cli' }) + '\n' +
        assistantLine(T0 + 30_000, 'fable-5', 'm4', { in: 5, out: 6, cc: 7, cr: 8 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });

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

  if (await test('a quiet minute writes an empty line — a measured zero is data', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      const lines = fx.ledgerLines();
      assert.strictEqual(lines.length, 1);
      assert.deepStrictEqual(JSON.parse(lines[0]), { t: T0 + MIN, prevT: T0, tok: {}, req: {}, sur: {} },
        'an empty `req` is the tell that counts were recorded and nothing was spent');
    });
  })) p++; else f++;

  if (await test('a truncated transcript is re-read from 0, and its line counted once', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 100, out: 0, cc: 0, cr: 0 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });

      // Rotated away under us: the file is now shorter than the stored offset.
      fs.writeFileSync(fx.transcript, assistantLine(T0 + MIN + 10_000, 'opus-5', 'm2', { in: 7, out: 0, cc: 0, cr: 0 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 2 * MIN });

      const lines = fx.ledgerLines().map(l => JSON.parse(l));
      assert.strictEqual(lines.length, 2);
      assert.deepStrictEqual(lines[1].tok, { 'opus-5': { in: 7, out: 0, cc: 0, cr: 0 } });
    });
  })) p++; else f++;

  if (await test('junk, user turns and usage-less records are skipped; a repeated message id counts once', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      const dup = assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 10, out: 5, cc: 0, cr: 0 });
      fs.appendFileSync(fx.transcript,
        'not json at all\n' +
        JSON.stringify({ type: 'user', timestamp: new Date(T0 + 5_000).toISOString(), message: { role: 'user', content: 'hi' } }) + '\n' +
        JSON.stringify({ type: 'assistant', timestamp: new Date(T0 + 6_000).toISOString(), message: { role: 'assistant', model: 'opus-5' } }) + '\n' +
        dup + '\n' + dup + '\n' +
        assistantLine(T0 + 20_000, 'opus-5', 'm2', { in: 1, out: 1, cc: 0, cr: 0 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });

      const line = JSON.parse(fx.ledgerLines()[0]);
      assert.deepStrictEqual(line.tok, { 'opus-5': { in: 11, out: 6, cc: 0, cr: 0 } });
      assert.deepStrictEqual(line.req, { 'opus-5': 2 },
        'the duplicated message id is one request, not two');
    });
  })) p++; else f++;

  if (await test('a second copy of a turn that lands after its tick is not booked again', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      const m1 = (ts: number): string => assistantLine(ts, 'opus-5', 'm1', { in: 10, out: 5, cc: 0, cr: 0 }) + '\n';
      fs.appendFileSync(fx.transcript, m1(T0 + 20_000));
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      fs.appendFileSync(fx.transcript, m1(T0 + MIN + 10_000) + assistantLine(T0 + MIN + 20_000, 'opus-5', 'm2', { in: 1, out: 0, cc: 0, cr: 0 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 2 * MIN });
      assert.deepStrictEqual(fx.ledgerLines().map(l => JSON.parse(l)).map(l => [l.tok, l.req]), [
        [{ 'opus-5': { in: 10, out: 5, cc: 0, cr: 0 } }, { 'opus-5': 1 }],
        [{ 'opus-5': { in: 1, out: 0, cc: 0, cr: 0 } }, { 'opus-5': 1 }]
      ]);
    });
  })) p++; else f++;

  if (await test('256 turn ids are remembered per transcript: a copy 255 turns later is not booked, one 256 turns later is', async () => {
    for (const [others, booked] of [[255, {}], [256, { 'opus-5': 1 }]] as const) {
      await withFixture(async fx => {
        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
        const turn = (ts: number, id: string): string => assistantLine(ts, 'opus-5', id, { in: 1, out: 0, cc: 0, cr: 0 }) + '\n';
        fs.appendFileSync(fx.transcript, turn(T0 + 1000, 'm0') + Array.from({ length: others }, (_, i) => turn(T0 + 2000 + i, `other-${i}`)).join(''));
        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
        fs.appendFileSync(fx.transcript, turn(T0 + MIN + 1000, 'm0'));
        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 2 * MIN });
        assert.deepStrictEqual(fx.ledgerLines().map(l => JSON.parse(l).req), [{ 'opus-5': others + 1 }, booked], `${others} others`);
      });
    }
  })) p++; else f++;

  if (await test('subagent (sidechain) turns are counted — they spend real tokens', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript,
        assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 3, out: 0, cc: 0, cr: 0 }, { isSidechain: true }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[0]).tok, {
        'opus-5': { in: 3, out: 0, cc: 0, cr: 0 }
      });
    });
  })) p++; else f++;

  if (await test('a record written after the held listing was walked, before the tick, is counted in that tick — the ledger walks for itself (#662)', async () => {
    await withFixture(async fx => {
      resetListingCache();
      try {
        // A real-clock base, not T0: a ledger that read the held listing with either clock — the tick's nowMs or its own Date.now() — would find
        // that listing under a second old and reuse it.
        const t = Date.now();
        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: t - MIN });
        // The sessions poll walks and holds the listing a second before the tick; the record lands in between.
        sharedListing(fx.root, t - 1_000);
        fs.appendFileSync(fx.transcript, assistantLine(t - 500, 'opus-5', 'gap', { in: 4, out: 2, cc: 0, cr: 0 }) + '\n');
        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: t });
        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: t + MIN });
        const lines = fx.ledgerLines().map(l => JSON.parse(l));
        assert.deepStrictEqual(lines[0].tok, { 'opus-5': { in: 4, out: 2, cc: 0, cr: 0 } },
          'read through the held listing, the record would wait a tick and then fall before prevT — dropped, not late');
        assert.deepStrictEqual(lines[1].tok, {});
      } finally { resetListingCache(); }
    });
  })) p++; else f++;

  if (await test('a subagent transcript under <session>/subagents is counted in the tick', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      // The nested dir appears mid-session, after the seeding tick — which is
      // how it really shows up: the first `Task` call creates it.
      const nested = path.join(fx.root, '-Users-x-proj', 'sess-1', 'subagents');
      fs.mkdirSync(nested, { recursive: true });
      const agent = path.join(nested, 'agent-a1b2.jsonl');
      fs.writeFileSync(agent,
        assistantLine(T0 + 20_000, 'sonnet-5', 'a1', { in: 7, out: 1, cc: 0, cr: 0 }, { isSidechain: true }) + '\n', 'utf8');
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 10, out: 0, cc: 0, cr: 0 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });

      const line = JSON.parse(fx.ledgerLines()[0]);
      assert.deepStrictEqual(line.tok, {
        'opus-5': { in: 10, out: 0, cc: 0, cr: 0 },
        'sonnet-5': { in: 7, out: 1, cc: 0, cr: 0 }
      }, 'subagent turns live only in the nested file — the parent never replays them');
      assert.deepStrictEqual(line.req, { 'opus-5': 1, 'sonnet-5': 1 });
    });
  })) p++; else f++;

  if (await test('recording off → nothing is written at all', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 9, out: 9, cc: 9, cr: 9 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      assert.deepStrictEqual(fx.ledgerLines(), []);
      assert.strictEqual(fs.existsSync(fx.ledgerPath), false);
    }, false);
  })) p++; else f++;

  if (await test('switching recording back on reseeds rather than dumping the backlog', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      setSettings({ recordUsageHistory: false });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 70_000, 'opus-5', 'm1', { in: 500, out: 0, cc: 0, cr: 0 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 2 * MIN });

      setSettings({ recordUsageHistory: true });
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 3 * MIN });   // reseeding tick
      assert.deepStrictEqual(fx.ledgerLines(), [], 'the first tick back on must reseed, not backfill');

      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 4 * MIN });
      const lines = fx.ledgerLines().map(l => JSON.parse(l));
      assert.strictEqual(lines.length, 1);
      assert.deepStrictEqual(lines[0], { t: T0 + 4 * MIN, prevT: T0 + 3 * MIN, tok: {}, req: {}, sur: {} });
    });
  })) p++; else f++;

  if (await test('reseed after off: the recorder\'s own timer drops the offsets while recording is off, so the off period is never read or recorded (#808)', async () => {
    await withFixture(async fx => {
      const realSetInterval = globalThis.setInterval;
      const timers: (() => void)[] = [];
      globalThis.setInterval = ((cb: () => void) => { timers.push(cb); return { unref() { /* never holds the process */ } }; }) as unknown as typeof setInterval;
      try {
        // `refresh` does nothing: while recording is off the timer never calls it, and production reaches `recordLedgerTick` only through it.
        startUsageRecording(() => {}, fx.dir);
        assert.strictEqual(timers.length, 1);
        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
        timers[0]();
        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
        assert.strictEqual(fx.ledgerLines().length, 1, 'a timer tick with recording on must not reset the recorder');

        setSettings({ recordUsageHistory: false });
        timers[0]();
        fs.appendFileSync(fx.transcript, assistantLine(T0 + 2 * MIN, 'opus-5', 'm1', { in: 500, out: 0, cc: 0, cr: 0 }) + '\n');
        setSettings({ recordUsageHistory: true });

        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 100 * MIN });
        assert.strictEqual(fx.ledgerLines().length, 1, 'the first tick back on must reseed, not write a line spanning the off period');
        assert.strictEqual(ledgerReadStats().bytes, 0, 'and must not read what the off period appended');

        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 101 * MIN });
        const lines = fx.ledgerLines().map(l => JSON.parse(l));
        assert.deepStrictEqual(lines.slice(1), [{ t: T0 + 101 * MIN, prevT: T0 + 100 * MIN, tok: {}, req: {}, sur: {} }]);
      } finally {
        globalThis.setInterval = realSetInterval;
        stopUsageRecording();
        resetRecorder();
        resetPaceStore();
        setActiveTimeSource(null);
        setForecastProfile(null);
      }
    });
  })) p++; else f++;

  if (await test('owners: a record stamped after its tick reaches its account on the next one; the owner is asked for once', async () => {
    await withFixture(async fx => {
      const asked: string[] = [];
      const owners = {
        accounts: ['a', 'b'], dirOf: (u: string | null) => path.join(fx.dir, u ?? 'unknown'), copied: () => false,
        accountAt: (r: { owner: string | null }) => r.owner, ownerOf: (id: string) => { asked.push(id); return 'b'; }
      };
      const tick = (n: number): Promise<void> => recordLedgerTick({ root: fx.root, nowMs: T0 + n * MIN, owners });
      const spend = (at: number, id: string): void =>
        fs.appendFileSync(fx.transcript, assistantLine(T0 + at * MIN, 'opus-5', id, { in: 500, out: 0, cc: 0, cr: 0 }) + '\n');
      await tick(0);
      spend(1.5, 'm1');
      await tick(1);
      spend(1.7, 'm2');
      await tick(2);
      const of = (u: string): number[] => readLedgerSince(0, path.join(fx.dir, u)).map(l => l.tok['opus-5']?.in ?? 0);
      assert.deepStrictEqual([of('a'), of('b'), of('unknown')], [[0, 0], [0, 1000], []]);
      assert.deepStrictEqual(asked, ['sess-1']);
    });
  })) p++; else f++;

  if (await test('readLedgerSince: from the cutoff, oldest first, junk skipped', async () => {
    await withFixture(async fx => {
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

  if (await test('readLedgerSince: a ledger of three chunks comes back whole and in order, whatever the chunk edges cut through', async () => {
    await withFixture(fx => {
      // Multi-byte names of changing length: an edge falls at another place in a line, or in a character, each time.
      const lines = Array.from({ length: 18_000 }, (_, i) => (
        { t: T0 + (i + 1) * MIN, prevT: T0 + i * MIN, tok: { [`модель-${'字'.repeat(10 + i % 13)}`]: { in: i, out: 1, cc: 0, cr: 0 } } }
      ));
      fs.writeFileSync(fx.ledgerPath, lines.map(l => JSON.stringify(l) + '\n').join(''));
      assert.ok(fs.statSync(fx.ledgerPath).size > 2 * 1024 * 1024, 'more than two chunks of 1 MiB');
      assert.deepStrictEqual(readLedgerSince(0, fx.dir), lines);
      assert.deepStrictEqual(readLedgerSince(lines[99].t, fx.dir), lines.slice(99));
    });
  })) p++; else f++;

  if (await test('readLedgerSince: a missing file reads as no data, not a throw', async () => {
    await withFixture(async fx => {
      assert.deepStrictEqual(readLedgerSince(0, path.join(fx.dir, 'nope')), []);
    });
  })) p++; else f++;

  // ── ledgerStartMs: when recording provably began ──

  if (await test('the never-rotated ceiling is exactly half the maximum', async () => {
    // Tied to the constant rather than to a literal: `rotateLedgerIfNeeded`
    // trims to `floor(MAX_LEDGER_BYTES / 2)`, so moving either alone would
    // silently make the guard wrong.
    assert.strictEqual(LEDGER_UNROTATED_MAX_BYTES, MAX_LEDGER_BYTES / 2);
  })) p++; else f++;

  if (await test('ledgerStartMs is the first line\'s prevT, not its t', async () => {
    await withFixture(async fx => {
      fs.writeFileSync(fx.ledgerPath,
        JSON.stringify({ t: T0, prevT: T0 - MIN, tok: {} }) + '\n' +
        JSON.stringify({ t: T0 + MIN, prevT: T0, tok: {} }) + '\n' +
        JSON.stringify({ t: T0 + 2 * MIN, prevT: T0 + MIN, tok: {} }) + '\n', 'utf8');
      assert.strictEqual(ledgerStartMs(fx.dir), T0 - MIN,
        'the first line covers (prevT, t], so prevT is the instant before recording');
    });
  })) p++; else f++;

  if (await test('ledgerStartMs: absent, empty and junk-headed files', async () => {
    await withFixture(async fx => {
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

  if (await test('a file big enough to have rotated proves nothing, however good its first line', async () => {
    await withFixture(async fx => {
      const first = JSON.stringify({ t: T0, prevT: T0 - MIN, tok: {} }) + '\n';
      const filler = JSON.stringify({ t: T0 + MIN, prevT: T0, tok: {} }) + '\n';
      const repeats = Math.ceil(LEDGER_UNROTATED_MAX_BYTES / filler.length);
      fs.writeFileSync(fx.ledgerPath, first + filler.repeat(repeats), 'utf8');
      assert.ok(fs.statSync(fx.ledgerPath).size >= LEDGER_UNROTATED_MAX_BYTES);
      assert.strictEqual(ledgerStartMs(fx.dir), null,
        'past half the maximum the first surviving line is a floor, not a start');
    });
  })) p++; else f++;

  if (await test('DASHBOARD_STATE_DIR set: the ledger goes there when no dir is passed (#407)', async () => {
    await withFixture(async fx => {
      const stateA = fs.mkdtempSync(path.join(fx.dir, 'state-a-'));
      await withStateDir(stateA, async () => {
        await recordLedgerTick({ root: fx.root, nowMs: T0 });
        fs.appendFileSync(fx.transcript, assistantLine(T0 + 20_000, 'opus-5', 'm1', { in: 4, out: 0, cc: 0, cr: 0 }) + '\n');
        await recordLedgerTick({ root: fx.root, nowMs: T0 + MIN });
        assert.ok(fs.existsSync(path.join(stateA, LEDGER_FILE)), 'the ledger must land in DASHBOARD_STATE_DIR');
        assert.deepStrictEqual(fx.ledgerLines(), [], 'nothing may appear in the cwd');
        assert.strictEqual(readLedgerSince(0).length, 1, 'and the default read finds it there');
      });
    });
  })) p++; else f++;

  if (await test('DASHBOARD_STATE_DIR set: an explicit dir argument still wins', async () => {
    await withFixture(async fx => {
      const stateA = fs.mkdtempSync(path.join(fx.dir, 'state-a-'));
      await withStateDir(stateA, async () => {
        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
        fs.appendFileSync(fx.transcript, assistantLine(T0 + 20_000, 'opus-5', 'm1', { in: 4, out: 0, cc: 0, cr: 0 }) + '\n');
        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
        assert.strictEqual(fx.ledgerLines().length, 1);
        assert.deepStrictEqual(fs.readdirSync(stateA), [], 'the env var must not pull a seam write away from dir');
      });
    });
  })) p++; else f++;

  if (await test('rotation keeps the newest half from a whole line; a rotation whose swap fails leaves the ledger unchanged byte for byte', async () => {
    await withFixture(async fx => {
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
      const text = fs.readFileSync(fx.ledgerPath, 'utf8');
      const markEnd = text.indexOf('\n') + 1;
      assert.deepStrictEqual(Object.keys(JSON.parse(text.slice(0, markEnd))), ['rotated'], 'does not open with the rotation mark');
      const kept = text.slice(markEnd);
      assert.ok(kept.length > 0 && kept.length <= Math.floor(cap / 2), 'not trimmed to the newest half');
      assert.ok(lines.join('').endsWith(kept), 'not the newest lines');
      assert.ok(lines.includes(kept.split('\n')[0] + '\n'), 'does not start on a whole line');
    });
  })) p++; else f++;

  if (await test('rotated start: a just-rotated ledger proves no start, though it is under the size guard; unrotated, the same file does (#808)', async () => {
    await withFixture(async fx => {
      const lines = Array.from({ length: 40 }, (_, i) => JSON.stringify({ t: T0 + i * MIN, prevT: T0 + (i - 1) * MIN, tok: {} }) + '\n');
      fs.writeFileSync(fx.ledgerPath, lines.join(''), 'utf8');
      const { size } = fs.statSync(fx.ledgerPath);

      rotateLedgerIfNeeded(fx.dir, size);
      assert.strictEqual(ledgerStartMs(fx.dir), T0 - MIN, 'at the cap nothing is trimmed, so the first line is still the start');

      rotateLedgerIfNeeded(fx.dir, size - 1);
      assert.ok(fs.statSync(fx.ledgerPath).size < LEDGER_UNROTATED_MAX_BYTES, 'size alone cannot tell this file was trimmed');
      assert.strictEqual(ledgerStartMs(fx.dir), null);
    });
  })) p++; else f++;

  if (await test('readLedgerSince skips the rotation mark, and a second rotation leaves exactly one, on the first line', async () => {
    await withFixture(async fx => {
      const all = Array.from({ length: 40 }, (_, i) => ({ t: T0 + i * MIN, prevT: T0 + (i - 1) * MIN, tok: {} }));
      fs.writeFileSync(fx.ledgerPath, all.map(l => JSON.stringify(l) + '\n').join(''), 'utf8');
      for (const round of ['first', 'second']) {
        const before = fs.statSync(fx.ledgerPath).size;
        rotateLedgerIfNeeded(fx.dir, before - 1);
        assert.ok(fs.statSync(fx.ledgerPath).size < before, `the ${round} rotation trimmed`);
        const raw = fx.ledgerLines().map(l => JSON.parse(l));
        assert.deepStrictEqual(raw.map((l, i) => ('rotated' in l ? i : -1)).filter(i => i !== -1), [0], `the ${round} rotation`);
        assert.strictEqual(typeof raw[0].rotated, 'number');
        const read = readLedgerSince(0, fx.dir);
        assert.ok(read.length > 0);
        assert.deepStrictEqual(read, all.slice(-(raw.length - 1)), `the ${round} rotation's kept lines`);
      }
    });
  })) p++; else f++;

  // ── cursor prune and the first-read cap (#472) ──

  if (await test('a transcript deleted from disk loses its cursor on the next tick', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      const a = path.join(path.dirname(fx.transcript), 'a.jsonl');
      fs.writeFileSync(a, assistantLine(T0 + 10_000, 'opus-5', 'a1', { in: 1, out: 0, cc: 0, cr: 0 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      assert.ok(ledgerCursorOffsets().has(a), 'the new file got a cursor');
      fs.rmSync(a);
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 2 * MIN });
      assert.strictEqual(ledgerCursorOffsets().has(a), false);
    });
  })) p++; else f++;

  if (await test('a transcript still on disk keeps its cursor and offset across the prune', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      const line = assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 1, out: 0, cc: 0, cr: 0 }) + '\n';
      fs.appendFileSync(fx.transcript, line);
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 2 * MIN });
      assert.strictEqual(ledgerCursorOffsets().get(fx.transcript), Buffer.byteLength(line));
    });
  })) p++; else f++;

  if (await test('a big transcript first seen after the seed is read from its last NEW_FILE_READ_CAP bytes only', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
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
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      const read = ledgerReadStats().bytes - before;
      assert.ok(read > 0 && read <= NEW_FILE_READ_CAP, `read ${read} bytes, cap ${NEW_FILE_READ_CAP}`);
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[0]).tok, { 'opus-5': { in: 7, out: 0, cc: 0, cr: 0 } },
        'a record in the tail is still counted');
    });
  })) p++; else f++;

  if (await test('a followed large transcript that shrank is read from its last NEW_FILE_READ_CAP bytes only, new record included (#948)', async () => {
    await withFixture(async fx => {
      const pad = JSON.stringify({ type: 'user', pad: 'x'.repeat(1000) }) + '\n';
      fs.writeFileSync(fx.transcript, pad.repeat(Math.ceil((NEW_FILE_READ_CAP + 4 * 1024 * 1024) / pad.length)));
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      const followed = ledgerCursorOffsets().get(fx.transcript)!;
      const before = ledgerReadStats().bytes;

      fs.truncateSync(fx.transcript, followed - 10 * pad.length);
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 10_000, 'opus-5', 'after', { in: 7, out: 0, cc: 0, cr: 0 }) + '\n');
      const size = fs.statSync(fx.transcript).size;
      assert.ok(size < followed && size > NEW_FILE_READ_CAP, 'shrunk, and still over the cap');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });

      const read = ledgerReadStats().bytes - before;
      assert.ok(read > 0 && read <= NEW_FILE_READ_CAP, `read ${read} bytes, cap ${NEW_FILE_READ_CAP}`);
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[0]).tok, { 'opus-5': { in: 7, out: 0, cc: 0, cr: 0 } });
      assert.strictEqual(ledgerCursorOffsets().get(fx.transcript), size);
    });
  })) p++; else f++;

  if (await test('a small transcript first seen after the seed is read from offset 0', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      const before = ledgerReadStats().bytes;
      const small = path.join(path.dirname(fx.transcript), 'new.jsonl');
      const text = assistantLine(T0 + 10_000, 'opus-5', 'first', { in: 3, out: 0, cc: 0, cr: 0 }) + '\n';
      fs.writeFileSync(small, text);
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      assert.strictEqual(ledgerReadStats().bytes - before, Buffer.byteLength(text));
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[0]).tok, { 'opus-5': { in: 3, out: 0, cc: 0, cr: 0 } });
    });
  })) p++; else f++;

  if (await test('a record stamped past its tick (written during the walk) is carried to the next tick, not dropped', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 5_000, 'opus-5', 'late', { in: 9, out: 1, cc: 0, cr: 0 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 3_000 });
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 6_000 });
      const lines = fx.ledgerLines().map(l => JSON.parse(l));
      assert.deepStrictEqual(lines[0].tok, {}, 'not yet due at the tick that read it');
      assert.deepStrictEqual(lines[1].tok, { 'opus-5': { in: 9, out: 1, cc: 0, cr: 0 } }, 'counted by the tick whose window holds it');
    });
  })) p++; else f++;

  if (await test('two ticks started without awaiting the first write exactly one ledger line', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 3, out: 0, cc: 0, cr: 0 }) + '\n');
      const a = recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      const b = recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN + 1 });
      await Promise.all([a, b]);
      const lines = fx.ledgerLines().map(l => JSON.parse(l));
      assert.strictEqual(lines.length, 1);
      assert.deepStrictEqual(lines[0].tok, { 'opus-5': { in: 3, out: 0, cc: 0, cr: 0 } });
    });
  })) p++; else f++;

  if (await test('a tick in flight when resetLedgerRecorder runs writes no line, and the next tick is a seed', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 10_000, 'opus-5', 'm1', { in: 3, out: 0, cc: 0, cr: 0 }) + '\n');
      const inFlight = recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      resetLedgerRecorder();
      await inFlight;
      assert.deepStrictEqual(fx.ledgerLines(), [], 'the overtaken tick writes nothing');
      assert.strictEqual(ledgerCursorOffsets().size, 0, 'and leaves no cursor behind');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 2 * MIN });
      assert.deepStrictEqual(fx.ledgerLines(), [], 'the next tick reseeds');
      assert.strictEqual(ledgerCursorOffsets().size, 1);
    });
  })) p++; else f++;

  if (await test('a seeding tick on the real clock opens the first window when its walk ends, not when it started (#790 review)', async () => {
    await withFixture(async fx => {
      setWarmSliceMs(0); // every unit of the sliced walk yields, so the seed spans several turns
      try {
        const seeding = recordLedgerTick({ dir: fx.dir, root: fx.root });
        await new Promise<void>(resolve => setImmediate(resolve));
        const spinUntil = Date.now() + 20;
        while (Date.now() < spinUntil) { /* the walk is mid-flight; let the wall clock move past the tick's start */ }
        await seeding;
        // Bytes the seed's cursors skipped were written before the walk's stats, so before its end: the first window must start no earlier.
        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: spinUntil + MIN });
        const [line] = fx.ledgerLines().map(l => JSON.parse(l));
        assert.ok(line.prevT >= spinUntil, `prevT ${line.prevT} is before the walk ended (${spinUntil})`);
      } finally { setWarmSliceMs(null); }
    });
  })) p++; else f++;

  if (await test('a backwards-clock tick keeps its reads for the next forward tick', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 5_000, 'opus-5', 'late', { in: 9, out: 1, cc: 0, cr: 0 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 3_000 });
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 1_000 });   // clock went backwards
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 6_000 });
      const lines = fx.ledgerLines().map(l => JSON.parse(l));
      assert.strictEqual(lines.length, 2, 'the backwards tick writes no line');
      assert.deepStrictEqual(lines[1].tok, { 'opus-5': { in: 9, out: 1, cc: 0, cr: 0 } }, 'counted once, at the forward tick');
    });
  })) p++; else f++;

  if (await test('a backwards-clock tick does not throw away a record it read inside the next window', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + MIN + 10_000, 'opus-5', 'm1', { in: 4, out: 0, cc: 0, cr: 0 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });            // clock went backwards
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 2 * MIN });
      assert.deepStrictEqual(JSON.parse(fx.ledgerLines()[0]).tok, { 'opus-5': { in: 4, out: 0, cc: 0, cr: 0 } });
    });
  })) p++; else f++;

  if (await test(`a record stamped beyond PENDING_HORIZON_MS is never counted and is not carried`, async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + MIN + PENDING_HORIZON_MS + 60 * MIN, 'opus-5', 'skew', { in: 50, out: 0, cc: 0, cr: 0 }) + '\n');
      for (let i = 1; i <= 3; i++) {
        await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + i * MIN });
        assert.strictEqual(ledgerPendingCount(), 0, `tick ${i} carried a far-future record`);
      }
      // Advance the clock past the record's stamp: a carried record would be counted here.
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + MIN + PENDING_HORIZON_MS + 61 * MIN });
      for (const l of fx.ledgerLines()) assert.deepStrictEqual(JSON.parse(l).tok, {});
    });
  })) p++; else f++;

  if (await test('resetLedgerRecorder drops carried records — a reseed does not count them', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      fs.appendFileSync(fx.transcript, assistantLine(T0 + 5_000, 'opus-5', 'late', { in: 9, out: 1, cc: 0, cr: 0 }) + '\n');
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 3_000 });
      assert.strictEqual(ledgerPendingCount(), 1);
      resetLedgerRecorder();
      assert.strictEqual(ledgerPendingCount(), 0);
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 4_000 });   // reseed
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + 6_000 });
      const lines = fx.ledgerLines().map(l => JSON.parse(l));
      assert.deepStrictEqual(lines[lines.length - 1].tok, {}, 'the pre-reset read is gone with the offsets it came from');
    });
  })) p++; else f++;

  if (await test('records written ahead of their ticks are each counted exactly once across three ticks', async () => {
    await withFixture(async fx => {
      await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 });
      const rows: Array<[number, number]> = [[T0 + 10_000, 1], [T0 + MIN + 5_000, 2], [T0 + 2 * MIN + 30_000, 4], [T0 + 3 * MIN - 1, 8]];
      fs.appendFileSync(fx.transcript, rows.map(([ts, n], i) => assistantLine(ts, 'opus-5', 'r' + i, { in: n, out: 0, cc: 0, cr: 0 }) + '\n').join(''));
      for (let i = 1; i <= 3; i++) await recordLedgerTick({ dir: fx.dir, root: fx.root, nowMs: T0 + i * MIN });
      const total = fx.ledgerLines().reduce((sum, l) => sum + (JSON.parse(l).tok['opus-5']?.in ?? 0), 0);
      assert.strictEqual(total, 15);
      assert.strictEqual(ledgerPendingCount(), 0);
    });
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
