/**
 * `scripts/rates-audit.ts` and its pipeline, `scripts/lib/transcript-audit.ts`
 * — the audit that re-derives the Token-value card's inputs from transcripts.
 *
 * The pipeline functions are driven directly against tmpdir fixtures. Only the
 * `ledger` gate goes through a subprocess, because its exit code is what
 * `pnpm check:ledger` promises: a ledger that does not reconcile has to *fail
 * the command*, not merely print a lower ratio.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LEDGER_FILE, serializeLedgerLine } from '../../server/lib/usage-ledger.js';
import type { LedgerLine, TokenCounts } from '../../server/lib/usage-ledger.js';
import type { Interval } from '../../server/lib/usage-rate.js';
import {
  accountOfDir, recordsOfAccount,
  binCovariates, DAY_MS, emptyAcc, explainedShare, formatShares, gapVerdict, gateFailures, ledgerRows, mergeBins,
  isInteractive, MIXED_SURFACE, modifierRows, readRecords, rebuildLedger, recordWeighted, surfaceLabel, walkTranscripts
} from '../../scripts/lib/transcript-audit.js';
import { usageDirOf } from '../../scripts/lib/usage-dir.js';
import { rateSurface } from '../../server/lib/usage-rate.js';
import type { Acc, AuditFile, AuditRecord } from '../../scripts/lib/transcript-audit.js';
import { writeUsageBlocks, writeUsageFixture } from '../usage-fixture.js';
import type { UsageBlock, UsageFixture } from '../usage-fixture.js';
import { runTsx } from '../tsx-child.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'rates-audit.ts');

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const tc = (i: number, o: number, cc: number, cr: number): TokenCounts => ({ in: i, out: o, cc, cr });

/** One assistant transcript line. `id` omitted → a line with no `message.id`. */
function line(model: string, tsMs: number, tok: TokenCounts, id?: string): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: new Date(tsMs).toISOString(),
    entrypoint: 'claude-desktop',
    message: {
      role: 'assistant', model, ...(id ? { id } : {}),
      usage: {
        input_tokens: tok.in, output_tokens: tok.out,
        cache_creation_input_tokens: tok.cc, cache_read_input_tokens: tok.cr
      }
    }
  });
}

const UUID_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const UUID_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const UUID_C = 'cccccccc-3333-4333-8333-333333333333';

/**
 * A home with account A in `~/.claude` and B in `~/.claude-b`, one session of each from yesterday, and a state folder recorded per account. `noDefault`: only
 * `~/.claude-*` logins, none chosen and none ever main, so nothing says whose ledger is meant.
 */
function twoAccountWorld({ noDefault = false, defaultUuid = null as string | null } = {}) {
  const ts = Math.floor(Date.now() / DAY_MS) * DAY_MS - DAY_MS / 2;
  const home = fs.realpathSync(tmp('ra-home-')), state = path.join(home, 'state');
  const projects = path.join(home, '.claude', 'projects');
  fs.mkdirSync(path.join(projects, '-p'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude', 'dashboard'));
  const login = (dir: string, uuid: string): void => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: uuid } }));
  };
  login(noDefault ? path.join(home, '.claude-a') : home, UUID_A);
  login(path.join(home, '.claude-b'), UUID_B);
  fs.writeFileSync(path.join(home, '.claude', 'dashboard', 'accounts.json'), JSON.stringify({
    version: 1, defaultAccountUuid: defaultUuid, accounts: [{ accountUuid: UUID_A, number: 1, addedAtMs: 1 }, { accountUuid: UUID_B, number: 2, addedAtMs: 2 }]
  }));
  fs.writeFileSync(path.join(home, '.claude', 'dashboard', 'account-launches.jsonl'),
    [['one', UUID_A], ['two', UUID_B]].map(([sessionId, accountUuid]) => JSON.stringify({ sessionId, accountUuid, atMs: 1 })).join('\n') + '\n');
  // B spent twice what A did, so one's ledger never reconciles with the other's records.
  for (const [id, spent] of [['one', 50_000_000], ['two', 100_000_000]] as const) {
    fs.writeFileSync(path.join(projects, '-p', `${id}.jsonl`), line('claude-opus-5', ts, tc(spent, 0, 0, 0), id).replace('claude-desktop', 'cli') + '\n');
  }
  for (const [uuid, spent] of [[UUID_A, 50_000_000], [UUID_B, 100_000_000]] as const) {
    fs.mkdirSync(path.join(state, 'accounts', uuid), { recursive: true });
    const tick: LedgerLine = { t: ts + 30_000, prevT: ts - 30_000, tok: { 'claude-opus-5': tc(spent, 0, 0, 0) } };
    fs.writeFileSync(path.join(state, 'accounts', uuid, LEDGER_FILE), serializeLedgerLine(tick) + '\n');
  }
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, DASHBOARD_STATE_DIR: state };
  delete env.CLAUDE_CONFIG_DIR;
  const run = (script: string, args: string[]): { status: number; out: string } => {
    const r = runTsx([script, ...args], { cwd: REPO, encoding: 'utf8', env });
    return { status: r.status ?? -1, out: (r.stdout ?? '') + (r.stderr ?? '') };
  };
  return { state, projects, run, audit: (...args: string[]) => run(SCRIPT, args) };
}

function rec(over: Partial<AuditRecord>): AuditRecord {
  return {
    ts: 0, model: 'claude-opus-5', tok: tc(0, 0, 0, 0), entrypoint: '', effort: '', nested: false,
    session: '', permissionMode: '', speed: '', serviceTier: '', isApiError: false, stopReason: '', foreign: false, ...over
  };
}

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const MIN = 60_000;

function iv(fromMin: number, toMin: number, over: Partial<Pick<Interval, 'kind' | 'dUtil' | 'tok'>> = {}): Interval {
  return {
    fromT: fromMin * MIN, toT: toMin * MIN, dUtil: 1, tok: { 'claude-opus-5': tc(1000, 0, 0, 0) },
    req: {}, reqUsable: false, kind: { model: 'claude-opus-5' }, ...over
  };
}

