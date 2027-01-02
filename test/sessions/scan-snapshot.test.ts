/**
 * `scanSnapshot` is the scan half of `GET /api/sessions`, lifted out so the hub's sessions widget reads the same rows the board does (hub-widgets spec §4).
 * The first case pins the route's shape across the extraction — it was written and run green against the code before `scanSnapshot` existed.
 */

import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';

import { hangDrive } from '../hung-drive.js';
import { PROJECT_DIR, testAsync, userRecord, withServer, type Harness } from '../api-harness.js';
import { endSubagent, parkedParent, plantSubagents } from '../parked-parent.js';
import { appSessionsRoot, desktopSweeps, resetArchivedCache, warmDesktopStore } from '../../server/lib/archived.js';
import { resetTaskCache, taskCacheStats } from '../../server/lib/tasks.js';
import { POLL_LISTING_MAX_AGE_MS, resetProcProbeCache, scanSnapshot, sessionStatus, warmDefaultSessionTasks } from '../../server/lib/scan-snapshot.js';
import { _agentsCacheSize, _resetAgentsCache } from '../../server/lib/agents-cache.js';
import { listingWalkStats, resetListingCache } from '../../server/lib/transcript-listing.js';
import { scanCandidates, scanSessions, setProbeExec, subagentCheckStats, warmScanCandidates, type ProbeExec } from '../../server/lib/scan.js';
import { originCacheStats, resetOriginCache, resetTranscriptMemo, setWarmSliceMs, transcriptMemoStats } from '../../server/lib/transcript.js';
import { markHandOverFailed, resetHandOvers } from '../../server/lib/handover.js';
import { getPending, pendingSessionIds, register as registerQuestion } from '../../server/lib/pending.js';
import { getPendingPlan, planSessionIds, register as registerPlan } from '../../server/lib/plans.js';
import { register as registerMessage } from '../../server/lib/messages.js';
import { notifyPermission, resetPermissions } from '../../server/lib/permissions.js';
import { launch, resetLaunches, setSpawner, stopSession } from '../../server/lib/spawn.js';
import type { Config } from '../../server/lib/config.js';
import type { SessionsResponse } from '../../shared/types.js';

const ENV = 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n';
// The probe on, for the cases that count its children; every exec is a stub, so none depends on what is running.
const PROBE_ENV = 'SHOW_USAGE=false\n';
const KEYS = ['activeWindowMin', 'generatedAt', 'launching', 'maxSessions', 'projects', 'runningClaudeProcs', 'sessions', 'totals'];

/** What `launch` touches of a child. `kill` only records, so stopping one that is still launching signals no process. */
class FakeChild extends EventEmitter {
  stdin = Object.assign(new EventEmitter(), { write: (): boolean => true, end: (): void => undefined });
  stderr = new EventEmitter();
  pid = 4242;
  exitCode: number | null = null;
  signalCode: string | null = null;
  killSignals: string[] = [];
  kill(signal = 'SIGTERM'): boolean { this.killSignals.push(signal); return true; }
  unref(): this { return this; }
}

/** The stores `withServer` leaves alone: permission waits, launches with their stop marks, and the desktop-store cache. */
function resetInjected(): void {
  resetPermissions();
  resetLaunches();
  setSpawner(null);
  resetArchivedCache();
}

/** `fn` in a server whose injected stores start empty and are emptied again, whatever the case does. */
async function withInjected(fn: Parameters<typeof withServer>[1], env = ENV): Promise<void> {
  await withServer(env, async h => {
    resetInjected();
    try { await fn(h); } finally { resetInjected(); }
  });
}

/** `sessionStatus` of each id, keyed by it. */
async function statusesOf(cfg: Config, ids: string[]): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const id of ids) out[id] = await sessionStatus(cfg, id);
  return out;
}

