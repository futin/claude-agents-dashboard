/**
 * `server/lib/account-of.ts` — which account a transcript record, and so a session, belongs to. One case per rule of `docs/subsystems/accounts.md`
 * §Which account a session belongs to; every fixture names two accounts that differ, so a rule that reads the wrong source cannot pass by luck.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { accountAt, accountContext, currentAccount, rowAccounts, type AccountContext } from '../../server/lib/account-of.js';
import { recordLaunch, type LaunchRecord } from '../../server/lib/account-launches.js';
import { takeOverUsageFiles } from '../../server/lib/account-state.js';
import { knownAccounts, markRemoved } from '../../server/lib/account-store.js';
import { resetArchivedCache } from '../../server/lib/archived.js';
import { launchAccount } from '../../server/lib/launch-account.js';
import { resetDirCache } from '../../server/lib/dir-cache.js';
import { resetTranscriptMemo } from '../../server/lib/transcript.js';
import { resetListingCache } from '../../server/lib/transcript-listing.js';
import { failListings, failReads } from '../fs-bytes.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';

interface Facts {
  launches?: LaunchRecord[];
  desktop?: Record<string, string>;
  owners?: Record<string, string>;
  first?: string | null;
  second?: number | null;
}

/** A context over plain data. The first account is C unless the case says otherwise, so a rule falling through to it is seen. */
function ctx(f: Facts): AccountContext {
  return {
    launches: id => (f.launches ?? []).filter(l => l.sessionId === id),
    desktopAccount: id => f.desktop?.[id] ?? null,
    ownerOf: id => f.owners?.[id] ?? null,
    firstUuid: f.first === undefined ? C : f.first,
    secondAddedAtMs: f.second === undefined ? 0 : f.second
  };
}

const launch = (sessionId: string, accountUuid: string, atMs: number, copyOf?: string): LaunchRecord => ({ sessionId, accountUuid, atMs, ...(copyOf ? { copyOf } : {}) });
const at = (c: AccountContext, sessionId: string, atMs: number, over: { desktop?: boolean; owner?: string | null } = {}): string | null =>
  accountAt(c, { sessionId, atMs, desktop: over.desktop ?? false, owner: over.owner ?? null });

