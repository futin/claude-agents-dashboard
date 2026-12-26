/**
 * A synthetic usage record for the report scripts: a dashboard state dir holding `.usage-history.jsonl` and `.usage-ledger.jsonl`, and a Claude home
 * whose `projects/` holds the transcripts that spent those tokens — the three inputs `scripts/probe-usage-split.ts` and `scripts/rates-audit.ts` read
 * off this machine. Both scripts are reports over live logs, so their suites drive them as subprocesses against this fixture.
 *
 * Every number is generated, never sampled: a tick every 10 minutes over the last `days` days, each one spending a deterministic mix of two models, and the
 * 5-hour utilization rising by a fixed linear function of those tokens and request counts. That gives the fits real data to recover — owned windows for
 * each model, mixed windows for the joint fit, request counts that vary independently of tokens for the two-term fit — without depending on the clock
 * beyond "now".
 *
 * {@link writeUsageBlocks} is the other kind: a few blocks the test states tick by tick, for the figures a report prints.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HISTORY_FILE } from '../server/lib/usage-history.js';
import type { UsageSample } from '../server/lib/usage-history.js';
import { LEDGER_FILE, serializeLedgerLine } from '../server/lib/usage-ledger.js';
import type { LedgerLine, TokenCounts } from '../server/lib/usage-ledger.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TICK = 10 * MIN;
const WINDOW = 5 * HOUR;

export interface UsageFixtureOptions {
  /** How far back the record reaches. */
  days: number;
  /** One or two model ids: with two, the record cycles through hours of the first alone, the second alone, and both. */
  models: string[];
  /** Give every history line a weekly reading, with one weekly reset halfway through. */
  weekly?: boolean;
  /** Leave `req` off the older half of the ledger, the way lines written before the recorder counted requests read. */
  oldLinesWithoutReq?: boolean;
  /** Write the transcripts that spent the ledger's tokens. */
  transcripts?: boolean;
  /** The instant the record ends at; the real clock by default. */
  now?: number;
}

export interface UsageFixture {
  /** The state dir: `--dir` for both scripts. */
  dir: string;
  /** The Claude home: `CLAUDE_CONFIG_DIR` for the child. */
  home: string;
  /** `<home>/projects`: `--root` for `rates-audit.ts`. */
  root: string;
}

/** Whole tokens for `mtok` millions, so a ledger line and the transcript lines that sum to it agree exactly. */
const tokens = (mtok: number): number => Math.round(mtok * 1_000_000);

function assistantLine(model: string, ts: number, input: number, id: string, entrypoint: string, session: string): string {
  return JSON.stringify({
    type: 'assistant', timestamp: new Date(ts).toISOString(), entrypoint, sessionId: session, effort: 'high',
    message: {
      role: 'assistant', model, id, stop_reason: 'end_turn',
      usage: {
        input_tokens: input, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
        speed: 'standard', service_tier: 'standard'
      }
    }
  });
}

/** Write the fixture under fresh tmpdirs and return their paths. */
export function writeUsageFixture(opts: UsageFixtureOptions): UsageFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-fx-dir-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-fx-home-'));
  const root = path.join(home, 'projects');
  const proj = path.join(root, '-tmp-usage-fixture');
  fs.mkdirSync(proj, { recursive: true });

  const now = opts.now ?? Date.now();
  // Ticks sit mid-slot (hh:m5:00), never at the clock's own phase: a request line is written up to ~75 s before its tick, and a tick in the first
  // 75 s after a UTC midnight would put its transcripts in one day and its ledger line in the next — the audit's per-day rows would then disagree.
  const start = Math.floor((now - opts.days * DAY) / TICK) * TICK + TICK / 2;
  const weekBoundary = start + (opts.days * DAY) / 2;
  const [a, b] = opts.models;

  const samples: UsageSample[] = [];
  const ledger: LedgerLine[] = [];
  /** Two sessions — one desktop, one headless — so the audit has both sides of its interactive/headless split. */
  const sessions: Record<string, string[]> = { desk: [], head: [] };
  let util = 0;
  let windowIdx = -1;
  let weekCum = 0;
  let prevT = start - TICK;

  for (let i = 0, t = start; t < now - 5 * MIN; i++, t += TICK) {
    const w = Math.floor((t - start) / WINDOW);
    if (w !== windowIdx) {
      windowIdx = w;
      util = 0;
      const session = w % 2 === 0 ? 'desk' : 'head';
      sessions[session].push(JSON.stringify({
        type: 'user', timestamp: new Date(t - MIN).toISOString(), permissionMode: w % 4 < 2 ? 'default' : 'bypassPermissions',
        message: { role: 'user', content: 'go' }
      }));
    }
    const session = w % 2 === 0 ? 'desk' : 'head';
    const entrypoint = session === 'desk' ? 'claude-desktop' : 'sdk-cli';

    // Every seventh tick is idle; otherwise A alone, B alone, or both, in hour-long blocks so the audit's merged bins stay owned by one model.
    const spend: Record<string, { mtok: number; req: number }> = {};
    if (i % 7 !== 0) {
      const mix = b === undefined ? 0 : Math.floor(i / 6) % 3;
      if (mix !== 1) spend[a] = { mtok: 0.2 + ((i * 37) % 50) / 100, req: 3 + ((i * 11) % 13) };
      if (b !== undefined && mix !== 0) spend[b] = { mtok: 0.1 + ((i * 53) % 40) / 100, req: 2 + ((i * 7) % 11) };
    }
    const coef: Record<string, { tok: number; req: number }> = { [a]: { tok: 2, req: 0.05 } };
    if (b !== undefined) coef[b] = { tok: 5, req: 0.08 };
    let dUtil = 0;
    const tok: Record<string, TokenCounts> = {};
    const req: Record<string, number> = {};
    for (const [model, s] of Object.entries(spend)) {
      dUtil += coef[model].tok * s.mtok + coef[model].req * s.req;
      const total = tokens(s.mtok);
      tok[model] = { in: total, out: 0, cc: 0, cr: 0 };
      req[model] = s.req;
      // The request lines sum to the ledger's count exactly; each sits a minute inside the tick.
      const each = Math.floor(total / s.req);
      for (let r = 0; r < s.req; r++) {
        const input = r === s.req - 1 ? total - each * (s.req - 1) : each;
        sessions[session].push(assistantLine(model, t - MIN - r * 1000, input, `msg_${i}_${model}_${r}`, entrypoint, session));
      }
    }
    util = Math.round((util + dUtil) * 100) / 100;
    weekCum += dUtil / 8;

    const sample: UsageSample = { t, utilization: util, resetsAt: new Date(start + (w + 1) * WINDOW).toISOString() };
    if (opts.weekly) {
      const second = t >= weekBoundary;
      if (second && weekCum > 0 && !samples.some((s) => s.t >= weekBoundary)) weekCum = 0;
      sample.week = {
        utilization: Math.floor(weekCum),
        resetsAt: new Date((second ? weekBoundary : start) + 7 * DAY).toISOString()
      };
    }
    samples.push(sample);

    const old = opts.oldLinesWithoutReq && t < start + (opts.days * DAY) / 2;
    ledger.push({ t, prevT, tok, ...(old ? {} : { req }) });
    prevT = t;
  }

  fs.writeFileSync(path.join(dir, HISTORY_FILE), samples.map((s) => JSON.stringify(s)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, LEDGER_FILE), ledger.map(serializeLedgerLine).join('\n') + '\n');
  if (opts.transcripts) {
    for (const [session, lines] of Object.entries(sessions)) {
      fs.writeFileSync(path.join(proj, `${session}.jsonl`), lines.join('\n') + '\n');
    }
  }
  return { dir, home, root };
}

