import assert from 'node:assert';

import type { Session } from '../../shared/types.js';
import { holdCount, holdKind } from '../../client/src/lib/holds.js';
import {
  dedupe, diffNeeds, kindMap, notifyBody, notifyKey, notifyKind, notifyStep, touchSeen, webNotifyWarning,
  type NotifyKind, type NotifyTarget
} from '../../client/src/lib/webNotify.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Minimal Session; only the hold flags, the surface and the label carry meaning here. */
function sess(p: Partial<Session>): Session {
  return {
    id: p.id ?? 'id',
    project: p.project ?? 'proj',
    projectPath: null,
    repo: null,
    sessionName: p.sessionName ?? null,
    gitBranch: null,
    model: 'claude-opus-4-8',
    effort: null,
    tokens: 0,
    contextWindow: 200_000,
    contextPct: 0,
    status: p.status ?? 'idle',
    surface: p.surface ?? 'local',
    remoteQuestion: p.remoteQuestion ?? false,
    remotePlan: p.remotePlan ?? false,
    remoteReply: p.remoteReply ?? false,
    permissionWait: p.permissionWait ?? false,
    activity: null,
    lastTimestamp: null,
    updatedMs: 1_700_000_000_000,
    version: null,
    kaizenLesson: null,
    tasks: null,
    taskPlan: null
  };
}

/** A headless session — the only surface the browser notifications cover. */
function headless(p: Partial<Session>): Session {
  return sess({ ...p, surface: 'dashboard' });
}

function target(p: Partial<NotifyTarget>): NotifyTarget {
  return { id: p.id ?? 'id', label: p.label ?? 'label', kind: p.kind ?? 'question' };
}