export async function run(): Promise<number> {
  console.log('\n=== scanSnapshot (lib/scan-snapshot.ts) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  check(await testAsync('GET /api/sessions keeps its top-level keys and its one planted row', async () => {
    await withServer(ENV, async h => {
      h.plant('snap-1');
      const reply = await h.req('/api/sessions');
      assert.equal(reply.status, 200);
      assert.deepStrictEqual(Object.keys(reply.json ?? {}).sort(), KEYS);
      assert.equal((reply.json?.sessions as unknown[]).length, 1);
    });
  }));

  check(await testAsync('scanSnapshot returns the same row ids GET /api/sessions serves', async () => {
    await withServer(ENV, async h => {
      h.plant('snap-1');
      h.plant('snap-2');
      const served = (await h.req('/api/sessions')).json as unknown as SessionsResponse;
      const ids = (await scanSnapshot(h.cfg)).sessions.map(s => s.id);
      assert.equal(ids.length, 2);
      assert.deepStrictEqual(ids, served.sessions.map(s => s.id));
    });
  }));

  check(await testAsync('scanSnapshot passes the failed hand-overs through, so a dashboard row carries handOverFailed', async () => {
    await withServer(ENV, async h => {
      h.plant('hf-1', [{ ...(userRecord('hf-u1', 'hello', '/x/alpha') as object), entrypoint: 'sdk-cli' }]);
      h.plant('hf-2', [{ ...(userRecord('hf-u2', 'hello', '/x/beta') as object), entrypoint: 'sdk-cli' }]);
      markHandOverFailed('hf-1');
      try {
        const rows = (await scanSnapshot(h.cfg)).sessions;
        assert.equal(rows.find(s => s.id === 'hf-1')?.handOverFailed, true);
        assert.equal('handOverFailed' in rows.find(s => s.id === 'hf-2')!, false);
      } finally { resetHandOvers(); }
    });
  }));

  check(await testAsync('with a second account every row and the row-by-id route name the account; with one, neither has the field', async () => {
    await withServer(ENV, async h => {
      const A = 'aaaaaaaa-0000-4000-8000-000000000001', B = 'bbbbbbbb-0000-4000-8000-000000000002';
      const signIn = (file: string, uuid: string): void => fs.writeFileSync(file, JSON.stringify({ oauthAccount: { accountUuid: uuid } }));
      signIn(path.join(h.home, '.claude.json'), A);
      h.plant('acc-1', [{ type: 'session-owner', accountUuid: B }, userRecord('u1', 'hello', '/x/alpha')]);
      const row = async (): Promise<Record<string, unknown>> => (await h.req('/api/sessions/acc-1/row')).json as Record<string, unknown>;
      assert.equal('accountUuid' in (await scanSnapshot(h.cfg)).sessions[0]!, false);
      assert.equal('accountUuid' in await row(), false);
      fs.mkdirSync(path.join(h.home, '.claude-b'));
      signIn(path.join(h.home, '.claude-b', '.claude.json'), B);
      assert.equal((await scanSnapshot(h.cfg)).sessions[0]!.accountUuid, B);
      assert.equal((await row()).accountUuid, B);
    });
  }));

  const A = 'aaaaaaaa-0000-4000-8000-000000000001', B = 'bbbbbbbb-0000-4000-8000-000000000002';
  const signedIn = (home: string, dir: string, uuid: string): void => {
    fs.mkdirSync(path.join(home, dir), { recursive: true });
    fs.writeFileSync(path.join(home, dir === '.claude' ? '' : dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: uuid } }));
  };
  const owned = (id: string, uuid: string): unknown[] => [{ type: 'session-owner', accountUuid: uuid }, userRecord(`${id}-u1`, 'hello', '/x/alpha')];

  check(await testAsync('an account filter keeps that account\'s rows; one this machine does not list, or with one account, filters nothing', async () => {
    await withServer(ENV, async h => {
      signedIn(h.home, '.claude', A);
      h.plant('acc-a', owned('acc-a', A));
      h.plant('acc-b', owned('acc-b', B));
      const ids = async (account: string | null): Promise<string[]> => (await scanSnapshot(h.cfg, { account })).sessions.map(s => s.id).sort();
      assert.deepStrictEqual(await ids(A), ['acc-a', 'acc-b'], 'one account known');
      assert.ok((await scanSnapshot(h.cfg, { account: A })).sessions.every(s => !('accountUuid' in s)));
      signedIn(h.home, '.claude-b', B);
      assert.deepStrictEqual(await ids(B), ['acc-b']);
      assert.deepStrictEqual(await ids(A), ['acc-a']);
      assert.deepStrictEqual(await ids('cccccccc-0000-4000-8000-000000000003'), ['acc-a', 'acc-b']);
      assert.deepStrictEqual(await ids(null), ['acc-a', 'acc-b']);
      const served = (await h.req(`/api/sessions?account=${B}`)).json as unknown as SessionsResponse;
      assert.deepStrictEqual(served.sessions.map(s => s.id), ['acc-b']);
    });
  }));

  check(await testAsync('a cold poll for one account parses every tail it asks for in the warm, past the pool too', async () => {
    await withServer(ENV, async h => {
      signedIn(h.home, '.claude', A);
      signedIn(h.home, '.claude-b', B);
      const now = Date.now() / 1000;
      ['wa-1', 'wa-2', 'wa-3', 'wa-4', 'wb-1'].forEach((id, i) => {
        const file = h.plant(id, owned(id, id.startsWith('wa') ? A : B));
        fs.utimesSync(file, now - i * 60, now - i * 60);
      });
      resetOriginCache();
      resetTranscriptMemo();
      const rows = (await scanSnapshot({ ...h.cfg, maxSessions: 1 }, { account: B })).sessions;
      assert.deepStrictEqual(rows.map(s => s.id), ['wb-1']);
      const tails = transcriptMemoStats();
      assert.ok(tails.scans >= 5, 'every newer tail had to be asked for its account');
      assert.equal(tails.warmScans, tails.scans, 'a tail was parsed by the synchronous scan');
    });
  }));

  check(await testAsync('GET /api/sessions?project= serves only that project, and still lists every project', async () => {
    await withServer(ENV, async h => {
      h.plant('p-a', [userRecord('a-u1', 'hello', '/x/alpha')]);
      h.plant('p-b', [userRecord('b-u1', 'hello', '/x/beta')]);
      const all = (await h.req('/api/sessions')).json as unknown as SessionsResponse;
      assert.deepStrictEqual(all.sessions.map(s => s.project).sort(), ['alpha', 'beta']);
      const one = (await h.req('/api/sessions?project=beta')).json as unknown as SessionsResponse;
      assert.deepStrictEqual(one.sessions.map(s => s.id), ['p-b']);
      assert.deepStrictEqual(one.projects, ['alpha', 'beta']);
    });
  }));

  check(await testAsync('held waits on two sessions whose transcripts moved on are both swept, and neither row is flagged', async () => {
    await withServer(ENV, async h => {
      const later = new Date(Date.now() + 60_000).toISOString();
      const moved = (id: string, cwd: string) => [{ ...(userRecord(`${id}-u1`, 'hello', cwd) as object), timestamp: later }];
      h.plant('held-q', moved('held-q', '/x/alpha'));
      h.plant('held-p', moved('held-p', '/x/beta'));
      registerQuestion('held-q', [], 60_000, () => {});
      registerPlan('held-p', 'plan', 60_000, () => {});
      const snap = await scanSnapshot(h.cfg);
      assert.equal(pendingSessionIds().size, 0);
      assert.equal(planSessionIds().size, 0);
      const rows = snap.sessions.filter(s => s.id === 'held-q' || s.id === 'held-p');
      assert.equal(rows.length, 2);
      for (const r of rows) {
        assert.equal(r.remoteQuestion, false, r.id);
        assert.equal(r.remotePlan, false, r.id);
      }
    });
  }));

  for (const [kind, hold, held] of [
    ['question', (id: string) => registerQuestion(id, [], 60_000, () => {}), pendingSessionIds],
    ['plan', (id: string) => registerPlan(id, 'plan', 60_000, () => {}), planSessionIds],
  ] as const) {
    check(await testAsync(`a held ${kind} outside the row limit: the warm has read its cold transcript before the sweep reads it, and one poll dismisses it`, async () => {
      await withServer(ENV, async h => {
        const now = Date.now();
        // Each file is as old as its message: `far` spoke after the wait is registered below, and the four others later still.
        const spoke = (id: string, ms: number): void => {
          const file = h.plant(id, [{ ...(userRecord(`${id}-u1`, 'hello', '/x/alpha') as object), timestamp: new Date(ms).toISOString() }]);
          fs.utimesSync(file, ms / 1000, ms / 1000);
        };
        for (let i = 0; i < 4; i++) spoke(`near-${i}`, now + 120_000 - i * 1000);
        spoke('far', now + 60_000);
        const cfg = { ...h.cfg, maxSessions: 1 };
        /** The tails one cold poll parses: in all, and in the warms. */
        const poll = async (): Promise<number[]> => {
          resetTranscriptMemo();
          assert.ok(!(await scanSnapshot(cfg)).sessions.some(s => s.id === 'far'), 'the session is meant to be outside the limit');
          const { scans, warmScans } = transcriptMemoStats();
          return [scans, warmScans];
        };
        const [bare] = await poll();
        assert.deepStrictEqual(await poll(), [bare, bare], 'with nothing held the sweep reads nothing');
        hold('far');
        assert.deepStrictEqual(await poll(), [bare! + 1, bare! + 1], 'the held file is read once more, and by the warm');
        assert.equal(held().size, 0);
      });
    }));
  }

  check(await testAsync('a message older than the wait keeps a held question and plan: neither is settled, and both rows are flagged', async () => {
    await withServer(ENV, async h => {
      h.plant('kept-q');
      h.plant('kept-p');
      const settled: unknown[] = [];
      registerQuestion('kept-q', [], 60_000, r => { settled.push(r); });
      registerPlan('kept-p', 'plan', 60_000, r => { settled.push(r); });
      const { sessions } = await scanSnapshot(h.cfg);
      assert.deepStrictEqual([...pendingSessionIds()], ['kept-q']);
      assert.deepStrictEqual([...planSessionIds()], ['kept-p']);
      assert.deepStrictEqual(settled, []);
      const q = sessions.find(s => s.id === 'kept-q')!, p = sessions.find(s => s.id === 'kept-p')!;
      assert.deepStrictEqual([q.remoteQuestion, q.status], [true, 'question']);
      assert.deepStrictEqual([p.remotePlan, p.status], [true, 'question']);
    });
  }));

  check(await testAsync('a message stamped exactly at askedAt keeps the wait; one 1 ms later releases it', async () => {
    await withServer(ENV, async h => {
      for (const id of ['q-same', 'q-later']) registerQuestion(id, [], 60_000, () => {});
      for (const id of ['p-same', 'p-later']) registerPlan(id, 'plan', 60_000, () => {});
      const plantAt = (id: string, askedAt: string, offsetMs: number): void => {
        const timestamp = new Date(Date.parse(askedAt) + offsetMs).toISOString();
        h.plant(id, [{ ...(userRecord(`${id}-u1`, 'hello', '/x/alpha') as object), timestamp }]);
      };
      plantAt('q-same', getPending('q-same')!.askedAt, 0);
      plantAt('q-later', getPending('q-later')!.askedAt, 1);
      plantAt('p-same', getPendingPlan('p-same')!.askedAt, 0);
      plantAt('p-later', getPendingPlan('p-later')!.askedAt, 1);
      await scanSnapshot(h.cfg);
      assert.deepStrictEqual([...pendingSessionIds()], ['q-same']);
      assert.deepStrictEqual([...planSessionIds()], ['p-same']);
    });
  }));

  check(await testAsync('no message time keeps the wait: an unstamped transcript, and a session with no transcript', async () => {
    await withServer(ENV, async h => {
      // JSON.stringify drops an undefined key, so the planted record has no timestamp at all.
      h.plant('no-stamp', [{ ...(userRecord('no-stamp-u1', 'hello', '/x/alpha') as object), timestamp: undefined }]);
      registerQuestion('no-stamp', [], 60_000, () => {});
      registerPlan('no-file', 'plan', 60_000, () => {});
      await scanSnapshot(h.cfg);
      assert.deepStrictEqual([...pendingSessionIds()], ['no-stamp']);
      assert.deepStrictEqual([...planSessionIds()], ['no-file']);
    });
  }));

  check(await testAsync('each of the four waits flags its own row and turns it to question, in scanSnapshot and in sessionStatus', async () => {
    await withInjected(async h => {
      const ids = ['w-q', 'w-p', 'w-m', 'w-a', 'w-none'];
      for (const id of ids) h.plant(id);
      registerQuestion('w-q', [], 60_000, () => {});
      registerPlan('w-p', 'plan', 60_000, () => {});
      registerMessage('w-m', 60_000, () => {});
      notifyPermission('w-a');
      const { sessions } = await scanSnapshot(h.cfg);
      const rows = Object.fromEntries(sessions.map(s => [s.id, [s.remoteQuestion, s.remotePlan, s.remoteReply, s.permissionWait, s.status]]));
      assert.deepStrictEqual(rows, {
        'w-q': [true, false, false, false, 'question'],
        'w-p': [false, true, false, false, 'question'],
        'w-m': [false, false, true, false, 'question'],
        'w-a': [false, false, false, true, 'question'],
        'w-none': [false, false, false, false, 'incomplete']
      });
      assert.deepStrictEqual(await statusesOf(h.cfg, ids), {
        'w-q': 'question', 'w-p': 'question', 'w-m': 'question', 'w-a': 'question', 'w-none': 'incomplete'
      });
    });
  }));

  check(await testAsync('a session stopped here mid-turn reads idle, and one beside it working, in scanSnapshot and in sessionStatus', async () => {
    await withInjected(async h => {
      const child = new FakeChild();
      setSpawner(() => child as unknown as ChildProcess);
      const stopped = launch(h.cfg, { dirName: PROJECT_DIR, name: 'alpha', path: h.home, lastActiveMs: 0 }, { prompt: 'go', permissionMode: 'plan' });
      const timestamp = new Date(Date.now() - 1000).toISOString();
      for (const id of [stopped, 'other']) h.plant(id, [{ ...(userRecord(`${id}-u1`, 'hello', h.home) as object), timestamp }]);
      assert.equal(stopSession(stopped), 'stopped');
      assert.deepStrictEqual(child.killSignals, ['SIGTERM']);
      const { sessions } = await scanSnapshot(h.cfg);
      assert.deepStrictEqual(Object.fromEntries(sessions.map(s => [s.id, s.status])), { [stopped]: 'idle', other: 'working' });
      assert.deepStrictEqual(await statusesOf(h.cfg, [stopped, 'other', 'no-file']), { [stopped]: 'idle', other: 'working', 'no-file': null });
    });
  }));

  check(await testAsync('the desktop app\'s store marks the row it holds live, hides the one it archived, and leaves any other unmarked', async () => {
    await withInjected(async h => {
      for (const id of ['d-live', 'd-none', 'd-archived']) h.plant(id);
      const dir = path.join(appSessionsRoot(h.home), 'install-1', 'account-1');
      fs.mkdirSync(dir, { recursive: true });
      for (const [id, isArchived] of [['d-live', false], ['d-archived', true]] as const) {
        fs.writeFileSync(path.join(dir, `local_${id}.json`), JSON.stringify({ sessionId: `local_${id}`, cliSessionId: id, isArchived }));
      }
      const { sessions } = await scanSnapshot(h.cfg);
      assert.deepStrictEqual(sessions.map(s => s.id).sort(), ['d-live', 'd-none']);
      assert.equal(sessions.find(s => s.id === 'd-live')!.desktopOwned, true);
      assert.equal('desktopOwned' in sessions.find(s => s.id === 'd-none')!, false);
    });
  }));

  check(await testAsync('snapshots inside POLL_LISTING_MAX_AGE_MS share one walk; the first past it walks again', async () => {
    await withServer(ENV, async h => {
      let clock = Date.now();
      resetProcProbeCache(() => clock);
      resetListingCache();
      try {
        h.plant('walk-1');
        assert.deepStrictEqual((await scanSnapshot(h.cfg)).sessions.map(s => s.id), ['walk-1']);
        h.plant('walk-2');
        assert.deepStrictEqual((await scanSnapshot(h.cfg)).sessions.map(s => s.id), ['walk-1'], 'same instant: the held listing is served');
        clock += POLL_LISTING_MAX_AGE_MS + 1;
        assert.deepStrictEqual((await scanSnapshot(h.cfg)).sessions.map(s => s.id).sort(), ['walk-1', 'walk-2'], 'past the max age: a fresh walk');
      } finally { resetProcProbeCache(); resetListingCache(); }
    });
  }));

  check(await testAsync('two concurrent GET /api/sessions share one process probe', async () => {
    await withServer(PROBE_ENV, async h => {
      h.plant('snap-1');
      const calls = { comm: 0, args: 0, lsof: 0 };
      const exec: ProbeExec = async (bin, args) => {
        const kind = bin === 'lsof' ? 'lsof' : args.includes('pid=,comm=') ? 'comm' : 'args';
        calls[kind]++;
        // A tick of latency, so the second request arrives while the first probe is in flight.
        await new Promise(r => setTimeout(r, 20));
        return { code: 0, signal: null, stdout: kind === 'comm' ? '12 claude\n' : kind === 'lsof' ? `p12\nn${h.home}\n` : '' };
      };
      resetProcProbeCache();
      setProbeExec(exec);
      try {
        const [a, b] = await Promise.all([h.req('/api/sessions'), h.req('/api/sessions')]);
        for (const r of [a, b]) {
          assert.equal(r.status, 200);
          assert.deepStrictEqual(Object.keys(r.json ?? {}).sort(), KEYS);
          assert.equal(r.json?.runningClaudeProcs, 1);
        }
        assert.deepStrictEqual(calls, { comm: 1, args: 1, lsof: 1 });
      } finally { setProbeExec(null); resetProcProbeCache(); }
    });
  }));

  check(await testAsync('with the process probe on, sessionStatus says what the list says: working where a claude runs, idle where none does', async () => {
    await withInjected(async h => {
      const timestamp = new Date(Date.now() - 60_000).toISOString();
      for (const [id, cwd] of [['p-live', h.home], ['p-gone', '/x/gone']] as const) {
        h.plant(id, [{ ...(userRecord(`${id}-u1`, 'hello', cwd) as object), timestamp }]);
      }
      resetProcProbeCache();
      setProbeExec(async (bin, args) => ({
        code: 0, signal: null, stdout: bin === 'lsof' ? `p12\nn${h.home}\n` : args.includes('pid=,comm=') ? '12 claude\n' : ''
      }));
      try {
        const listed = Object.fromEntries((await scanSnapshot(h.cfg)).sessions.map(s => [s.id, s.status]));
        assert.deepStrictEqual(listed, { 'p-live': 'working', 'p-gone': 'idle' });
        assert.deepStrictEqual(await statusesOf(h.cfg, ['p-live', 'p-gone']), listed);
      } finally { setProbeExec(null); resetProcProbeCache(); }
    }, PROBE_ENV);
  }));

  check(await testAsync('a scan that rejects still answers 200 with the error snapshot, and no rejection escapes', async () => {
    await withServer(PROBE_ENV, async h => {
      h.plant('snap-1');
      const escaped: unknown[] = [];
      const onRejection = (r: unknown): void => { escaped.push(r); };
      process.on('unhandledRejection', onRejection);
      // stdout that is not a string breaks the probe's contract, which is the one way it rejects.
      resetProcProbeCache();
      setProbeExec(async () => ({ code: 0, signal: null, stdout: 42 as unknown as string }));
      try {
        // Raced, so a rejection that escapes the handler fails here instead of hanging the suite on a response nobody writes.
        const r = await Promise.race([h.req('/api/sessions'), new Promise<never>((_, no) => setTimeout(() => no(new Error('no response in 2 s')), 2000))]);
        assert.equal(r.status, 200);
        assert.equal(r.json?.error, true);
        assert.deepStrictEqual(r.json?.sessions, []);
        await new Promise(res => setTimeout(res, 20));
        assert.deepStrictEqual(escaped, []);
      } finally { setProbeExec(null); resetProcProbeCache(); process.off('unhandledRejection', onRejection); }
    });
  }));

  check(await testAsync('scanSnapshot resolves only after an in-flight desktop warm', async () => {
    await withServer(ENV, async h => {
      h.plant('warm-1');
      // A store under the harness HOME, big enough that the warm spans many loop turns (it yields once per record).
      const dir = path.join(appSessionsRoot(h.home), 'install-1', 'account-1');
      fs.mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 40; i++) {
        fs.writeFileSync(path.join(dir, `local_w${i}.json`), JSON.stringify({ sessionId: `local_w${i}`, cliSessionId: `w${i}`, isArchived: i % 2 === 0 }));
      }
      resetArchivedCache();
      let warmDone = false;
      void warmDesktopStore().then(() => { warmDone = true; });
      await scanSnapshot(h.cfg);
      assert.equal(warmDone, true, 'the poll answered before the warm finished');
    });
  }));


  check(await testAsync('scanSnapshot warms every row\'s task fold first, so the scan\'s own task reads read nothing (#721)', async () => {
    await withServer(ENV, async h => {
      const files = ['tw-1', 'tw-2', 'tw-3'].map(id => h.plant(id));
      resetTaskCache();
      const rows = (await scanSnapshot(h.cfg)).sessions;
      assert.equal(rows.length, 3);
      assert.equal(taskCacheStats().entries, 3);
      // Every byte was read exactly once — by the warm — so the scan's synchronous readSessionTasks calls read none.
      const total = files.reduce((n, f) => n + fs.statSync(f).size, 0);
      assert.equal(taskCacheStats().warmBytesRead, total);
      assert.equal(taskCacheStats().bytesRead, total);
    });
  }));

  check(await testAsync('a poll and a row by id mark a gone folder with no synchronous stat of it or its .git, so a drive that hangs cannot hold the loop', async () => {
    await withServer(ENV, async h => {
      const cwd = '/no-such-folder-of-a-session/app';
      h.plant('gone-1', [userRecord('gone-1-u1', 'hello', cwd)]);
      const second = '/no-such-folder-of-a-session/by-id';
      const real = fs.statSync;
      const asked: string[] = [];
      const patched = fs as { statSync: unknown };
      patched.statSync = (p: fs.PathLike, o?: never) => { asked.push(String(p)); return real(p, o); };
      try {
        const [row] = (await scanSnapshot(h.cfg)).sessions;
        assert.deepStrictEqual(row.folderGone, { path: cwd, worktree: false });
        h.plant('gone-2', [userRecord('gone-2-u1', 'hello', second)]);
        resetListingCache();
        assert.ok(await sessionStatus(h.cfg, 'gone-2'));
        assert.deepStrictEqual(asked.filter(p => [cwd, second].some(dir => p === dir || p === path.join(dir, '.git'))), []);
      } finally { patched.statSync = real; }
    });
  }));

  check(await testAsync('a drive that hangs: the poll and the row answer, with no synchronous read of anything on it, and its settings count once it answers', async () => {
    await withServer(ENV, async h => {
      const dead = path.join(path.dirname(h.plant('dead-0')), 'dead-drive');
      const project = path.join(dead, 'app');
      fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(project, '.claude', 'settings.json'), JSON.stringify({ autoCompactWindow: 123_000 }));
      const drive = hangDrive(dead);
      try {
        const mine = async () => (await scanSnapshot(h.cfg)).sessions.find(s => s.id === 'dead-1')!;
        h.plant('dead-1', [userRecord('dead-1-u1', 'hello', project)]);
        resetListingCache();
        const started = Date.now();
        const row = await mine();
        assert.ok(await sessionStatus(h.cfg, 'dead-1'));
        assert.ok(Date.now() - started < 3000, 'answered');
        assert.strictEqual(row.folderGone, undefined);
        assert.notStrictEqual(row.contextWindow, 123_000);
        assert.deepStrictEqual(drive.touched, []);
        await drive.answer();
        assert.strictEqual((await mine()).contextWindow, 123_000);
      } finally { await drive.answer(); drive.restore(); }
    });
  }));

  check(await testAsync('one poll sweeps the desktop store once, for both the archived and the live ids (#721)', async () => {
    await withServer(ENV, async h => {
      h.plant('sweep-1');
      const dir = path.join(appSessionsRoot(h.home), 'install-1', 'account-1');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'local_s1.json'), JSON.stringify({ sessionId: 'local_s1', cliSessionId: 'sweep-1', isArchived: false }));
      resetArchivedCache();
      const snap = await scanSnapshot(h.cfg);
      assert.equal(desktopSweeps(), 1);
      assert.equal(snap.sessions.length, 1);
    });
  }));

  check(await testAsync('a cold poll\'s head reads and tail scans are all the warms\', so the synchronous scan reads no head and parses no tail (#721)', async () => {
    await withServer(ENV, async h => {
      ['hw-1', 'hw-2', 'hw-3'].forEach(id => h.plant(id));
      resetOriginCache();
      resetTranscriptMemo();
      const rows = (await scanSnapshot(h.cfg)).sessions;
      assert.equal(rows.length, 3);
      const heads = originCacheStats(), tails = transcriptMemoStats();
      assert.ok(heads.headReads > 0 && tails.scans > 0, 'the poll read nothing at all');
      assert.equal(heads.warmHeadReads, heads.headReads, 'a head was read by the synchronous scan');
      assert.equal(tails.warmScans, tails.scans, 'a tail was parsed by the synchronous scan');
    });
  }));

  /** A session waiting on a question for 10 minutes, and nine idle ones Claude Code has just touched: a `cost-state` record, no turn run. */
  const plantTouched = (h: Harness): void => {
    const now = Date.now();
    const spoke = (id: string, minutesAgo: number, touched: boolean, content: unknown): void => {
      const file = h.plant(id, [
        userRecord(`${id}-u1`, 'hello', h.home),
        { type: 'assistant', cwd: h.home, timestamp: new Date(now - minutesAgo * 60_000).toISOString(), message: { role: 'assistant', content } },
        ...(touched ? [{ type: 'cost-state', totalCostUSD: 1 }] : [])
      ]);
      const at = now / 1000 - (touched ? 1 : minutesAgo) * 60;
      fs.utimesSync(file, at, at);
    };
    spoke('waiting', 10, false, [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: { questions: [] } }]);
    for (let i = 1; i <= 9; i++) spoke(`idle-${i}`, 120 + i * 60, true, [{ type: 'text', text: 'done' }]);
  };

  check(await testAsync('a cold poll with nine touched idle transcripts shows the waiting session, and the scan parses no tail', async () => {
    await withServer(ENV, async h => {
      plantTouched(h);
      resetOriginCache();
      resetTranscriptMemo();
      const rows = (await scanSnapshot({ ...h.cfg, maxSessions: 5 })).sessions;
      assert.deepStrictEqual(rows.map(s => s.id), ['waiting', 'idle-1', 'idle-2', 'idle-3', 'idle-4']);
      assert.strictEqual(rows[0]!.status, 'question');
      const tails = transcriptMemoStats();
      assert.strictEqual(tails.scans, 10);
      assert.equal(tails.warmScans, tails.scans, 'a tail was parsed by the synchronous scan');
    });
  }));

  check(await testAsync('the ranking walk yields between files on a clock of its own, and picks what the synchronous walk picks', async () => {
    await withServer(ENV, async h => {
      plantTouched(h);
      const cfg = { ...h.cfg, maxSessions: 5 };
      const want = scanCandidates(cfg).candidates.map(t => t.id);
      /** Event-loop turns that passed while the walk ran over files the memo holds, so nothing but a clock can make it wait. */
      const turns = async (): Promise<number> => {
        let seen = 0, running = true;
        const count = (): void => { if (running) { seen++; setImmediate(count); } };
        setImmediate(count);
        try { assert.deepStrictEqual((await warmScanCandidates(cfg)).candidates.map(t => t.id), want); } finally { running = false; }
        return seen;
      };
      await warmScanCandidates(cfg);
      const realNow = performance.now;
      try {
        setWarmSliceMs(0);
        assert.ok(await turns() >= 10, 'at a 0 ms slice every one of the ten files is followed by a yield');
        // Each reading of the clock is 1 ms after the last, so the clock `warmTranscripts` starts per file never reaches 2 ms: only the walk's own does.
        let ms = 0;
        performance.now = () => ++ms;
        setWarmSliceMs(2);
        assert.ok(await turns() > 0, 'the walk held the loop for all ten files');
      } finally {
        performance.now = realNow;
        setWarmSliceMs(null);
      }
    });
  }));

  check(await testAsync('a cold poll walks the listing in slices, never in one synchronous walk (#721)', async () => {
    await withServer(ENV, async h => {
      h.plant('lw-1');
      resetListingCache();
      try {
        assert.deepStrictEqual((await scanSnapshot(h.cfg)).sessions.map(s => s.id), ['lw-1']);
        assert.deepStrictEqual(listingWalkStats(), { walks: 0, slicedWalks: 1 });
      } finally { resetListingCache(); }
    });
  }));

  check(await testAsync('the poll\'s warm folds the agents of a candidate with a fresh subagent file, and of no other candidate (#790)', async () => {
    await withServer(ENV, async h => {
      const parent = h.plant('sa-parent');
      h.plant('sa-plain');
      const subDir = path.join(path.dirname(parent), 'sa-parent', 'subagents');
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, 'agent-a0b1c2d3.jsonl'),
        JSON.stringify({ type: 'user', isSidechain: true, message: { role: 'user', content: 'go' } }) + '\n');
      _resetAgentsCache();
      try {
        await warmDefaultSessionTasks(h.cfg);
        assert.equal(_agentsCacheSize(), 1, 'the warm folds the parked parent only');
        assert.equal((await scanSnapshot(h.cfg)).sessions.length, 2);
        assert.equal(_agentsCacheSize(), 1, 'the scan after the warm folds no other session');
      } finally { _resetAgentsCache(); }
    });
  }));

  /** Subagent files parsed while `fn` ran, by the warm and by the scan after it. */
  const verdictReads = async <T>(fn: () => T | Promise<T>): Promise<{ result: T; warm: number; scan: number }> => {
    const before = subagentCheckStats();
    const result = await fn();
    const after = subagentCheckStats();
    const warm = after.warmReads - before.warmReads;
    return { result, warm, scan: after.reads - before.reads - warm };
  };

  check(await testAsync('a parked parent with 10 fresh finished subagents: the warm parses all 10 and the scan after it parses 0, with the same status (#891)', async () => {
    await withServer(ENV, async h => {
      const parent = h.plant('v-parent', parkedParent(new Date().toISOString()));
      const files = plantSubagents(parent, 10, Date.now() - 60_000);
      _resetAgentsCache();
      try {
        const scans = transcriptMemoStats().entries;
        const cold = await verdictReads(() => warmDefaultSessionTasks(h.cfg));
        assert.deepStrictEqual([cold.warm, cold.scan], [10, 0]);
        assert.ok(transcriptMemoStats().entries <= scans + 1, 'the subagents\' tails stay out of the memo the listed sessions share');
        const polled = await verdictReads(() => scanSnapshot(h.cfg));
        assert.deepStrictEqual([polled.warm, polled.scan], [0, 0]);
        // A new mtime voids the held verdicts, so this scan, with no warm before it, reaches them by itself.
        for (const file of files) fs.utimesSync(file, Date.now() / 1000 - 30, Date.now() / 1000 - 30);
        const bare = await verdictReads(() => scanSessions(h.cfg));
        assert.deepStrictEqual([bare.warm, bare.scan], [0, 10]);
        const status = polled.result.sessions.find(s => s.id === 'v-parent')!.status;
        assert.strictEqual(status, 'incomplete');
        assert.strictEqual(bare.result.sessions.find(s => s.id === 'v-parent')!.status, status);
      } finally { _resetAgentsCache(); }
    });
  }));

  check(await testAsync('with the first of 10 subagent files unfinished, a poll parses that one only, in the warm, and the row reads working (#891)', async () => {
    await withServer(ENV, async h => {
      const files = plantSubagents(h.plant('v-first', parkedParent(new Date().toISOString())), 10, Date.now() - 60_000);
      endSubagent(files[0]!, false);
      // A second parent, all finished: the first one's stop is its own.
      plantSubagents(h.plant('v-other', parkedParent(new Date().toISOString())), 3, Date.now() - 60_000);
      _resetAgentsCache();
      try {
        const poll = await verdictReads(() => scanSnapshot(h.cfg));
        assert.deepStrictEqual([poll.warm, poll.scan], [1 + 3, 0]);
        const status = (id: string) => poll.result.sessions.find(s => s.id === id)!.status;
        assert.deepStrictEqual([status('v-first'), status('v-other')], ['working', 'incomplete']);
      } finally { _resetAgentsCache(); }
    });
  }));

  console.log(`\nscanSnapshot: ${ok}/${total} passed`);
  return total - ok;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