/** One tick of a {@link UsageBlock}: what the 5-hour counter gained over it, and the tokens that were spent. */
export interface BlockTick {
  /** Minutes the tick covers; 10 by default. */
  min?: number;
  /** 5-hour points added. */
  pts: number;
  /** Input tokens per model on disk; none by default. Input weighs 1, so weighted tokens are the same number. */
  disk?: Record<string, number>;
  /** Input tokens per model in the ledger, when it disagrees with the disk; the disk's by default. */
  ledger?: Record<string, number>;
  /** Weekly points added, for a block with a `week`. */
  weekPts?: number;
}

/** A run of ticks inside a 5-hour window of its own, so no interval ever joins two blocks. */
export interface UsageBlock {
  /** Epoch ms of the block's first sample; its window resets five hours later. */
  start: number;
  entrypoint: string;
  ticks: BlockTick[];
  /** The weekly reading at `start`, and the instant (epoch ms) its window resets. */
  week?: { utilization: number; resetsAt: number };
}

/**
 * The hand-made counterpart of {@link writeUsageFixture}: exactly the given blocks, for a report whose every figure the test works out itself. One sample
 * at each block's start and one after each tick, one ledger line per tick (also for a tick that spent nothing), and one transcript line per model with
 * tokens on disk, a minute before the tick ends. Blocks are written in time order, whatever order they come in.
 */
export function writeUsageBlocks(blocks: UsageBlock[]): UsageFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-bl-dir-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-bl-home-'));
  const root = path.join(home, 'projects');
  const proj = path.join(root, '-tmp-usage-blocks');
  fs.mkdirSync(proj, { recursive: true });

  const samples: UsageSample[] = [];
  const ledger: LedgerLine[] = [];
  [...blocks].sort((a, b) => a.start - b.start).forEach((block, n) => {
    const session = `block-${n}`;
    const lines: string[] = [];
    let t = block.start, utilization = 0, week = block.week?.utilization ?? 0;
    const sample = (): void => {
      samples.push({
        t, utilization, resetsAt: new Date(block.start + WINDOW).toISOString(),
        ...(block.week ? { week: { utilization: week, resetsAt: new Date(block.week.resetsAt).toISOString() } } : {})
      });
    };
    sample();
    block.ticks.forEach((tick, i) => {
      const prevT = t;
      t += (tick.min ?? 10) * MIN;
      utilization += tick.pts;
      week += tick.weekPts ?? 0;
      const disk = tick.disk ?? {}, recorded = Object.entries(tick.ledger ?? disk);
      for (const [model, input] of Object.entries(disk)) {
        lines.push(assistantLine(model, t - MIN, input, `msg_${session}_${i}_${model}`, block.entrypoint, session));
      }
      ledger.push({
        t, prevT, tok: Object.fromEntries(recorded.map(([m, input]) => [m, { in: input, out: 0, cc: 0, cr: 0 }])),
        req: Object.fromEntries(recorded.map(([m]) => [m, 1]))
      });
      sample();
    });
    if (lines.length > 0) fs.writeFileSync(path.join(proj, `${session}.jsonl`), lines.join('\n') + '\n');
  });
  fs.writeFileSync(path.join(dir, HISTORY_FILE), samples.map((s) => JSON.stringify(s)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, LEDGER_FILE), ledger.map(serializeLedgerLine).join('\n') + '\n');
  return { dir, home, root };
}