export function run(): number {
  console.log('\n=== holds.ts + webNotify.ts ===\n');
  let p = 0, f = 0;

  // --- holds.ts -----------------------------------------------------------

  if (test('the hold ladder runs question → plan → reply → permission', () => {
    const all = { remoteQuestion: true, remotePlan: true, remoteReply: true, permissionWait: true };
    assert.strictEqual(holdKind(sess(all)), 'question');
    assert.strictEqual(holdKind(sess({ ...all, remoteQuestion: false })), 'plan');
    assert.strictEqual(holdKind(sess({ ...all, remoteQuestion: false, remotePlan: false })), 'reply');
    assert.strictEqual(holdKind(sess({ permissionWait: true })), 'permission');
    assert.strictEqual(holdKind(sess({})), null);
  })) p++; else f++;

  if (test('holdCount counts every waiting row, whatever it waits on', () => {
    assert.strictEqual(holdCount([
      sess({ id: 'a', remoteQuestion: true }),
      sess({ id: 'b', remoteQuestion: true }),
      sess({ id: 'c', permissionWait: true }),
      sess({ id: 'd' }),
      sess({ id: 'e' })
    ]), 3);
  })) p++; else f++;

  // --- notifyKind: the two gates ------------------------------------------

  if (test('a local session announces nothing, however loudly it is waiting', () => {
    assert.strictEqual(notifyKind(sess({ surface: 'local', remoteQuestion: true })), null);
  })) p++; else f++;

  if (test('a headless permission wait announces nothing — there is no TTY to answer it in', () => {
    assert.strictEqual(notifyKind(headless({ permissionWait: true })), null);
  })) p++; else f++;

  if (test('a headless reply window announces', () => {
    assert.strictEqual(notifyKind(headless({ remoteReply: true })), 'reply');
  })) p++; else f++;

  // --- diffNeeds ----------------------------------------------------------

  if (test('an empty baseline yields the whole waiting set — skipping it is the caller’s job', () => {
    const out = diffNeeds(new Map(), [headless({ id: 'a', remoteQuestion: true })]);
    assert.deepStrictEqual(out, [{ id: 'a', label: 'proj', kind: 'question' }]);
  })) p++; else f++;

  if (test('a session still waiting on the same thing is not news', () => {
    const prev = new Map<string, NotifyKind>([['a', 'question']]);
    assert.deepStrictEqual(diffNeeds(prev, [headless({ id: 'a', remoteQuestion: true })]), []);
  })) p++; else f++;

  if (test('a different hold on the same session is news again', () => {
    const prev = new Map<string, NotifyKind>([['a', 'question']]);
    const out = diffNeeds(prev, [headless({ id: 'a', remoteReply: true })]);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].kind, 'reply');
  })) p++; else f++;

  if (test('a session that was working and is now waiting announces', () => {
    const prev = new Map<string, NotifyKind>([['b', 'plan']]);
    const out = diffNeeds(prev, [headless({ id: 'a', remoteQuestion: true })]);
    assert.deepStrictEqual(out.map(t => t.id), ['a']);
  })) p++; else f++;

  if (test('the label prefers the session name and falls back to the project', () => {
    const named = diffNeeds(new Map(), [headless({ id: 'a', sessionName: 'nightly', project: 'dash', remoteQuestion: true })]);
    assert.strictEqual(named[0].label, 'nightly');
    const bare = diffNeeds(new Map(), [headless({ id: 'b', sessionName: null, project: 'dash', remoteQuestion: true })]);
    assert.strictEqual(bare[0].label, 'dash');
  })) p++; else f++;

  // --- bodies -------------------------------------------------------------

  // Asserted against literals on purpose: these mirror `PHRASE` in
  // server/lib/notify.ts, and a drift apart should fail here rather than be
  // noticed by someone holding a phone in one hand and a laptop in the other.
  if (test('the three bodies read the way the ntfy push reads', () => {
    assert.strictEqual(notifyBody(target({ label: 'dash', kind: 'question' })), 'dash — question waiting');
    assert.strictEqual(notifyBody(target({ label: 'dash', kind: 'plan' })), 'dash — plan waiting for review');
    assert.strictEqual(notifyBody(target({ label: 'dash', kind: 'reply' })), 'dash — finished — reply window open');
  })) p++; else f++;

  // --- dedupe -------------------------------------------------------------

  if (test('a repeat inside the TTL is dropped, and the stale key is evicted afterwards', () => {
    const seen = new Map<string, number>();
    const t = target({ id: 'a', kind: 'question' });
    assert.strictEqual(dedupe([t], seen, 1000, 60_000).length, 1, 'first one goes through');
    assert.strictEqual(dedupe([t], seen, 2000, 60_000).length, 0, 'the repeat is suppressed');
    assert.strictEqual(seen.size, 1);
    assert.strictEqual(dedupe([t], seen, 1000 + 60_001, 60_000).length, 1, 'past the TTL it is news again');
    // The ledger must not accumulate: the expired entry was evicted, and what
    // is left is the one just recorded.
    assert.strictEqual(seen.size, 1);
    assert.strictEqual(seen.get('a:question'), 61_001);
  })) p++; else f++;

  if (test('one batch keeps two distinct sessions and drops its own duplicate', () => {
    const seen = new Map<string, number>();
    const out = dedupe([
      target({ id: 'a', kind: 'question' }),
      target({ id: 'b', kind: 'plan' }),
      target({ id: 'a', kind: 'question' })
    ], seen, 1000, 60_000);
    assert.deepStrictEqual(out.map(t => t.id), ['a', 'b']);
    assert.strictEqual(seen.size, 2);
  })) p++; else f++;

  // --- touchSeen: the ledger measures absence, not age (#596) -------------

  const qMap = (...ids: string[]) => new Map<string, NotifyKind>(ids.map(id => [id, 'question']));

  if (test('touchSeen: a hold announced 66 s ago that misses one poll is not announced again', () => {
    const seen = new Map<string, number>();
    const t = target({ id: 'a', kind: 'question' });
    assert.strictEqual(dedupe([t], seen, 1000, 60_000).length, 1);
    touchSeen(seen, qMap('a'), ['a'], 1000);
    touchSeen(seen, qMap('a'), ['a'], 31_000);
    touchSeen(seen, qMap('a'), ['a'], 61_000);
    touchSeen(seen, qMap(), [], 64_000); // absent from this payload
    assert.strictEqual(dedupe([t], seen, 67_000, 60_000).length, 0, 'back after one missed poll');
  })) p++; else f++;

  if (test('touchSeen: a hold absent past the window is news again', () => {
    const seen = new Map<string, number>();
    const t = target({ id: 'a', kind: 'question' });
    dedupe([t], seen, 1000, 60_000);
    touchSeen(seen, qMap('a'), ['a'], 10_000);
    assert.strictEqual(dedupe([t], seen, 10_000 + 60_001, 60_000).length, 1);
  })) p++; else f++;

  if (test('touchSeen after dedupe in one poll leaves a brand-new target announced', () => {
    const seen = new Map<string, number>();
    const out = dedupe([target({ id: 'n', kind: 'question' })], seen, 5000, 60_000);
    touchSeen(seen, qMap('n'), ['n'], 5000);
    assert.strictEqual(out.length, 1);
  })) p++; else f++;

  if (test('touchSeen stamps only keys in the baseline; a departed session keeps its stamp and is evicted', () => {
    const seen = new Map<string, number>([['gone:question', 1000]]);
    touchSeen(seen, qMap('a'), ['a'], 30_000);
    assert.strictEqual(seen.get('gone:question'), 1000, 'not refreshed');
    assert.strictEqual(seen.get('a:question'), 30_000);
    dedupe([], seen, 1000 + 60_001, 60_000);
    assert.strictEqual(seen.has('gone:question'), false, 'evicted past the window');
    assert.strictEqual(seen.has('a:question'), true);
  })) p++; else f++;

  if (test('touchSeen: the same session under a different hold is still announced', () => {
    const seen = new Map<string, number>();
    dedupe([target({ id: 'a', kind: 'question' })], seen, 1000, 60_000);
    touchSeen(seen, qMap('a'), ['a'], 1000);
    assert.strictEqual(dedupe([target({ id: 'a', kind: 'plan' })], seen, 4000, 60_000).length, 1);
  })) p++; else f++;

  if (test('touchSeen: a session seen without its hold loses the entry, so a real return within 60 s is announced', () => {
    const seen = new Map<string, number>();
    const t = target({ id: 'a', kind: 'reply' });
    const replyMap = (on: boolean) => new Map<string, NotifyKind>(on ? [['a', 'reply']] : []);
    assert.strictEqual(dedupe([t], seen, 1000, 60_000).length, 1);
    touchSeen(seen, replyMap(true), ['a'], 1000);
    touchSeen(seen, replyMap(true), ['a'], 300_000);
    touchSeen(seen, replyMap(false), ['a'], 303_000); // present, working on the follow-up
    assert.strictEqual(seen.has('a:reply'), false);
    assert.strictEqual(dedupe([t], seen, 330_000, 60_000).length, 1, 'the reopened reply window is news');
  })) p++; else f++;

  if (test('touchSeen: a session present under another hold keeps only that hold stamped', () => {
    const seen = new Map<string, number>([['a:question', 1000]]);
    touchSeen(seen, new Map<string, NotifyKind>([['a', 'plan']]), ['a'], 2000);
    assert.deepStrictEqual([...seen], [['a:plan', 2000]]);
  })) p++; else f++;

  if (test('the key separates two holds on one session', () => {
    assert.notStrictEqual(
      notifyKey(target({ id: 'a', kind: 'question' })),
      notifyKey(target({ id: 'a', kind: 'reply' }))
    );
  })) p++; else f++;

  // --- kindMap + notifyStep: useWebNotify's effect, without the ref ------

  if (test('kindMap keeps only headless sessions holding something worth a banner', () => {
    const map = kindMap([
      headless({ id: 'q', remoteQuestion: true }),
      headless({ id: 'perm', permissionWait: true }),
      sess({ id: 'local-q', remoteQuestion: true }),
      headless({ id: 'busy', status: 'working' })
    ]);
    assert.deepStrictEqual([...map], [['q', 'question']]);
  })) p++; else f++;

  const waiting = [headless({ id: 'q', remoteQuestion: true })];

  if (test('notifyStep: the first snapshot seeds the baseline and announces nothing', () => {
    const step = notifyStep(null, waiting, true);
    assert.deepStrictEqual(step.targets, []);
    assert.deepStrictEqual([...step.baseline], [['q', 'question']]);
  })) p++; else f++;

  if (test('notifyStep: switched off still advances the baseline, and announces nothing', () => {
    const step = notifyStep(new Map(), waiting, false);
    assert.deepStrictEqual(step.targets, []);
    assert.deepStrictEqual([...step.baseline], [['q', 'question']]);
  })) p++; else f++;

  if (test('notifyStep: switched on with a baseline announces the new hold', () => {
    const step = notifyStep(new Map(), waiting, true);
    assert.deepStrictEqual(step.targets.map(t => [t.id, t.kind]), [['q', 'question']]);
  })) p++; else f++;

  if (test('webNotifyWarning: blocked and never-allowed each say why while the switch is on; granted, unsupported and off say nothing', () => {
    const blocked = 'Notifications are blocked for this site in your browser settings, so only the beep will fire. Allow them for this site to get the ' +
      'banner back — the browser won’t ask again while it is blocked.';
    const never = 'This browser has not been allowed to show notifications, so only the beep will fire. Turn the switch off and on to be asked again.';
    const cases: [boolean, NotificationPermission | 'unsupported', string | null][] = [
      [true, 'denied', blocked], [true, 'default', never], [true, 'granted', null], [true, 'unsupported', null],
      [false, 'denied', null], [false, 'default', null], [false, 'granted', null], [false, 'unsupported', null]
    ];
    for (const [on, permission, want] of cases) assert.strictEqual(webNotifyWarning(on, permission), want, `${on} ${permission}`);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