/** A projects root with one transcript, and a repo dir with one ledger line covering it. */
function gateFixture(diskIn: number, ledgerIn: number): { root: string; dir: string } {
  const ts = Math.floor(Date.now() / DAY_MS) * DAY_MS - DAY_MS / 2; // yesterday 12:00 UTC
  const root = tmp('ra-root-');
  fs.mkdirSync(path.join(root, '-tmp-proj'));
  fs.writeFileSync(path.join(root, '-tmp-proj', 's1.jsonl'), line('claude-opus-5', ts, tc(diskIn, 0, 0, 0), 'm1') + '\n');
  const dir = tmp('ra-dir-');
  const ledger: LedgerLine = { t: ts + 30_000, prevT: ts - 30_000, tok: { 'claude-opus-5': tc(ledgerIn, 0, 0, 0) } };
  fs.writeFileSync(path.join(dir, LEDGER_FILE), serializeLedgerLine(ledger) + '\n');
  return { root, dir };
}

/** A `user` prompt line carrying `permissionMode`. */
function modeLine(tsMs: number, mode: string): string {
  return JSON.stringify({
    type: 'user', timestamp: new Date(tsMs).toISOString(), permissionMode: mode,
    message: { role: 'user', content: 'go' }
  });
}

/** A per-level table from `[level, weighted, util]` triples — pre-weighted, so no token fixture is needed. */
function levels(...rows: [string, number, number][]): Map<string, Acc> {
  return new Map(rows.map(([level, weighted, util]) => [level, { ...emptyAcc(), bins: 1, weighted, util }]));
}

/** Records per session for `binCovariates`: `in` tokens weigh 1 on opus, so `w` is the weighted figure. */
const wrec = (w: number, over: Partial<AuditRecord> = {}): AuditRecord => rec({ tok: tc(w, 0, 0, 0), ...over });
const covBin = { fromT: 0, toT: 30 * 60_000, fromUtil: 50 };

