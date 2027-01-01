/**
 * archived.test.ts — the desktop app's archived ("deleted") sessions, and the
 * two call sites that hide them: `scanSessions` and `listRecentProjects`.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { archivedSessionIds, appSessionsRoot, desktopAccountUuids, desktopClassifications, desktopLiveSessionIds, desktopStoreIds, desktopSweeps, resetArchivedCache, tasksStartedInApp, transcriptLookup, warmDesktopStore, desktopStoreReady } from '../../server/lib/archived.js';
import * as scan from '../../server/lib/scan.js';
import * as mgmt from '../../server/lib/management.js';
import { listReports } from '../../server/lib/analytics.js';
import { turnsDuring } from '../count-turns.js';
import { failReads } from '../fs-bytes.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

interface Record_ {
  /** Directory pair under the store root: install id / account id. */
  install?: string;
  account?: string;
  /** The app's own id — the `local_<uuid>.json` filename. */
  local: string;
  isArchived?: boolean;
  cliSessionId?: string | null;
  /** Raw body, for the malformed-JSON case. Overrides the fields above. */
  raw?: string;
  mtimeMs?: number;
}

/** Absolute path of one record inside a store root. */
function recordPath(root: string, r: Record_): string {
  return path.join(root, r.install || 'install-1', r.account || 'account-1', `local_${r.local}.json`);
}

/** Build a fake claude-code-sessions store. */
function makeStore(records: Record_[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-store-'));
  for (const r of records) writeRecord(root, r);
  return root;
}

/** Write (or rewrite) one record. */
function writeRecord(root: string, r: Record_): string {
  const full = recordPath(root, r);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const body = r.raw !== undefined ? r.raw : JSON.stringify({
    sessionId: `local_${r.local}`,
    ...(r.cliSessionId === null ? {} : { cliSessionId: r.cliSessionId ?? r.local }),
    isArchived: r.isArchived === true,
    name: 'a session'
  });
  fs.writeFileSync(full, body);
  if (r.mtimeMs) {
    const t = r.mtimeMs / 1000;
    fs.utimesSync(full, t, t);
  }
  return full;
}

/** Fake ~/.claude/projects root: one transcript per spec, each with a message. */
function makeProjectsRoot(specs: { dirName: string; id: string; cwd?: string; mtimeMs: number }[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-aroot-'));
  for (const s of specs) {
    const dir = path.join(root, s.dirName);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, s.id + '.jsonl');
    fs.writeFileSync(file, [
      { cwd: s.cwd || '/tmp/demo', gitBranch: 'main', version: '2.1.0', timestamp: '2026-08-01T09:00:00Z', type: 'user' },
      { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 1000 } } }
    ].map(r => JSON.stringify(r)).join('\n'));
    const t = s.mtimeMs / 1000;
    fs.utimesSync(file, t, t);
  }
  return root;
}

const CFG = { maxSessions: 5, activeWindowMin: 5, lookbackHours: 24 };
const NOW = Date.UTC(2026, 7, 1, 12, 0, 0);