export function run(): number {
  console.log('\n=== account of ===\n');
  let p = 0, f = 0;

  if (test('1: the latest launch at or before the record decides, and the owner covers what is older', () => {
    const once = ctx({ launches: [launch('s', B, 1000)] });
    assert.equal(at(once, 's', 999, { owner: A }), A);
    assert.equal(at(once, 's', 1000, { owner: A }), B);
    assert.equal(at(once, 's', 2000, { owner: A }), B);
    const twice = ctx({ launches: [launch('s', B, 1000), launch('s', A, 2000)] });
    assert.equal(at(twice, 's', 1500, { owner: A }), B);
    assert.equal(at(twice, 's', 2500, { owner: B }), A);
  })) p++; else f++;

  if (test("1: a record the desktop app wrote in a session the dashboard launched goes by the app's store, not by the launch or the owner", () => {
    const c = ctx({ launches: [launch('s', B, 1000)], desktop: { s: A } });
    assert.equal(at(c, 's', 2000, { desktop: true, owner: B }), A);
    assert.equal(at(c, 's', 2000, { desktop: false, owner: B }), B);
    assert.equal(at(ctx({ desktop: { s: A } }), 's', 2000, { desktop: true, owner: B }), B, 'without a launch record the owner comes first');
    assert.equal(at(c, 's', 999, { desktop: true, owner: B }), B, 'nor with one that came later');
  })) p++; else f++;

  if (test("2: what a copy brought along keeps the original's account", () => {
    const c = ctx({ launches: [launch('copy', B, 1000, 'orig')], owners: { orig: A } });
    assert.equal(at(c, 'copy', 500, { owner: B }), A);
    assert.equal(at(c, 'copy', 1500, { owner: B }), B);
    const deep = ctx({ launches: [launch('c2', C, 2000, 'c1'), launch('c1', B, 1000, 'orig')], owners: { orig: A, c1: B }, first: null });
    assert.equal(at(deep, 'c2', 2500), C);
    assert.equal(at(deep, 'c2', 1500), B);
    assert.equal(at(deep, 'c2', 500), A);
    const moved = ctx({ launches: [launch('copy', B, 1000, 'orig'), launch('copy', C, 3000)], owners: { orig: A } });
    assert.deepEqual([500, 1500, 3500].map(ms => at(moved, 'copy', ms, { owner: B })), [A, B, C], 'continued elsewhere since');
  })) p++; else f++;

  if (test('2: a copy that names itself, or a ring of copies, ends in Unknown', () => {
    const self = ctx({ launches: [launch('s', B, 1000, 's')], owners: { s: A } });
    assert.equal(at(self, 's', 500, { owner: A }), null);
    const ring = ctx({ launches: [launch('x', B, 1000, 'y'), launch('y', A, 1000, 'x')], owners: { x: A, y: B } });
    assert.equal(at(ring, 'x', 500), null);
  })) p++; else f++;

  if (test('3 and 4: the owner, then the desktop store', () => {
    assert.equal(at(ctx({ desktop: { s: B } }), 's', 1, { owner: A }), A);
    assert.equal(at(ctx({ desktop: { s: B } }), 's', 1), B);
  })) p++; else f++;

  if (test('5 and 6: without evidence an old record is the first account\'s, a newer one is Unknown', () => {
    const c = ctx({ second: 1000 });
    assert.equal(at(c, 's', 999), C);
    assert.equal(at(c, 's', 1000), null);
    assert.equal(at(c, 's', 1001), null);
    assert.equal(at(ctx({ second: null }), 's', 5_000_000), C);
  })) p++; else f++;

  if (test('a session is on the account it was launched on last, also before that turn has written anything', () => {
    const c = ctx({ launches: [launch('s', B, 2000)], desktop: { s: A } });
    assert.equal(currentAccount(c, { sessionId: 's', lastRecordMs: 1500, desktop: false, owner: A }), B);
    assert.equal(currentAccount(c, { sessionId: 's', lastRecordMs: 1500, desktop: true, owner: A }), B, 'whatever program wrote the last record');
    assert.equal(currentAccount(c, { sessionId: 's', lastRecordMs: 2500, desktop: true, owner: B }), A, 'handed over to the app since');
    assert.equal(currentAccount(c, { sessionId: 's', lastRecordMs: null, desktop: false, owner: A }), B);
    assert.equal(currentAccount(ctx({}), { sessionId: 's', lastRecordMs: null, desktop: false, owner: A }), A);
  })) p++; else f++;

  if (test('the context reads the launch log, the desktop store, the transcripts and the account list of one home', () => {
    const prev = process.env.HOME;
    const prevState = process.env.DASHBOARD_STATE_DIR;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'account-of-'));
    process.env.HOME = home;
    process.env.DASHBOARD_STATE_DIR = path.join(home, 'state');
    resetArchivedCache();
    resetListingCache();
    try {
      assert.equal(accountContext(), null, 'no account is known');
      fs.mkdirSync(path.join(home, '.claude', 'projects', '-p'), { recursive: true });
      fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: A } }));
      const one = accountContext()!;
      assert.equal(one.firstUuid, A);
      assert.equal(one.secondAddedAtMs, null);

      const store = path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions', B, 'org-1');
      fs.mkdirSync(store, { recursive: true });
      fs.writeFileSync(path.join(store, 'local_1.json'), JSON.stringify({ isArchived: false, cliSessionId: 'desk' }));
      fs.writeFileSync(path.join(home, '.claude', 'projects', '-p', 'owned.jsonl'), `${JSON.stringify({ type: 'session-owner', accountUuid: B })}\n`);
      recordLaunch({ sessionId: 'moved', accountUuid: B, atMs: 5 });
      const two = accountContext()!;
      assert.equal(typeof two.secondAddedAtMs, 'number');
      assert.equal(two.desktopAccount('desk'), B);
      assert.equal(two.desktopAccount('nope'), null);
      assert.equal(two.ownerOf('owned'), B);
      assert.strictEqual(two.ownerOf('nope'), undefined, 'not found is not the same as naming nobody');
      const unread = failReads(q => q.endsWith('owned.jsonl'));
      resetTranscriptMemo();
      try { assert.strictEqual(two.ownerOf('owned'), undefined, 'not read is not the same as naming nobody'); } finally { unread.restore(); }
      assert.equal(two.ownerOf('owned'), B);
      resetListingCache();
      resetDirCache();
      const unlisted = failListings(q => q.endsWith('-p'));
      try { assert.strictEqual(two.ownerOf('owned'), undefined, 'a project folder that was not listed'); } finally { unlisted.restore(); }
      assert.equal(unlisted.failures(), 1);
      fs.writeFileSync(path.join(home, '.claude', 'projects', '-p', 'silent.jsonl'), `${JSON.stringify({ type: 'user' })}\n`);
      resetListingCache();
      assert.equal(two.ownerOf('owned'), B);
      assert.strictEqual(two.ownerOf('silent'), null, 'read whole, and it names nobody');
      assert.deepEqual(two.launches('moved').map(l => l.accountUuid), [B]);

      fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: C } }));
      assert.equal(accountContext()!.firstUuid, A, 'who signs in to ~/.claude later did not write the old records');
      fs.rmSync(path.join(home, '.claude.json'));
      assert.equal(accountContext()!.firstUuid, null, 'nobody was ever the main account as far as this machine recorded');
      // C took the files over in this state folder, which says nothing about who came first on the machine.
      takeOverUsageFiles(C);
      assert.equal(accountContext()!.firstUuid, A, 'signed out for now');

      // The same machine, but the desktop app was there before the first login.
      fs.rmSync(path.join(home, '.claude', 'dashboard', 'accounts.json'));
      assert.deepEqual(accountContext()!.firstUuid, null, 'the desktop app alone ran nothing in a terminal');
      fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: A } }));
      const late = accountContext()!;
      assert.deepEqual(knownAccounts({}).accounts.map(a => [a.accountUuid, a.number, a.desktopOnly]), [[B, 1, true], [A, 2, false]]);
      assert.equal(late.firstUuid, A);
      assert.equal(accountAt(late, { sessionId: 'old', atMs: 1, desktop: false, owner: null }), A);
    } finally {
      if (prev === undefined) delete process.env.HOME; else process.env.HOME = prev;
      if (prevState === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevState;
      resetArchivedCache();
      resetListingCache();
    }
  })) p++; else f++;

  if (test('removing an account moves no record to another one, and its sessions cannot be continued on it', () => {
    const prev = process.env.HOME;
    const prevState = process.env.DASHBOARD_STATE_DIR;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'account-of-'));
    process.env.HOME = home;
    process.env.DASHBOARD_STATE_DIR = path.join(home, 'state');
    resetArchivedCache();
    resetListingCache();
    try {
      fs.mkdirSync(path.join(home, '.claude', 'projects', '-p'), { recursive: true });
      fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: A } }));
      fs.mkdirSync(path.join(home, '.claude-b'));
      const identityB = path.join(home, '.claude-b', '.claude.json');
      fs.writeFileSync(identityB, JSON.stringify({ oauthAccount: { accountUuid: B } }));
      // A is older than B, so what has no evidence and predates B can only be A's.
      fs.mkdirSync(path.join(home, '.claude', 'dashboard'), { recursive: true });
      fs.writeFileSync(path.join(home, '.claude', 'dashboard', 'accounts.json'), JSON.stringify({
        version: 1, defaultAccountUuid: null, accounts: [{ accountUuid: A, number: 1, addedAtMs: 500 }, { accountUuid: B, number: 2, addedAtMs: 1000 }]
      }));
      const store = path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions', B, 'org-1');
      fs.mkdirSync(store, { recursive: true });
      fs.writeFileSync(path.join(store, 'local_1.json'), JSON.stringify({ isArchived: false, cliSessionId: 'desk' }));
      fs.writeFileSync(path.join(home, '.claude', 'projects', '-p', 'owned.jsonl'),
        `${JSON.stringify({ type: 'session-owner', accountUuid: B })}\n${JSON.stringify({ type: 'user', timestamp: new Date(3000).toISOString(), cwd: home,
          message: { role: 'user', content: 'hi' } })}\n`);
      recordLaunch({ sessionId: 'moved', accountUuid: B, atMs: 2000 });

      const records: [string, number, boolean, string | null, string | null][] = [
        ['old', 999, false, null, A], ['on-a', 2500, false, A, A], ['on-b', 2500, false, B, B],
        ['moved', 2500, false, A, B], ['owned', 2500, false, B, B], ['desk', 2500, true, null, B]
      ];
      const answers = (): unknown[] => {
        const c = accountContext()!;
        const row = rowAccounts()!;
        return records.map(([sessionId, atMs, desktop, owner]) => [
          accountAt(c, { sessionId, atMs, desktop, owner }),
          currentAccount(c, { sessionId, lastRecordMs: atMs, desktop, owner }),
          row({ sessionId, lastRecordMs: atMs, desktop, owner })
        ]);
      };
      const expected = records.map(r => [r[4], r[4], r[4]]);
      assert.deepEqual(answers(), expected, 'before');
      fs.writeFileSync(identityB, '{}');
      assert.deepEqual(markRemoved(B), { ok: true });
      assert.deepEqual(knownAccounts().accounts.filter(a => !a.removed).map(a => a.accountUuid), [A]);
      assert.deepEqual(answers(), expected, 'after');
      assert.deepEqual(launchAccount({ resumeId: 'owned' }), { refuse: { status: 409, error: 'account is not signed in' } });
    } finally {
      if (prev === undefined) delete process.env.HOME; else process.env.HOME = prev;
      if (prevState === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevState;
      resetArchivedCache();
      resetListingCache();
    }
  })) p++; else f++;

  console.log(`\n  Passed: ${p}   Failed: ${f}`);
  return f;
}