function runLedgerGate(root: string, dir: string): { status: number; out: string } {
  const r = runTsx([SCRIPT, 'ledger', '--root', root, '--dir', dir, '--days', '7'], {
    cwd: REPO, encoding: 'utf8'
  });
  return { status: r.status ?? -1, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

export function run(): number {
  console.log('\n=== rates-audit.ts (transcript audit) ===\n');
  let p = 0, f = 0;

  // ── accounts ──

  if (test('accounts: a state folder names its account, and only that account\'s records are audited', () => {
    assert.deepStrictEqual([`/x/accounts/${UUID_A}`, '/x/accounts/unknown/', '/x/accounts', '/x', undefined].map(accountOfDir), [UUID_A, 'unknown', null, null, null]);
    assert.strictEqual(accountOfDir('/home/me/accounts/claude-agents-dashboard'), null, 'a checkout that happens to sit in a folder of that name');
    const ctx = {
      launches: (id: string) => (id === 'moved' ? [{ sessionId: id, accountUuid: 'u-2', atMs: 50 }] : []),
      desktopAccount: () => null, ownerOf: (id: string) => (id === 'nobody' ? null : 'u-1'), firstUuid: 'u-1', secondAddedAtMs: 0
    };
    const all = [rec({ session: 's', ts: 10 }), rec({ session: 'moved', ts: 40 }), rec({ session: 'moved', ts: 60 }), rec({ session: 'nobody', ts: 10 })];
    const listed = ['u-1', 'u-2'];
    const of = (uuid: string | null, accounts = listed): [string, number][] => recordsOfAccount(all, uuid, ctx, accounts).map(r => [r.session, r.ts]);
    assert.deepStrictEqual(of('u-1'), [['s', 10], ['moved', 40]]);
    assert.deepStrictEqual(of('u-2'), [['moved', 60]]);
    assert.deepStrictEqual(of('unknown'), [['nobody', 10]]);
    assert.strictEqual(of(null).length, 4);
    assert.deepStrictEqual(of('unknown', ['u-1']), [['moved', 60], ['nobody', 10]], 'an account the machine does not list is written to unknown too');
    const elsewhere = rec({ session: 'nobody', ts: 10, foreign: true });
    assert.deepStrictEqual(recordsOfAccount([...all, elsewhere], 'u-1', ctx, listed).at(-1), elsewhere, 'nothing here knows who another machine\'s records belong to');
  })) p++; else f++;

  if (test('--dir: a state folder that records per account stands for its default account\'s folder, or is refused by name', () => {
    const plain = tmp('ra-plain-'), split = tmp('ra-split-');
    fs.mkdirSync(path.join(plain, 'accounts', 'notes'), { recursive: true });
    for (const uuid of [UUID_A, UUID_B]) {
      fs.mkdirSync(path.join(split, 'accounts', uuid), { recursive: true });
      fs.writeFileSync(path.join(split, 'accounts', uuid, LEDGER_FILE), '');
    }
    assert.deepStrictEqual(usageDirOf(plain, UUID_A), { dir: plain });
    assert.deepStrictEqual(usageDirOf(split, UUID_B), { dir: path.join(split, 'accounts', UUID_B) });
    assert.deepStrictEqual(usageDirOf(path.join(split, 'accounts', UUID_A), UUID_B), { dir: path.join(split, 'accounts', UUID_A) });
    for (const uuid of [null, UUID_C]) {
      const { error } = usageDirOf(split, uuid) as { error: string };
      assert.ok(error.includes(path.join(split, 'accounts', UUID_A)) && error.includes(path.join(split, 'accounts', UUID_B)), error);
    }
    fs.writeFileSync(path.join(split, 'accounts', 'taken-over.json'), JSON.stringify({ accountUuid: UUID_A }));
    assert.deepStrictEqual(usageDirOf(split, null), { dir: path.join(split, 'accounts', UUID_A) }, 'nobody named: the account the older files went to');
    assert.deepStrictEqual(usageDirOf(split, UUID_B), { dir: path.join(split, 'accounts', UUID_B) }, 'a named account comes first');
    if (process.getuid?.() !== 0) {
      fs.chmodSync(path.join(split, 'accounts'), 0o000);
      try {
        const { error } = usageDirOf(split, UUID_B) as { error: string };
        assert.ok(error?.includes('Cannot read the account folders'), 'an unreadable list is not an empty one');
      } finally {
        fs.chmodSync(path.join(split, 'accounts'), 0o755);
      }
    }
  })) p++; else f++;

  if (test('two accounts (CLI): ledger, surfaces, modifiers and gap read the default account only, and say what they left out', () => {
    const world = twoAccountWorld();
    for (const sub of ['ledger', 'surfaces', 'modifiers', 'gap']) {
      const r = world.audit(sub, ...(sub === 'ledger' ? ['--dir', world.state] : []));
      if (sub === 'ledger') assert.ok(r.status === 0 && /claude-opus-5 .* 1\.000\n/.test(r.out), r.out);
      assert.ok(/ 1 records\n/.test(r.out) && r.out.includes('1 record of other accounts left out'), sub + r.out);
    }
    assert.ok(world.audit('offbook').out.includes('every account'));
    const plain = world.audit('modifiers', '--dir', tmp('ra-none-'));
    assert.ok(/ 2 records\n/.test(plain.out) && plain.out.includes('those of every account'), plain.out);
  })) p++; else f++;

  if (test('two accounts (CLI): the chosen default is the one read, with or without --dir', () => {
    const world = twoAccountWorld({ defaultUuid: UUID_B });
    for (const args of [[], ['--dir', world.state]]) {
      const r = world.audit('ledger', ...args);
      assert.ok(r.status === 0 && / 100\.00M .* 1\.000\n/.test(r.out), r.out);
      assert.ok(r.out.includes(`history and ledger ${path.join(world.state, 'accounts', UUID_B)}\n`), r.out);
    }
  })) p++; else f++;

  if (test('two accounts (CLI): before the first server with accounts, the recordings are still in the state folder', () => {
    const world = twoAccountWorld();
    fs.renameSync(path.join(world.state, 'accounts', UUID_A, LEDGER_FILE), path.join(world.state, LEDGER_FILE));
    fs.rmSync(path.join(world.state, 'accounts'), { recursive: true });
    const r = world.audit('ledger');
    assert.ok(r.out.includes(`history and ledger ${world.state}\n`) && / 50\.00M +\d/.test(r.out), r.out);
  })) p++; else f++;

  if (test('readRecords: of a copy here and one from another root the one here counts, in either order', () => {
    const at = (name: string): string => { const d = tmp('ra-copy-'); fs.writeFileSync(path.join(d, name), line('claude-opus-5', 1000, tc(5, 0, 0, 0), 'm') + '\n'); return path.join(d, name); };
    const here = { file: at('here.jsonl'), session: 'here', nested: false, mtimeMs: 1, foreign: false }, far = { file: at('far.jsonl'), session: 'far', nested: false, mtimeMs: 1, foreign: true };
    for (const files of [[here, far], [far, here]]) assert.deepStrictEqual(readRecords(files as AuditFile[]).map(r => [r.session, r.foreign]), [['here', false]]);
    assert.deepStrictEqual(readRecords([far, { ...far, file: at('again.jsonl'), session: 'again' }] as AuditFile[]).map(r => r.session), ['far']);
  })) p++; else f++;

  if (test('two accounts (CLI): another machine\'s --root is joined whole', () => {
    const world = twoAccountWorld();
    const other = tmp('ra-other-');
    fs.mkdirSync(path.join(other, '-p'));
    fs.writeFileSync(path.join(other, '-p', 'far.jsonl'), line('claude-opus-5', Date.now() - 60_000, tc(5, 0, 0, 0), 'far') + '\n');
    const r = world.audit('gap', '--root', world.projects, '--root', other);
    assert.ok(/3 transcripts, 2 records\n/.test(r.out) && r.out.includes('1 record of other accounts left out') && r.out.includes('1 record from another root counted whole'), r.out);
  })) p++; else f++;

  if (test('two accounts (CLI): with no account to pick, both audits name the folders and exit 2', () => {
    const world = twoAccountWorld({ noDefault: true });
    for (const script of [SCRIPT, path.join(REPO, 'scripts', 'probe-usage-split.ts')]) {
      const r = world.run(script, script === SCRIPT ? ['ledger'] : []);
      assert.strictEqual(r.status, 2, r.out);
      assert.ok(r.out.includes(path.join('accounts', UUID_B)), r.out);
    }
    assert.strictEqual(world.audit('offbook').status, 0, 'it reads no ledger, so it needs none');
  })) p++; else f++;

  // ── walk ──

  if (test('walk: top-level and subagent transcripts, nested flagged, non-jsonl and old files excluded', () => {
    const root = tmp('ra-walk-');
    const proj = path.join(root, '-tmp-proj');
    fs.mkdirSync(path.join(proj, 's1', 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(proj, 's1.jsonl'), '');
    fs.writeFileSync(path.join(proj, 's1', 'subagents', 'agent-1.jsonl'), '');
    fs.writeFileSync(path.join(proj, 'notes.json'), '');
    const old = path.join(proj, 'old.jsonl');
    fs.writeFileSync(old, '');
    const since = Date.now() - DAY_MS;
    fs.utimesSync(old, new Date(since - DAY_MS), new Date(since - DAY_MS));

    const files = walkTranscripts(root, since).map(x => [path.relative(root, x.file), x.nested]);
    assert.deepStrictEqual(files.sort((a, b) => String(a[0]).localeCompare(String(b[0]))), [
      [path.join('-tmp-proj', 's1', 'subagents', 'agent-1.jsonl'), true],
      [path.join('-tmp-proj', 's1.jsonl'), false]
    ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  })) p++; else f++;

  // ── dedupe ──

  if (test('dedupe: two lines sharing message.id → one record; two lines with no id → two', () => {
    const root = tmp('ra-dedupe-');
    fs.mkdirSync(path.join(root, '-p'));
    const file = path.join(root, '-p', 's.jsonl');
    const t = Date.now();
    fs.writeFileSync(file, [
      line('claude-opus-5', t, tc(1, 0, 0, 0), 'dup'),
      line('claude-opus-5', t, tc(1, 0, 0, 0), 'dup'),
      line('claude-opus-5', t, tc(2, 0, 0, 0)),
      line('claude-opus-5', t, tc(2, 0, 0, 0))
    ].join('\n') + '\n');
    const records = readRecords([{ file, nested: false, session: 's', mtimeMs: t }]);
    assert.deepStrictEqual(records.map(r => r.tok.in), [1, 2, 2]);
  })) p++; else f++;

  // ── rebuild ──

  if (test('rebuild: a record lands in the tick with prevT < ts ≤ t; one outside every tick is counted', () => {
    const ticks: LedgerLine[] = [{ t: 60_000, prevT: 0, tok: {} }, { t: 120_000, prevT: 60_000, tok: {} }];
    const records = [
      rec({ ts: 60_000, tok: tc(1, 0, 0, 0) }),
      rec({ ts: 60_001, tok: tc(10, 0, 0, 0) }),
      rec({ ts: -1_000, tok: tc(100, 0, 0, 0) })
    ];
    const { lines, outsideTick } = rebuildLedger(records, ticks);
    assert.strictEqual(lines[0].tok['claude-opus-5'].in, 1);
    assert.strictEqual(lines[1].tok['claude-opus-5'].in, 10);
    assert.strictEqual(outsideTick, 1);
  })) p++; else f++;

  // ── weights ──

  if (test('weights: 1M Fable 5.1 cache-read tokens weigh 25 000, not 100 000', () => {
    assert.strictEqual(recordWeighted(rec({ model: 'claude-fable-5-1', tok: tc(0, 0, 0, 1_000_000) })), 25_000);
  })) p++; else f++;

  // ── gate ──

  const gateDay = Date.UTC(2026, 8, 10, 12);
  const gateRows = (diskIn: number, ledgerIn: number) => ledgerRows(
    [rec({ ts: gateDay, tok: tc(diskIn, 0, 0, 0) })],
    [{ t: gateDay + 30_000, prevT: gateDay - 30_000, tok: ledgerIn > 0 ? { 'claude-opus-5': tc(ledgerIn, 0, 0, 0) } : {} }],
    gateDay - DAY_MS, gateDay + DAY_MS
  );

  if (test('gate: disk 100M / ledger 90M fails; 96M passes; 110M fails; 2M / 0 prints but does not gate', () => {
    assert.strictEqual(gateFailures(gateRows(100e6, 90e6)).length, 1);
    assert.strictEqual(gateFailures(gateRows(100e6, 96e6)).length, 0);
    assert.strictEqual(gateFailures(gateRows(100e6, 110e6)).length, 1);
    const thin = gateRows(2e6, 0);
    assert.strictEqual(thin.length, 1, 'the under-floor row is still reported');
    assert.strictEqual(thin[0].ratio, 0);
    assert.strictEqual(gateFailures(thin).length, 0);
  })) p++; else f++;

  if (test('gate (CLI): 100M on disk, 90M recorded → exit 1 naming the row; 96M → exit 0', () => {
    const bad = gateFixture(100e6, 90e6);
    const r1 = runLedgerGate(bad.root, bad.dir);
    assert.strictEqual(r1.status, 1, r1.out);
    assert.ok(/✗ \d{4}-\d{2}-\d{2} claude-opus-5: recorded 90\.00M of 100\.00M/.test(r1.out), r1.out);
    const ok = gateFixture(100e6, 96e6);
    const r2 = runLedgerGate(ok.root, ok.dir);
    assert.strictEqual(r2.status, 0, r2.out);
  })) p++; else f++;

  // ── bins ──

  if (test('bins: contiguous intervals merge up to 30 min; the one that would exceed it, or a gap, starts a new bin', () => {
    assert.strictEqual(mergeBins([iv(0, 10), iv(10, 20), iv(20, 30)]).length, 1);
    const four = mergeBins([iv(0, 10), iv(10, 20), iv(20, 30), iv(30, 40)]);
    assert.deepStrictEqual(four.map(b => [b.fromT / MIN, b.toT / MIN, b.intervals]), [[0, 30, 3], [30, 40, 1]]);
    // The gap alone must split it: the third one ends inside 30 min of the first.
    assert.strictEqual(mergeBins([iv(0, 10), iv(10, 20), iv(21, 25)]).length, 2);
  })) p++; else f++;

  if (test('bins: an external or unpriced interval is left out, and splits the priced ones either side of it', () => {
    for (const kind of ['external', 'gap', 'partial', 'pre-ledger'] as const) {
      const bins = mergeBins([iv(0, 10), iv(10, 20, { kind, dUtil: 5 }), iv(20, 30)]);
      const own = { dUtil: 1, tok: { 'claude-opus-5': tc(1000, 0, 0, 0) }, intervals: 1, fromUtil: null };
      assert.deepStrictEqual(bins, [{ fromT: 0, toT: 10 * MIN, ...own }, { fromT: 20 * MIN, toT: 30 * MIN, ...own }], kind);
    }
  })) p++; else f++;

  if (test('bins: an idle or mixed interval merges with the priced one it touches', () => {
    const bins = mergeBins([iv(0, 10), iv(10, 20, { kind: 'idle', dUtil: 0, tok: {} }), iv(20, 30, { kind: 'mixed' })]);
    assert.deepStrictEqual(bins.map(b => [b.fromT / MIN, b.toT / MIN, b.intervals]), [[0, 30, 3]]);
  })) p++; else f++;

  if (test('bins: a merged bin sums utilization and every token type per model, and leaves the intervals as they were', () => {
    const first = iv(0, 10, { tok: { 'claude-opus-5': tc(1000, 10, 20, 30) } });
    const bins = mergeBins([
      first,
      iv(10, 20, { dUtil: 2, tok: { 'claude-opus-5': tc(2000, 1, 2, 3), 'claude-fable-5': tc(500, 5, 6, 7) } }),
      iv(20, 30, { dUtil: 4, tok: { 'claude-opus-5': tc(3000, 100, 200, 300) } })
    ]);
    assert.strictEqual(bins.length, 1);
    assert.strictEqual(bins[0].dUtil, 7);
    assert.deepStrictEqual(bins[0].tok, { 'claude-opus-5': tc(6000, 111, 222, 333), 'claude-fable-5': tc(500, 5, 6, 7) });
    // `surfaces` fits its drift row on the same intervals after merging them.
    assert.deepStrictEqual(first.tok, { 'claude-opus-5': tc(1000, 10, 20, 30) });
  })) p++; else f++;

  // ── surface label ──

  if (test('surface label: 85% claude-desktop → claude-desktop; 70/30 → mixed-surface', () => {
    assert.strictEqual(surfaceLabel(new Map([['claude-desktop', 85], ['sdk-cli', 15]])), 'claude-desktop');
    assert.strictEqual(surfaceLabel(new Map([['claude-desktop', 70], ['sdk-cli', 30]])), MIXED_SURFACE);
  })) p++; else f++;

  if (test('rate surfaces are billing classes: only sdk-cli is headless, the dashboard\'s own label is interactive', () => {
    assert.strictEqual(rateSurface('sdk-cli'), 'headless');
    // A dashboard session by ownership (scan.ts), but billed at the interactive
    // rate (anthropics/claude-code#97074) — headless would blend two rates.
    assert.strictEqual(rateSurface('claude-agents-dashboard'), 'interactive');
    assert.strictEqual(rateSurface('claude-desktop'), 'interactive');
    assert.strictEqual(rateSurface(''), 'interactive');
    assert.strictEqual(isInteractive('sdk-cli'), false);
    assert.strictEqual(isInteractive('claude-agents-dashboard'), true);
    assert.strictEqual(isInteractive('(none)'), true);
    assert.strictEqual(isInteractive(MIXED_SURFACE), false);
  })) p++; else f++;

  // ── modifiers ──

  if (test('modifiers: fast carrying 3M weighted beside standard carrying 1M → fast=75.0%', () => {
    const rows = modifierRows([
      rec({ ts: gateDay, speed: 'fast', tok: tc(3_000_000, 0, 0, 0) }),
      rec({ ts: gateDay, speed: 'standard', tok: tc(1_000_000, 0, 0, 0) })
    ], 'claude-opus-5');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(formatShares(rows[0].bySpeed), 'fast=75.0% standard=25.0%');
  })) p++; else f++;

  // ── gap ──

  if (test('gap mode: a record inherits the latest preceding user-line mode in its file; none before it → \'\'', () => {
    const root = tmp('ra-mode-');
    fs.mkdirSync(path.join(root, '-p'));
    const t0 = Date.now() - 3_600_000;
    fs.writeFileSync(path.join(root, '-p', 'sA.jsonl'), [
      line('claude-opus-5', t0 - 5_000, tc(1, 0, 0, 0), 'm-5'),
      modeLine(t0, 'auto'),
      line('claude-opus-5', t0 + 10_000, tc(2, 0, 0, 0), 'm10'),
      modeLine(t0 + 20_000, 'default'),
      line('claude-opus-5', t0 + 30_000, tc(3, 0, 0, 0), 'm30')
    ].join('\n') + '\n');
    const records = readRecords(walkTranscripts(root, 0)).sort((a, b) => a.ts - b.ts);
    assert.deepStrictEqual(records.map(r => [r.tok.in, r.permissionMode, r.session]),
      [[1, '', 'sA'], [2, 'auto', 'sA'], [3, 'default', 'sA']]);
  })) p++; else f++;

  if (test('gap mode: a nested file with no mode line inherits its parent session\'s; one with its own uses its own', () => {
    const root = tmp('ra-nested-');
    const proj = path.join(root, '-p');
    fs.mkdirSync(path.join(proj, 'sA', 'subagents'), { recursive: true });
    const t0 = Date.now() - 3_600_000;
    fs.writeFileSync(path.join(proj, 'sA.jsonl'), [modeLine(t0, 'auto'), modeLine(t0 + 20_000, 'acceptEdits')].join('\n') + '\n');
    fs.writeFileSync(path.join(proj, 'sA', 'subagents', 'agent-1.jsonl'),
      line('claude-opus-5', t0 + 10_000, tc(1, 0, 0, 0), 'n1') + '\n');
    fs.writeFileSync(path.join(proj, 'sA', 'subagents', 'agent-2.jsonl'),
      [modeLine(t0 + 5_000, 'plan'), line('claude-opus-5', t0 + 30_000, tc(2, 0, 0, 0), 'n2')].join('\n') + '\n');
    const records = readRecords(walkTranscripts(root, 0)).sort((a, b) => a.ts - b.ts);
    assert.deepStrictEqual(records.map(r => [r.tok.in, r.permissionMode, r.session, r.nested]),
      [[1, 'auto', 'sA', true], [2, 'plan', 'sA', true]]);
  })) p++; else f++;

  if (test('gap mode dominance: 900 auto / 100 default → auto; 700 / 300 → mixed; 850 \'\' / 150 auto → (none)', () => {
    const mode = (...rs: AuditRecord[]) => binCovariates(rs, covBin)!.mode;
    assert.strictEqual(mode(wrec(900, { permissionMode: 'auto' }), wrec(100, { permissionMode: 'default' })), 'auto');
    assert.strictEqual(mode(wrec(700, { permissionMode: 'auto' }), wrec(300, { permissionMode: 'default' })), 'mixed');
    assert.strictEqual(mode(wrec(850, { permissionMode: '' }), wrec(150, { permissionMode: 'auto' })), '(none)');
    assert.strictEqual(binCovariates([], covBin), null);
  })) p++; else f++;

  if (test('gap concurrency: top-level + nested of session A plus B → 2; three sessions → 3+', () => {
    const conc = (...rs: AuditRecord[]) => binCovariates(rs, covBin)!.concurrency;
    assert.strictEqual(conc(wrec(1, { session: 'A' }), wrec(1, { session: 'A', nested: true }), wrec(1, { session: 'B' })), '2');
    assert.strictEqual(conc(wrec(1, { session: 'A' }), wrec(1, { session: 'B' }), wrec(1, { session: 'C' })), '3+');
  })) p++; else f++;

  if (test('gap nestedShare: the nested part of the bin\'s weight, banded at a quarter and a half with each edge in the upper band', () => {
    const share = (...rs: AuditRecord[]) => binCovariates(rs, covBin)!.nestedShare;
    const nested = { nested: true };
    assert.strictEqual(share(wrec(1000)), '<25%');
    assert.strictEqual(share(wrec(249, nested), wrec(751)), '<25%');
    assert.strictEqual(share(wrec(250, nested), wrec(750)), '25-50%');
    assert.strictEqual(share(wrec(499, nested), wrec(501)), '25-50%');
    assert.strictEqual(share(wrec(500, nested), wrec(500)), '>=50%');
    // 100 output tokens weigh 500: half the weight, though 17% of the raw tokens.
    assert.strictEqual(share(rec({ tok: tc(0, 100, 0, 0), nested: true }), wrec(500)), '>=50%');
    assert.strictEqual(share(wrec(600, nested), wrec(200), wrec(200)), '>=50%', 'weight, not one record of three');
  })) p++; else f++;

  if (test('gap utilBand: from the first merged interval\'s sample — 96 then 97 → >=95; 94 then 96 → 80-94; 79 → <80', () => {
    const band = (utils: number[]) => {
      const ivs = utils.map((_, n) => iv(n * 10, n * 10 + 10));
      const bins = mergeBins(ivs, new Map(utils.map((u, n) => [n * 10 * MIN, u])));
      assert.strictEqual(bins.length, 1);
      return binCovariates([wrec(1)], bins[0])!.utilBand;
    };
    assert.strictEqual(band([96, 97]), '>=95');
    assert.strictEqual(band([94, 96]), '80-94', 'the first interval\'s sample, not the last');
    assert.strictEqual(band([94]), '80-94');
    assert.strictEqual(band([79]), '<80');
  })) p++; else f++;

  if (test('gap offbook: an unpriced line of a bin\'s session inside (fromT, toT] → errors; another session\'s → clean', () => {
    const marks = new Map([['A', [10 * 60_000]], ['B', [5 * 60_000]]]);
    assert.strictEqual(binCovariates([wrec(1, { session: 'A' })], covBin, marks)!.offbook, 'errors');
    assert.strictEqual(binCovariates([wrec(1, { session: 'C' })], covBin, marks)!.offbook, 'clean');
    assert.strictEqual(binCovariates([wrec(1, { session: 'A' })], { ...covBin, fromT: 10 * 60_000 }, marks)!.offbook, 'clean');
  })) p++; else f++;

  if (test('gap explainedShare: a covariate that explains the whole gap → exactly 1', () => {
    const share = explainedShare(levels(['a', 400e3, 1], ['b', 100e3, 1]), levels(['a', 200e3, 0.5], ['b', 400e3, 4]));
    assert.ok(share !== null && Math.abs(share - 1) < 1e-12, String(share));
  })) p++; else f++;

  if (test('gap explainedShare: a covariate with no effect → exactly 0', () => {
    const share = explainedShare(levels(['a', 400e3, 1], ['b', 400e3, 1]), levels(['a', 200e3, 1], ['b', 600e3, 3]));
    assert.ok(share !== null && Math.abs(share) < 1e-12, String(share));
  })) p++; else f++;

  if (test('gap explainedShare: covered headless weight 800k of 1150k (0.70) → null', () => {
    assert.strictEqual(explainedShare(levels(['a', 400e3, 1], ['b', 400e3, 1]),
      levels(['a', 200e3, 1], ['b', 600e3, 3], ['c', 350e3, 1])), null);
  })) p++; else f++;

  if (test('gap explainedShare: pooled 260k vs 220k (1.18x) → null', () => {
    assert.strictEqual(explainedShare(levels(['a', 260e3, 1]), levels(['a', 220e3, 1])), null);
  })) p++; else f++;

  if (test('gap verdict: 1.2x → artefact; mode 0.62 → named; best 0.41 → not on disk; all null → best none', () => {
    assert.strictEqual(gapVerdict(1.2, { mode: 0.9 }), 'artefact');
    assert.strictEqual(gapVerdict(1.8, { mode: 0.62, concurrency: 0.3 }), 'named: mode (0.62)');
    assert.strictEqual(gapVerdict(1.8, { mode: 0.41, utilBand: null }), 'not on disk (best: mode 0.41)');
    assert.strictEqual(gapVerdict(1.8, { mode: null, concurrency: null }), 'not on disk (best: none)');
    assert.ok(gapVerdict(null, { mode: 0.9 }).startsWith('insufficient data'));
  })) p++; else f++;

  if (test('gap (CLI): the same transcript under two --roots counts its record once', () => {
    const a = tmp('ra-rootA-'), b = tmp('ra-rootB-'), dir = tmp('ra-gapdir-');
    for (const r of [a, b]) {
      fs.mkdirSync(path.join(r, '-p'));
      fs.writeFileSync(path.join(r, '-p', 's1.jsonl'), line('claude-opus-5', Date.now() - 60_000, tc(5, 0, 0, 0), 'g1') + '\n');
    }
    const gap = (...roots: string[]) => {
      const res = runTsx([SCRIPT, 'gap', ...roots.flatMap(x => ['--root', x]), '--dir', dir], {
        cwd: REPO, encoding: 'utf8'
      });
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      const m = /(\d+) transcripts, (\d+) records/.exec(res.stdout);
      assert.ok(m, res.stdout);
      return { files: Number(m![1]), records: Number(m![2]), out: res.stdout };
    };
    const one = gap(a), two = gap(a, b);
    assert.strictEqual(one.records, 1);
    assert.strictEqual(two.files, 2, 'both roots are walked');
    assert.strictEqual(two.records, one.records);
    assert.ok(/verdict: /.test(two.out), two.out);
  })) p++; else f++;

  // `Number('7d')` is NaN, every `mtime < sinceMs` test against it is false,
  // and the ledger used to scan the whole history under a "NaN complete UTC
  // days" header, exit 0 — the bug #488 fixed in check-token-weights.ts only.
  const ledgerDays = (...days: string[]): { status: number; stdout: string; stderr: string } => {
    const root = tmp('ra-days-root-'), dir = tmp('ra-days-dir-');
    const r = runTsx([SCRIPT, 'ledger', '--root', root, '--dir', dir, '--days', ...days], {
      cwd: REPO, encoding: 'utf8'
    });
    return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };

  if (test('--days 7d is refused with exit 2, names the value, and prints no ledger header', () => {
    const { status, stdout, stderr } = ledgerDays('7d');
    assert.strictEqual(status, 2, stdout + stderr);
    assert.ok(stderr.includes('"7d"'), stderr);
    assert.ok(!stdout.includes('ledger —'), stdout);
  })) p++; else f++;

  if (test('--days 0, -3 and 1.5 are refused with exit 2', () => {
    for (const d of ['0', '-3', '1.5']) assert.strictEqual(ledgerDays(d).status, 2, `--days ${d}`);
  })) p++; else f++;

  if (test('--days followed by another flag is refused with exit 2 as "got nothing"', () => {
    const root = tmp('ra-days-root-'), dir = tmp('ra-days-dir-');
    const r = runTsx([SCRIPT, 'ledger', '--dir', dir, '--days', '--root', root], { cwd: REPO, encoding: 'utf8' });
    assert.strictEqual(r.status, 2, (r.stdout ?? '') + r.stderr);
    assert.ok(r.stderr.includes('got nothing'), r.stderr);
  })) p++; else f++;

  if (test('--days 7 still runs the ledger and exits 0', () => {
    const { status, stdout, stderr } = ledgerDays('7');
    assert.strictEqual(status, 0, stdout + stderr);
    assert.ok(stdout.includes('ledger — 7 complete UTC days'), stdout);
  })) p++; else f++;

  // ── the five reports, end to end over test/usage-fixture.ts's generated record ──

  const fx = writeUsageFixture({ days: 2.9, models: ['claude-opus-5', 'claude-fable-5'], transcripts: true });
  // What offbook counts and the rebuild never prices: an API error, a compaction boundary and the summary that follows it.
  const errTs = Date.now() - 60 * MIN;
  fs.appendFileSync(path.join(fx.root, '-tmp-usage-fixture', 'desk.jsonl'), [
    { type: 'assistant', timestamp: new Date(errTs).toISOString(), entrypoint: 'claude-desktop', sessionId: 'desk', isApiErrorMessage: true,
      message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'API Error: 529 overloaded' }] } },
    { type: 'system', subtype: 'compact_boundary', timestamp: new Date(errTs).toISOString(), entrypoint: 'claude-desktop', sessionId: 'desk',
      compactMetadata: { trigger: 'auto' } },
    { type: 'user', isCompactSummary: true, timestamp: new Date(errTs).toISOString(), entrypoint: 'claude-desktop', sessionId: 'desk',
      message: { role: 'user', content: 'summary' } }
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  const report = (...args: string[]): { status: number; out: string } => {
    const r = runTsx([SCRIPT, ...args, '--root', fx.root, '--dir', fx.dir, '--tz', 'UTC'], { cwd: REPO, encoding: 'utf8' });
    return { status: r.status ?? -1, out: (r.stdout ?? '') + (r.stderr ?? '') };
  };

  if (test('fixture: whatever the clock phase, no request line falls in a different UTC day from its ledger tick', () => {
    const midnight = Math.floor(Date.now() / DAY_MS) * DAY_MS;
    let checked = 0;
    for (let k = 0; k < 20; k++) {
      const probe = writeUsageFixture({ days: 0.05, models: ['claude-opus-5'], transcripts: true, now: midnight + k * 37_000 + 30 * MIN });
      const ticks = fs.readFileSync(path.join(probe.dir, LEDGER_FILE), 'utf8').trim().split('\n').map(l => JSON.parse(l).t as number);
      const stamps = fs.readdirSync(path.join(probe.root, '-tmp-usage-fixture'))
        .flatMap(name => fs.readFileSync(path.join(probe.root, '-tmp-usage-fixture', name), 'utf8').split('\n'))
        .filter(l => l.trim() !== '').map(l => JSON.parse(l)).filter(r => r.type === 'assistant').map(r => Date.parse(r.timestamp));
      for (const ts of stamps) {
        const tick = ticks.find(t => t >= ts)!;
        checked++;
        assert.strictEqual(Math.floor(ts / DAY_MS), Math.floor(tick / DAY_MS), `k=${k}: line ${new Date(ts).toISOString()} vs tick ${new Date(tick).toISOString()}`);
      }
    }
    assert.ok(checked > 1000, `only ${checked} request lines checked`);
  })) p++; else f++;

  if (test('report ledger: a ledger written from the same spend as the transcripts reconciles every day, exit 0', () => {
    const { status, out } = report('ledger', '--days', '7');
    assert.strictEqual(status, 0, out);
    assert.ok(/ claude-opus-5 .* 1\.000\n/.test(out), out);
    assert.ok(out.includes('OK — every row over the floor reconciles within ±5%.'), out);
  })) p++; else f++;

  if (test('report surfaces: desktop and headless bins land in the current window, and driftRow runs on both ledgers', () => {
    const { status, out } = report('surfaces');
    assert.strictEqual(status, 0, out);
    const current = out.slice(out.indexOf('  current window'));
    assert.ok(/\n {2}claude-desktop +\d+/.test(current) && /\n {2}sdk-cli +\d+/.test(current), out);
    assert.ok(/\n {2}real +baseline/.test(out) && /\n {2}rebuilt +baseline/.test(out), out);
    assert.ok(/claude-desktop +weekday|claude-desktop +weekend/.test(out), out);
  })) p++; else f++;

  if (test('report modifiers: one row per UTC day with the speed, tier and effort shares the records carry', () => {
    const { status, out } = report('modifiers', '--days', '7');
    assert.strictEqual(status, 0, out);
    assert.ok(out.includes('speed   standard=100.0%') && out.includes('tier    standard=100.0%') && out.includes('effort  high=100.0%'), out);
  })) p++; else f++;

  if (test('report offbook: per entrypoint, with the API error, the compaction and its summary counted', () => {
    const { status, out } = report('offbook', '--days', '7');
    assert.strictEqual(status, 0, out);
    assert.ok(/claude-desktop: 1 sessions, \d+ assistant lines, 1 without usage, 1 API errors/.test(out), out);
    assert.ok(out.includes('errors      API Error: 529 overloaded=1'), out);
    assert.ok(out.includes('compactions auto=1 (boundaries by trigger), 1 summaries'), out);
    assert.ok(/sdk-cli: 1 sessions, \d+ assistant lines, 0 without usage, 0 API errors/.test(out), out);
  })) p++; else f++;

  if (test('report gap: both sides priced at the same rate read 1.00x and every covariate table prints', () => {
    const { status, out } = report('gap');
    assert.strictEqual(status, 0, out);
    assert.ok(out.includes('ratio       1.00x'), out);
    assert.ok(out.includes('3.1 mode') && /\n {2}verdict: /.test(out), out);
  })) p++; else f++;

  // ── the reports' figures, over hand-made blocks (writeUsageBlocks) that end before today ──

  const OPUS = 'claude-opus-5', DESK = 'claude-desktop';
  const mid = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  const HOUR = 60 * MIN;
  /** `hh:mm` UTC on the latest `weekday` (0 = Sunday) strictly before today. */
  const on = (weekday: number, hhmm: string): number => {
    let day = mid - DAY_MS;
    while (new Date(day).getUTCDay() !== weekday) day -= DAY_MS;
    const [h, m] = hhmm.split(':').map(Number);
    return day + h * HOUR + m * MIN;
  };
  const SUN = 0, WED = 3, SAT = 6;
  /** One tick at 100,000 tokens a point, so every row it lands in reads 100k/1%. */
  const priced = (start: number, min: number, pts: number, entrypoint = DESK): UsageBlock =>
    ({ start, entrypoint, ticks: [{ min, pts, disk: { [OPUS]: pts * 100_000 } }] });
  const foreign = (start: number, pts: number): UsageBlock => ({ start, entrypoint: DESK, ticks: [{ pts }] });
  const reportOn = (sub: string, blocks: UsageFixture, tz: string): string => {
    const r = runTsx([SCRIPT, sub, '--root', blocks.root, '--dir', blocks.dir, '--tz', tz], { cwd: REPO, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    return r.stdout;
  };
  /** The part of `out` from `from` up to the next `to`; both must be there. */
  const between = (out: string, from: string, to: string): string => {
    const a = out.indexOf(from), b = out.indexOf(to, a);
    assert.ok(a !== -1 && b !== -1, `no "${from}" … "${to}" in:\n${out}`);
    return out.slice(a, b);
  };
  /** The section's rows whose label starts with `label`, cut at runs of two or more spaces, first `n` cells. */
  const cells = (section: string, label: RegExp, n: number): string[][] =>
    section.split('\n').map(l => l.trim()).filter(l => label.test(l)).map(l => l.split(/ {2,}/).slice(0, n));

  if (test('report surfaces: real reads the ledger and rebuilt the disk, each current window against its own baseline', () => {
    const day = (ago: number, disk: number, ledger: number): UsageBlock => ({
      start: mid - ago * DAY_MS + 12 * HOUR, entrypoint: DESK,
      ticks: Array.from({ length: 6 }, () => ({ pts: 1, disk: { [OPUS]: disk }, ledger: { [OPUS]: ledger } }))
    });
    const out = reportOn('surfaces', writeUsageBlocks([
      ...[4, 5, 6, 7, 8, 9, 10, 11].map(ago => day(ago, 100_000, 100_000)),
      ...[1, 2].map(ago => day(ago, 150_000, 110_000))
    ]), 'UTC');
    assert.match(out, /\n {2}real +baseline 100k\/1% {2}current 110k\/1% {2}pooled \+10\.0% {2}mix-adjusted - {2}verdict stable\n/);
    assert.match(out, /\n {2}rebuilt +baseline 100k\/1% {2}current 150k\/1% {2}pooled \+50\.0% {2}mix-adjusted \+50\.0% {2}verdict drift\n/);
    assert.deepStrictEqual(cells(between(out, '  baseline window', '  current window'), /^claude-/, 4), [[DESK, '16', '48.0', '100k']]);
    assert.deepStrictEqual(cells(between(out, '  current window', '  driftRow'), /^claude-/, 4), [[DESK, '4', '12.0', '150k']]);
  })) p++; else f++;

  if (test('report surfaces: a bin\'s period is the --tz wall clock at its end, 08:00 in the day and 20:00 in the night', () => {
    const blocks = writeUsageBlocks([
      priced(on(WED, '07:30'), 20, 3), priced(on(WED, '07:55'), 5, 5), priced(on(WED, '19:30'), 20, 7), priced(on(WED, '19:55'), 5, 10),
      priced(on(SAT, '12:00'), 10, 9), priced(on(SUN, '12:00'), 10, 11)
    ]);
    const periods = (tz: string): string[][] =>
      cells(between(reportOn('surfaces', blocks, tz), 'surface × period', `(${MIXED_SURFACE}`), /^claude-/, 5);
    assert.deepStrictEqual(periods('UTC'), [
      [DESK, 'weekday 08-20', '2', '12.0', '100k'], [DESK, 'weekday night', '2', '13.0', '100k'], [DESK, 'weekend', '2', '20.0', '100k']
    ]);
    // Nine hours on, both morning blocks end in the day and both evening ones before 08:00 on Thursday.
    assert.deepStrictEqual(periods('Asia/Tokyo'), [
      [DESK, 'weekday 08-20', '2', '8.0', '100k'], [DESK, 'weekday night', '2', '17.0', '100k'], [DESK, 'weekend', '2', '20.0', '100k']
    ]);
  })) p++; else f++;

  if (test('report gap: foreign spend by period in points, and the bins within 30 minutes of it by surface', () => {
    const out = reportOn('gap', writeUsageBlocks([
      foreign(on(WED, '03:00'), 1),
      priced(on(WED, '12:00'), 10, 6), // ends exactly 30 minutes before the next one
      foreign(on(WED, '12:40'), 4),
      priced(on(WED, '13:20'), 10, 5, 'sdk-cli'), // starts exactly 30 minutes after it
      priced(on(WED, '15:00'), 10, 3, 'sdk-cli'), priced(on(WED, '22:00'), 10, 2), priced(on(SAT, '12:00'), 10, 7)
    ]), 'UTC');
    const section = between(out, 'hypothesis 0, foreign spend', '3.1 mode');
    assert.deepStrictEqual(cells(section, /^week/, 4), [
      ['weekday 08-20', '18.0', '4.0', '22.2%'], ['weekday night', '3.0', '1.0', '33.3%'], ['weekend', '7.0', '0.0', '0.0%']
    ]);
    assert.deepStrictEqual(cells(section, /^(claude-|sdk-)/, 4), [[DESK, '3', '1', '33.3%'], ['sdk-cli', '2', '1', '50.0%']]);
    assert.ok(out.includes('ratio       1.00x') && out.includes('\n  verdict: artefact'), out);
  })) p++; else f++;

  if (test('report: no subcommand, or an unknown one, prints the usage line and exits 2', () => {
    for (const args of [[], ['nope']]) {
      const { status, out } = report(...args);
      assert.strictEqual(status, 2, out);
      assert.ok(out.includes('usage: tsx scripts/rates-audit.ts <ledger|surfaces|modifiers|offbook|gap>'), out);
    }
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