export async function run(): Promise<number> {
  console.log('archived.test.ts');
  let ok = 0, n = 0;
  const t = (name: string, fn: () => void) => { n++; if (test(name, fn)) ok++; };
  const at = async (name: string, fn: () => Promise<void>) => {
    n++;
    try { await fn(); console.log('  ✓ ' + name); ok++; }
    catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); }
  };

  /* ------------------------------------------------------- archivedSessionIds */

  t('archived record → its cliSessionId is in the set', () => {
    const root = makeStore([{ local: 'u1', cliSessionId: 'sess-arch', isArchived: true }]);
    const ids = archivedSessionIds({ root });
    assert.deepEqual([...ids], ['sess-arch']);
  });

  t('unarchived record → not in the set', () => {
    const root = makeStore([
      { local: 'u1', cliSessionId: 'sess-live', isArchived: false },
      { local: 'u2', cliSessionId: 'sess-arch', isArchived: true }
    ]);
    const ids = archivedSessionIds({ root });
    assert.equal(ids.has('sess-live'), false);
    assert.equal(ids.has('sess-arch'), true);
  });

  t('archived record with no cliSessionId → ignored, no crash', () => {
    const root = makeStore([
      { local: 'u1', cliSessionId: null, isArchived: true },
      { local: 'u2', cliSessionId: 'sess-arch', isArchived: true }
    ]);
    assert.deepEqual([...archivedSessionIds({ root })], ['sess-arch']);
  });

  t('store root absent → empty set (fail open, hide nothing)', () => {
    const root = path.join(os.tmpdir(), 'cad-store-does-not-exist-' + Date.now());
    assert.deepEqual([...archivedSessionIds({ root })], []);
  });

  t('two account dirs under one install → records from both are read', () => {
    const root = makeStore([
      { install: 'i1', account: 'a1', local: 'u1', cliSessionId: 'sess-a', isArchived: true },
      { install: 'i1', account: 'a2', local: 'u2', cliSessionId: 'sess-b', isArchived: true }
    ]);
    assert.deepEqual([...archivedSessionIds({ root })].sort(), ['sess-a', 'sess-b']);
  });

  t('malformed record → skipped, the readable ones still returned', () => {
    const root = makeStore([
      { local: 'u1', raw: '{"isArchived": true, "cliSessionId": "sess-bad"' },
      { local: 'u2', cliSessionId: 'sess-arch', isArchived: true }
    ]);
    assert.deepEqual([...archivedSessionIds({ root })], ['sess-arch']);
  });

  t('non-record files in the store are ignored', () => {
    const root = makeStore([{ local: 'u1', cliSessionId: 'sess-arch', isArchived: true }]);
    fs.writeFileSync(path.join(root, 'install-1', 'account-1', 'other.json'), '{"isArchived":true,"cliSessionId":"nope"}');
    assert.deepEqual([...archivedSessionIds({ root })], ['sess-arch']);
  });

  t('archive flipped on with a bumped mtime → in the set on the next call', () => {
    const root = makeStore([{ local: 'u1', cliSessionId: 'sess-x', isArchived: false, mtimeMs: 1_000_000_000_000 }]);
    assert.deepEqual([...archivedSessionIds({ root })], []);
    writeRecord(root, { local: 'u1', cliSessionId: 'sess-x', isArchived: true, mtimeMs: 1_000_000_060_000 });
    assert.deepEqual([...archivedSessionIds({ root })], ['sess-x']);
  });

  t('unchanged mtime → record is not re-read (the cache is what makes the 3s poll affordable)', () => {
    const root = makeStore([{ local: 'u1', cliSessionId: 'sess-y', isArchived: false, mtimeMs: 1_000_000_000_000 }]);
    assert.deepEqual([...archivedSessionIds({ root })], []);
    // Same mtime, archived content: a re-read would find it, the cache must not.
    writeRecord(root, { local: 'u1', cliSessionId: 'sess-y', isArchived: true, mtimeMs: 1_000_000_000_000 });
    assert.deepEqual([...archivedSessionIds({ root })], [], 'cached verdict reused');
  });

  t('record deleted from the store → dropped from the set', () => {
    const root = makeStore([
      { local: 'u1', cliSessionId: 'sess-gone', isArchived: true },
      { local: 'u2', cliSessionId: 'sess-stay', isArchived: true }
    ]);
    assert.deepEqual([...archivedSessionIds({ root })].sort(), ['sess-gone', 'sess-stay']);
    fs.rmSync(recordPath(root, { local: 'u1' }));
    assert.deepEqual([...archivedSessionIds({ root })], ['sess-stay']);
  });

  t('appSessionsRoot: under the given home, macOS Application Support layout', () => {
    assert.equal(
      appSessionsRoot('/home/x'),
      path.join('/home/x', 'Library', 'Application Support', 'Claude', 'claude-code-sessions')
    );
  });

  /* --------------------------------------------------------------- scanSessions */

  t('scanSessions: archived id is excluded from the session list', () => {
    const root = makeProjectsRoot([
      { dirName: '-tmp-one', id: 'sess-arch', mtimeMs: NOW - 60_000 },
      { dirName: '-tmp-two', id: 'sess-live', mtimeMs: NOW - 120_000 }
    ]);
    const out = scan.scanSessions(CFG, { root, now: NOW, liveCwds: null, archivedIds: new Set(['sess-arch']) });
    assert.deepEqual(out.sessions.map(s => s.id), ['sess-live']);
    assert.equal(out.totals.shown, 1);
  });

  t('scanSessions: no archivedIds (or null) → nothing is hidden', () => {
    const specs = [
      { dirName: '-tmp-one', id: 'sess-arch', mtimeMs: NOW - 60_000 },
      { dirName: '-tmp-two', id: 'sess-live', mtimeMs: NOW - 120_000 }
    ];
    const bare = scan.scanSessions(CFG, { root: makeProjectsRoot(specs), now: NOW, liveCwds: null });
    assert.deepEqual(bare.sessions.map(s => s.id), ['sess-arch', 'sess-live']);
    const nulled = scan.scanSessions(CFG, { root: makeProjectsRoot(specs), now: NOW, liveCwds: null, archivedIds: null });
    assert.deepEqual(nulled.sessions.map(s => s.id), ['sess-arch', 'sess-live']);
  });

  t('scanSessions: an archived transcript does not consume a maxSessions slot', () => {
    const root = makeProjectsRoot([
      { dirName: '-tmp-a', id: 'sess-arch', mtimeMs: NOW - 10_000 },
      { dirName: '-tmp-b', id: 'sess-b', mtimeMs: NOW - 20_000 },
      { dirName: '-tmp-c', id: 'sess-c', mtimeMs: NOW - 30_000 }
    ]);
    const out = scan.scanSessions({ ...CFG, maxSessions: 2 }, { root, now: NOW, liveCwds: null, archivedIds: new Set(['sess-arch']) });
    assert.deepEqual(out.sessions.map(s => s.id), ['sess-b', 'sess-c']);
  });

  /* ---------------------------------------------------------- recent projects */

  // Real dirs: listRecentProjects drops a cwd that does not exist on disk (bug-21).
  const ONE = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-one-'));
  const TWO = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-two-'));

  t('listRecentProjects: a project whose only recent session is archived drops out', () => {
    const root = makeProjectsRoot([
      { dirName: '-tmp-one', id: 'sess-arch', cwd: ONE, mtimeMs: NOW - 60_000 },
      { dirName: '-tmp-two', id: 'sess-live', cwd: TWO, mtimeMs: NOW - 120_000 }
    ]);
    const refs = mgmt.listRecentProjects(CFG, { root, now: NOW, archivedIds: new Set(['sess-arch']) });
    assert.deepEqual(refs.map(r => r.dirName), ['-tmp-two']);
  });

  t('listRecentProjects: a project keeps its unarchived session as the newest', () => {
    const root = makeProjectsRoot([
      { dirName: '-tmp-one', id: 'sess-arch', cwd: ONE, mtimeMs: NOW - 60_000 },
      { dirName: '-tmp-one', id: 'sess-live', cwd: ONE, mtimeMs: NOW - 600_000 }
    ]);
    const refs = mgmt.listRecentProjects(CFG, { root, now: NOW, archivedIds: new Set(['sess-arch']) });
    assert.deepEqual(refs.map(r => r.dirName), ['-tmp-one']);
    assert.equal(refs[0].lastActiveMs, NOW - 600_000, 'the archived one no longer dates the project');
  });

  t('listRecentProjects: no archivedIds → unchanged behaviour', () => {
    const root = makeProjectsRoot([
      { dirName: '-tmp-one', id: 'sess-arch', cwd: ONE, mtimeMs: NOW - 60_000 },
      { dirName: '-tmp-two', id: 'sess-live', cwd: TWO, mtimeMs: NOW - 120_000 }
    ]);
    const refs = mgmt.listRecentProjects(CFG, { root, now: NOW });
    assert.deepEqual(refs.map(r => r.dirName).sort(), ['-tmp-one', '-tmp-two']);
  });

  /* ------------------------------------------------------------------ reports */

  await at('listReports still resolves a transcript whose session is archived', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-ahome-'));
    const projDir = path.join(home, '.claude', 'projects', '-tmp-demo');
    fs.mkdirSync(projDir, { recursive: true });
    const id = 'abc12345-0000-1111-2222-333344445555';
    fs.writeFileSync(path.join(projDir, `${id}.jsonl`), JSON.stringify({
      cwd: '/tmp/demo',
      timestamp: '2026-07-12T10:00:00.000Z',
      message: { role: 'assistant', model: 'claude-opus-4-8', usage: { input_tokens: 100 }, content: [{ type: 'text', text: 'hi' }] }
    }));
    fs.writeFileSync(
      path.join(home, '.claude', 'session-analytics-log.md'),
      `- 2026-07-12 [demo] abc12345: 100 billable (1.00k ctx), top cost Read. Lesson: archived is not forgotten.`
    );
    // The store says this session is archived; analytics must not care.
    archivedSessionIds({ root: makeStore([{ local: 'u1', cliSessionId: id, isArchived: true }]) });
    const reports = await listReports(5, { homeDir: home });
    assert.equal(reports.length, 1);
    assert.equal(reports[0].sessionId, id);
    assert.ok(reports[0].analysis, 'analysis still computed for an archived session');
  });

  /* ---------------------------------------------------- desktopLiveSessionIds */

  /** The decision-11 fixture: live, archived, flag absent, no id, malformed. */
  const liveFixture = (): string => makeStore([
    { local: 'u1', cliSessionId: 'a', isArchived: false },
    { local: 'u2', cliSessionId: 'b', isArchived: true },
    { local: 'u3', raw: JSON.stringify({ sessionId: 'local_u3', cliSessionId: 'c', name: 'no flag' }) },
    { local: 'u4', raw: JSON.stringify({ sessionId: 'local_u4', isArchived: false }) },
    { local: 'u5', raw: '{not json' }
  ]);

  t('desktopLiveSessionIds: live and flag-absent records count, archived / id-less / malformed do not', () => {
    resetArchivedCache();
    assert.deepEqual([...desktopLiveSessionIds({ root: liveFixture() })].sort(), ['a', 'c']);
  });

  t('desktopStoreIds: one sweep, the same two sets archivedSessionIds and desktopLiveSessionIds answer (#721)', () => {
    const root = liveFixture();
    resetArchivedCache();
    const both = desktopStoreIds({ root });
    assert.equal(desktopSweeps(), 1);
    assert.deepEqual([...both.archived].sort(), [...archivedSessionIds({ root })].sort());
    assert.deepEqual([...both.live].sort(), [...desktopLiveSessionIds({ root })].sort());
    assert.deepEqual([...both.archived], ['b']);
    assert.deepEqual([...both.live].sort(), ['a', 'c']);
  });

  t('desktopLiveSessionIds: a non-boolean isArchived is live (only true archives)', () => {
    resetArchivedCache();
    const root = makeStore([
      { local: 'u1', raw: JSON.stringify({ cliSessionId: 'str', isArchived: 'true' }) },
      { local: 'u2', raw: JSON.stringify({ cliSessionId: 'nul', isArchived: null }) },
      { local: 'u3', raw: JSON.stringify({ cliSessionId: 'empty', isArchived: false }).replace('"cliSessionId":"empty"', '"cliSessionId":""') }
    ]);
    assert.deepEqual([...desktopLiveSessionIds({ root })].sort(), ['nul', 'str']);
  });

  t('desktopLiveSessionIds: a prefix that shows isArchived:false next to a later true is still read in full', () => {
    resetArchivedCache();
    // The prefix fast path may only trust a live verdict it can see end to end; a record whose prefix carries both flags must be parsed.
    const root = makeStore([{ local: 'u1', raw: '{"cliSessionId":"x","isArchived":false,"nested":{"isArchived":true}}' }]);
    assert.deepEqual([...desktopLiveSessionIds({ root })], ['x']);
  });

  t('desktopLiveSessionIds: store root absent → empty set, no throw', () => {
    resetArchivedCache();
    const root = path.join(os.tmpdir(), 'cad-store-does-not-exist-' + Date.now());
    assert.deepEqual([...desktopLiveSessionIds({ root })], []);
  });

  t('desktopLiveSessionIds: rewriting a record as archived with a newer mtime drops its id', () => {
    resetArchivedCache();
    const root = makeStore([{ local: 'u1', cliSessionId: 'a', isArchived: false, mtimeMs: NOW - 60_000 }]);
    assert.deepEqual([...desktopLiveSessionIds({ root })], ['a']);
    writeRecord(root, { local: 'u1', cliSessionId: 'a', isArchived: true, mtimeMs: NOW });
    assert.deepEqual([...desktopLiveSessionIds({ root })], []);
    // mirror: back to live, newer again → the id returns
    writeRecord(root, { local: 'u1', cliSessionId: 'a', isArchived: false, mtimeMs: NOW + 60_000 });
    assert.deepEqual([...desktopLiveSessionIds({ root })], ['a']);
  });

  t('desktopLiveSessionIds and archivedSessionIds give the same answers in either call order', () => {
    resetArchivedCache();
    let root = liveFixture();
    assert.deepEqual([...desktopLiveSessionIds({ root })].sort(), ['a', 'c']);
    assert.deepEqual([...archivedSessionIds({ root })], ['b']);
    assert.deepEqual([...desktopLiveSessionIds({ root })].sort(), ['a', 'c']);
    resetArchivedCache();
    root = liveFixture();
    assert.deepEqual([...archivedSessionIds({ root })], ['b']);
    assert.deepEqual([...desktopLiveSessionIds({ root })].sort(), ['a', 'c']);
    assert.deepEqual([...archivedSessionIds({ root })], ['b']);
  });

  t('shared pass, archive first: desktopLiveSessionIds reuses the verdict archivedSessionIds already took (no re-read)', () => {
    resetArchivedCache();
    const root = makeStore([{ local: 'u1', cliSessionId: 'x', isArchived: false, mtimeMs: NOW }]);
    assert.deepEqual([...archivedSessionIds({ root })], []);
    // Same mtime, archived content: a re-read would drop 'x', the shared pass must not.
    writeRecord(root, { local: 'u1', cliSessionId: 'x', isArchived: true, mtimeMs: NOW });
    assert.deepEqual([...desktopLiveSessionIds({ root })], ['x']);
  });

  t('shared pass, live first: archivedSessionIds reuses the verdict desktopLiveSessionIds already took (no re-read)', () => {
    resetArchivedCache();
    const root = makeStore([{ local: 'u1', cliSessionId: 'y', isArchived: true, mtimeMs: NOW }]);
    assert.deepEqual([...desktopLiveSessionIds({ root })], []);
    writeRecord(root, { local: 'u1', cliSessionId: 'y', isArchived: false, mtimeMs: NOW });
    assert.deepEqual([...archivedSessionIds({ root })], ['y']);
  });

  t('a prefix-ambiguous record is judged by both readers from one parse, in either call order', () => {
    const raw = '{"cliSessionId":"x","isArchived":false,"nested":{"isArchived":true}}';
    resetArchivedCache();
    let root = makeStore([{ local: 'u1', raw }]);
    assert.deepEqual([...archivedSessionIds({ root })], []);
    assert.deepEqual([...desktopLiveSessionIds({ root })], ['x']);
    resetArchivedCache();
    root = makeStore([{ local: 'u1', raw }]);
    assert.deepEqual([...desktopLiveSessionIds({ root })], ['x']);
    assert.deepEqual([...archivedSessionIds({ root })], []);
  });

  await at('a prefix that holds two cliSessionIds is read in full: the record\'s own id counts, not the nested one, for the sweep and the warm alike', async () => {
    const bodies = [
      '{"isArchived":false,"nested":{"cliSessionId":"inner"},"cliSessionId":"own"}',
      '{"isArchived":false,"cliSessionId":"own","nested":{"cliSessionId":"inner"}}'
    ];
    for (const raw of bodies) {
      for (const warm of [false, true]) {
        resetArchivedCache();
        const root = makeStore([{ local: 'u1', raw }]);
        if (warm) await warmDesktopStore({ root });
        const how = `${raw}, ${warm ? 'warmed' : 'swept'}`;
        assert.deepEqual([...desktopLiveSessionIds({ root })], ['own'], how);
        assert.deepEqual([...archivedSessionIds({ root })], [], how);
      }
    }
  });

  /* ------------------------------------------------------- warmDesktopStore */

  await at('warmDesktopStore fills the shared cache: later reads answer from the warm verdicts', async () => {
    resetArchivedCache();
    const root = makeStore([
      { local: 'u1', cliSessionId: 'a', isArchived: false, mtimeMs: NOW },
      { local: 'u2', cliSessionId: 'b', isArchived: true, mtimeMs: NOW }
    ]);
    await warmDesktopStore({ root });
    // Swap the flags at the same mtimes: a re-read would swap the answers, the warm verdicts must not.
    writeRecord(root, { local: 'u1', cliSessionId: 'a', isArchived: true, mtimeMs: NOW });
    writeRecord(root, { local: 'u2', cliSessionId: 'b', isArchived: false, mtimeMs: NOW });
    assert.deepEqual([...archivedSessionIds({ root })], ['b']);
    assert.deepEqual([...desktopLiveSessionIds({ root })], ['a']);
  });

  await at('warmDesktopStore yields to the event loop between records', async () => {
    resetArchivedCache();
    const root = makeStore(Array.from({ length: 12 }, (_, i) => ({ local: `u${i}`, cliSessionId: `c${i}`, isArchived: i % 2 === 1 })));
    await warmDesktopStore({ root });
    // Every record is classified now, so the second pass opens none and its yields are its only waits.
    const turns = await turnsDuring(() => warmDesktopStore({ root }));
    assert.ok(turns >= 12, `12 records took ${turns} turns`);
  });

  await at('warmDesktopStore on an absent root resolves without throwing and leaves both readers empty', async () => {
    resetArchivedCache();
    const root = path.join(os.tmpdir(), 'cad-store-warm-absent-' + Date.now());
    await warmDesktopStore({ root });
    assert.deepEqual([...archivedSessionIds({ root })], []);
    assert.deepEqual([...desktopLiveSessionIds({ root })], []);
  });

  await at('a record changed after the warm (newer mtime) is still re-read', async () => {
    resetArchivedCache();
    const root = makeStore([{ local: 'u1', cliSessionId: 'w', isArchived: false, mtimeMs: NOW - 60_000 }]);
    await warmDesktopStore({ root });
    writeRecord(root, { local: 'u1', cliSessionId: 'w', isArchived: true, mtimeMs: NOW });
    assert.deepEqual([...archivedSessionIds({ root })], ['w']);
    assert.deepEqual([...desktopLiveSessionIds({ root })], []);
  });

  /* ----------------------------------------------- in-flight warm (#619) */

  await at('desktopStoreReady resolves at once when no warm runs', async () => {
    resetArchivedCache();
    let ran = false;
    setImmediate(() => { ran = true; });
    await desktopStoreReady();
    assert.equal(ran, false, 'an already-resolved promise settles before any setImmediate');
  });

  await at('two warmDesktopStore calls while one runs return the same promise', async () => {
    resetArchivedCache();
    const root = makeStore([
      { local: 'u1', cliSessionId: 'a', isArchived: false },
      { local: 'u2', cliSessionId: 'b', isArchived: true },
      { local: 'u3', cliSessionId: 'c', isArchived: false }
    ]);
    const a = warmDesktopStore({ root });
    const b = warmDesktopStore({ root });
    assert.strictEqual(a, b);
    await a;
  });

  await at('desktopStoreReady resolves only after the running warm', async () => {
    resetArchivedCache();
    const root = makeStore([
      { local: 'u1', cliSessionId: 'a', isArchived: false, mtimeMs: NOW },
      { local: 'u2', cliSessionId: 'b', isArchived: true, mtimeMs: NOW }
    ]);
    void warmDesktopStore({ root });
    await desktopStoreReady();
    // Same-mtime swap: only a finished warm's verdicts survive it (a sweep would read the swapped flags).
    writeRecord(root, { local: 'u1', cliSessionId: 'a', isArchived: true, mtimeMs: NOW });
    writeRecord(root, { local: 'u2', cliSessionId: 'b', isArchived: false, mtimeMs: NOW });
    assert.deepEqual([...archivedSessionIds({ root })], ['b']);
    assert.deepEqual([...desktopLiveSessionIds({ root })], ['a']);
  });

  await at('a warm after the previous one settled starts a new pass', async () => {
    resetArchivedCache();
    const root = makeStore([{ local: 'u1', cliSessionId: 'n', isArchived: false, mtimeMs: NOW - 60_000 }]);
    const first = warmDesktopStore({ root });
    await first;
    writeRecord(root, { local: 'u1', cliSessionId: 'n', isArchived: true, mtimeMs: NOW });
    const p = warmDesktopStore({ root });
    assert.notStrictEqual(p, first);
    await p;
    assert.deepEqual([...archivedSessionIds({ root })], ['n']);
  });

  t('desktopLiveSessionIds: a store root other than the one asked for does not leak in', () => {
    resetArchivedCache();
    const one = makeStore([{ local: 'u1', cliSessionId: 'one', isArchived: false }]);
    const two = makeStore([{ local: 'u1', cliSessionId: 'two', isArchived: false }]);
    assert.deepEqual([...desktopLiveSessionIds({ root: one })], ['one']);
    assert.deepEqual([...desktopLiveSessionIds({ root: two })], ['two']);
  });

  t('desktopLiveSessionIds: no options resolves HOME at call time', () => {
    resetArchivedCache();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-home-'));
    const store = appSessionsRoot(home);
    writeRecord(store, { local: 'u1', cliSessionId: 'homed', isArchived: false });
    const prev = process.env.HOME;
    process.env.HOME = home;
    try { assert.deepEqual([...desktopLiveSessionIds()], ['homed']); } finally { process.env.HOME = prev; }
  });

  const ACCOUNT_A = 'aaaaaaaa-0000-4000-8000-000000000001';
  const ACCOUNT_B = 'bbbbbbbb-0000-4000-8000-000000000002';

  t('every Claude* data folder is read, and each session is filed under the account its first path segment names', () => {
    resetArchivedCache();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-home-'));
    const support = path.join(home, 'Library', 'Application Support');
    writeRecord(path.join(support, 'Claude', 'claude-code-sessions'), { local: 'u1', install: ACCOUNT_A, account: 'org', cliSessionId: 'one' });
    writeRecord(path.join(support, 'Claude-Second', 'claude-code-sessions'), { local: 'u2', install: ACCOUNT_B, account: 'org', cliSessionId: 'two' });
    writeRecord(path.join(support, 'Claude-Second', 'claude-code-sessions'), { local: 'u3', install: ACCOUNT_B, account: 'org', cliSessionId: 'gone', isArchived: true });
    writeRecord(path.join(support, 'Claude-Second', 'claude-code-sessions'), { local: 'u4', install: 'not-an-account', account: 'org', cliSessionId: 'odd' });
    fs.mkdirSync(path.join(support, 'Claude-3p'));
    writeRecord(path.join(support, 'Other', 'claude-code-sessions'), { local: 'u5', install: ACCOUNT_B, account: 'org', cliSessionId: 'foreign' });
    const got = desktopStoreIds({ homeDir: home });
    assert.deepEqual([...got.live].sort(), ['odd', 'one', 'two']);
    assert.deepEqual([...got.archived], ['gone']);
    assert.deepEqual([...got.accounts].sort(), [['gone', ACCOUNT_B], ['one', ACCOUNT_A], ['two', ACCOUNT_B]]);
    assert.deepEqual(desktopAccountUuids({ homeDir: home }), [ACCOUNT_A, ACCOUNT_B]);
    assert.deepEqual([...archivedSessionIds({ homeDir: home })], ['gone']);
    assert.deepEqual([...desktopLiveSessionIds({ homeDir: home })].sort(), ['odd', 'one', 'two']);
  });

  t('one call sweeps once over all data folders, and an unchanged record is opened once', () => {
    resetArchivedCache();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-home-'));
    for (const dir of ['Claude', 'Claude-Second']) {
      writeRecord(path.join(home, 'Library', 'Application Support', dir, 'claude-code-sessions'), { local: dir, install: ACCOUNT_A, cliSessionId: dir });
    }
    desktopStoreIds({ homeDir: home });
    assert.equal(desktopSweeps(), 1);
    assert.equal(desktopClassifications(), 2);
    desktopStoreIds({ homeDir: home });
    assert.equal(desktopClassifications(), 2);
  });

  t('a session two data folders list counts for the one that still holds it open', () => {
    resetArchivedCache();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-home-'));
    const support = path.join(home, 'Library', 'Application Support');
    writeRecord(path.join(support, 'Claude', 'claude-code-sessions'), { local: 'u1', install: ACCOUNT_A, cliSessionId: 's', mtimeMs: 1000_000 });
    writeRecord(path.join(support, 'Claude-Second', 'claude-code-sessions'), { local: 'u2', install: ACCOUNT_B, cliSessionId: 's', isArchived: true, mtimeMs: 2000_000 });
    const got = desktopStoreIds({ homeDir: home });
    assert.equal(got.accounts.get('s'), ACCOUNT_A);
    assert.deepEqual([[...got.live], [...got.archived], [...archivedSessionIds({ homeDir: home })]], [['s'], [], []], 'archived in one folder does not hide it');
    writeRecord(path.join(support, 'Claude-Second', 'claude-code-sessions'), { local: 'u2', install: ACCOUNT_B, cliSessionId: 's', mtimeMs: 3000_000 });
    assert.equal(desktopStoreIds({ homeDir: home }).accounts.get('s'), ACCOUNT_B, 'both live: the newer record');
    writeRecord(path.join(support, 'Claude', 'claude-code-sessions'), { local: 'u1', install: ACCOUNT_A, cliSessionId: 's', mtimeMs: 4000_000 });
    assert.equal(desktopStoreIds({ homeDir: home }).accounts.get('s'), ACCOUNT_A, 'whichever folder it lies in');
  });

  await at('the warm classifies every data folder', async () => {
    resetArchivedCache();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-home-'));
    for (const dir of ['Claude', 'Claude-Second']) {
      writeRecord(path.join(home, 'Library', 'Application Support', dir, 'claude-code-sessions'), { local: dir, install: ACCOUNT_A, cliSessionId: dir });
    }
    await warmDesktopStore({ homeDir: home });
    assert.equal(desktopClassifications(), 2);
    desktopStoreIds({ homeDir: home });
    assert.equal(desktopClassifications(), 2, 'the poll after it opens nothing');
  });

  /* ----------------------------------------------------------- transcriptLookup */

  t('transcriptLookup: a live record, an archived one, one with no CLI run, an unknown id', () => {
    resetArchivedCache();
    const root = makeStore([
      { local: 'u1', cliSessionId: 'sess-live' }, { local: 'u2', cliSessionId: 'sess-arch', isArchived: true }, { local: 'u3', cliSessionId: null }
    ]);
    const find = transcriptLookup({ root });
    assert.deepEqual(['local_u1', 'local_u2', 'local_u3', 'local_u9', 'u1', '', '../local_u1'].map(id => find(id)),
      ['sess-live', 'sess-arch', null, null, null, null, null]);
    assert.equal(desktopSweeps(), 1, 'five ids it does not know cost one look');
  });

  t('transcriptLookup: no store at all', () => {
    resetArchivedCache();
    assert.equal(transcriptLookup({ root: path.join(os.tmpdir(), 'cad-no-such-store') })('local_u1'), null);
    assert.equal(transcriptLookup({ homeDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cad-home-')) })('local_u1'), null);
  });

  t('transcriptLookup reads no record the verdicts have read, and lists the store only for an id it lacks, when it may', () => {
    resetArchivedCache();
    const root = makeStore([{ local: 'u1', cliSessionId: 'sess-live' }, { local: 'u2', cliSessionId: 'sess-arch', isArchived: true }]);
    desktopStoreIds({ root });
    const first = transcriptLookup({ root });
    assert.equal(first('local_u1'), 'sess-live');
    assert.equal(first('local_u2', false), 'sess-arch');
    assert.deepEqual([desktopClassifications(), desktopSweeps()], [2, 1]);
    writeRecord(root, { local: 'u3', cliSessionId: 'sess-new' });
    assert.equal(first('local_u3', false), null);
    assert.deepEqual([desktopClassifications(), desktopSweeps()], [2, 1], 'held answers only');
    assert.equal(first('local_u3'), 'sess-new', 'a session started since the last look');
    assert.deepEqual([desktopClassifications(), desktopSweeps()], [3, 2]);
    writeRecord(root, { local: 'u4', cliSessionId: 'sess-later' });
    assert.equal(first('local_u4'), null, 'it has looked');
    assert.equal(transcriptLookup({ root })('local_u4'), 'sess-later', 'the next one looks again');
  });

  /* ----------------------------------------------------------- tasksStartedInApp */

  const TASK = 'task_1a2b3c4d';
  const spawned = (local: string, spawnedFrom: unknown, mtimeMs?: number, createdAt: unknown = 5000): Record_ =>
    ({ local, mtimeMs, raw: JSON.stringify({ sessionId: `local_${local}`, createdAt, tools: 'x'.repeat(20_000), spawnedFrom }) });
  /** The records `fn` opens, however it opens them. */
  const opening = async <T>(fn: () => Promise<T>): Promise<{ result: T; opened: string[] }> => {
    const opened: string[] = [];
    const watch = failReads(p => { if (path.basename(p).startsWith('local_')) opened.push(path.basename(p, '.json')); return false; });
    try { return { result: await fn(), opened: opened.sort() }; } finally { watch.restore(); }
  };

  await at('tasksStartedInApp: the task, the app’s session and when it was made, in every data folder’s accounts', async () => {
    resetArchivedCache();
    const root = makeStore([
      spawned('u1', { sessionId: 'local_p', taskId: TASK, title: 't' }), { ...spawned('u2', { taskId: 'task_5e6f7a8b' }, undefined, 'x'), install: 'install-2' },
      { local: 'u3' }
    ]);
    assert.deepEqual(await tasksStartedInApp(0, { root }), new Map([
      [TASK, { localId: 'local_u1', createdAtMs: 5000 }], ['task_5e6f7a8b', { localId: 'local_u2', createdAtMs: null }]
    ]));
    assert.deepEqual(await tasksStartedInApp(0, { root: path.join(root, 'none') }), new Map());
    assert.equal(desktopSweeps(), 0);
  });

  await at('tasksStartedInApp: a record that says nothing usable says nothing', async () => {
    resetArchivedCache();
    const odd = [null, 'task', [TASK], {}, { taskId: null }, { taskId: 7 }, { taskId: '' }];
    const root = makeStore([
      ...odd.map((from, i) => spawned(`o${i}`, from)), { local: 'bad', raw: `{"spawnedFrom":{"taskId":"${TASK}"` }, { local: 'nul', raw: 'null' },
      { local: 'txt', raw: '"spawnedFrom"' }, { local: 'empty', raw: '' }
    ]);
    assert.deepEqual(await tasksStartedInApp(0, { root }), new Map());
  });

  await at('tasksStartedInApp opens only records touched since then, and each again only when it changed and had no task', async () => {
    resetArchivedCache();
    const root = makeStore([spawned('old', { taskId: 'task_00000001' }, 9_999), spawned('on', { taskId: TASK }, 10_000), { local: 'plain', mtimeMs: 11_000 }]);
    const ask = () => opening(async () => [...(await tasksStartedInApp(10_000, { root })).keys()]);
    assert.deepEqual(await ask(), { result: [TASK], opened: ['local_on', 'local_plain'] });
    assert.deepEqual(await ask(), { result: [TASK], opened: [] });
    writeRecord(root, spawned('on', { taskId: TASK }, 12_000));
    writeRecord(root, spawned('plain', { taskId: 'task_00000002' }, 12_000));
    assert.deepEqual(await ask(), { result: [TASK, 'task_00000002'], opened: ['local_plain'] });
  });

  await at('tasksStartedInApp lets the server work between records', async () => {
    resetArchivedCache();
    const root = makeStore(Array.from({ length: 30 }, (_, i) => spawned(`r${i}`, { taskId: `task_${String(i).padStart(8, '0')}` })));
    assert.equal((await tasksStartedInApp(0, { root })).size, 30);
    const turns = await turnsDuring(() => tasksStartedInApp(0, { root }));
    assert.ok(turns >= 30, `${turns} turns for 30 records it had read before`);
  });

  console.log(`  ${ok}/${n} passed`);
  return n - ok;
}
