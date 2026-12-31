import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { setIdleReader } from '../../server/lib/idle.js';
import {
  FEEDBACK_CAP, PLAN_CAP,
  answer, cancel, composeReason, dismissAll, getPendingPlan, planSessionIds,
  register, resetStore, sanitizePlan, sweepDecided
} from '../../server/lib/plans.js';
import { setSettings, resetSettings } from '../../server/lib/settings.js';
import { resetStore as resetMessages } from '../../server/lib/messages.js';
import { resetStore as resetPending } from '../../server/lib/pending.js';
import { reapIdle } from '../../server/lib/wait-store.js';
import type { PlanWaitResult } from '../../shared/types.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

async function testAsync(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** A collector standing in for the hook's held HTTP response. */
function waiter(): { results: PlanWaitResult[]; resolve: (r: PlanWaitResult) => void } {
  const results: PlanWaitResult[] = [];
  return { results, resolve: r => { results.push(r); } };
}

/** Run a test in isolation: tmpdir cwd so the settings file is unshared with the real one. */
function inTmpCwd(fn: () => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-plans-'));
  const prev = process.cwd();
  const prevStateDir = process.env.DASHBOARD_STATE_DIR;
  try {
    process.chdir(dir);
    process.env.DASHBOARD_STATE_DIR = dir;
    resetSettings();
    fn();
  } finally {
    process.chdir(prev);
    if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir;
    resetSettings();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** `inTmpCwd` for a case whose body awaits — the idle sweep is async. */
async function inTmpCwdAsync(fn: () => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-plans-'));
  const prev = process.cwd();
  const prevStateDir = process.env.DASHBOARD_STATE_DIR;
  try {
    process.chdir(dir);
    process.env.DASHBOARD_STATE_DIR = dir;
    resetSettings();
    await fn();
  } finally {
    process.chdir(prev);
    if (prevStateDir === undefined) delete process.env.DASHBOARD_STATE_DIR; else process.env.DASHBOARD_STATE_DIR = prevStateDir;
    resetSettings();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const PLAN = '## Steps\n1. Wire the store\n2. Ship it';

export async function run(): Promise<number> {
  console.log('\n=== plans.ts ===\n');
  let p = 0, f = 0;
  // `reapIdle` sweeps all three stores, so a hold another suite left would be counted here.
  resetMessages();
  resetPending();
  resetStore();

  /* ------------------------------------------------------ sanitizePlan (pure) */

  if (test('takes the plan string and trims it', () => {
    assert.deepStrictEqual(sanitizePlan({ plan: `\n${PLAN}\n  ` }), { plan: PLAN, truncated: false });
  })) p++; else f++;

  if (test('returns empty for anything unusable — the hook then falls back to the card', () => {
    for (const input of [null, {}, { plan: 42 }, { plan: '   ' }, 'a plan']) {
      assert.deepStrictEqual(sanitizePlan(input), { plan: '', truncated: false }, JSON.stringify(input));
    }
  })) p++; else f++;

  if (test('a plan of 20,000 characters is whole: not truncated, and the pending plan carries no such key', () => {
    resetStore();
    assert.strictEqual(PLAN_CAP, 20_000);
    const { plan, truncated } = sanitizePlan({ plan: 'x'.repeat(20_000) });
    assert.deepStrictEqual([plan.length, truncated], [20_000, false]);
    register('s1', plan, 60_000, () => {}, truncated);
    assert.ok(!('truncated' in getPendingPlan('s1')!));
    register('s1', plan, 60_000, () => {});
    assert.ok(!('truncated' in getPendingPlan('s1')!), 'left out, the plan reads as whole');
    resetStore();
  })) p++; else f++;

  if (test('a plan of 20,001 characters is cut at the cap, and the pending plan says so', () => {
    resetStore();
    const { plan, truncated } = sanitizePlan({ plan: 'x'.repeat(20_001) });
    assert.deepStrictEqual([plan.length, truncated], [20_000, true]);
    register('s1', plan, 60_000, () => {}, truncated);
    assert.strictEqual(getPendingPlan('s1')!.truncated, true);
    resetStore();
  })) p++; else f++;

  if (test('spaces around a plan of exactly 20,000 characters do not count', () => {
    assert.deepStrictEqual(sanitizePlan({ plan: `  \n${'x'.repeat(20_000)}\n  ` }), { plan: 'x'.repeat(20_000), truncated: false });
  })) p++; else f++;

  /* ----------------------------------------------------- composeReason (pure) */

  if (test('reason carries the feedback and says to stay in plan mode', () => {
    const reason = composeReason('  use the existing store  ');
    assert.ok(reason.includes('use the existing store'));
    assert.ok(reason.includes('ExitPlanMode again'));
    assert.ok(reason.includes('do not start implementing'));
  })) p++; else f++;

  /* ------------------------------------------------------------ state machine */

  if (test('register exposes the plan and flags the session', () => {
    resetStore();
    const w = waiter();
    const planId = register('s1', PLAN, 60_000, w.resolve);
    const pending = getPendingPlan('s1')!;
    assert.strictEqual(pending.planId, planId);
    assert.strictEqual(pending.plan, PLAN);
    assert.deepStrictEqual([...planSessionIds()], ['s1']);
    assert.strictEqual(w.results.length, 0);
  })) p++; else f++;

  if (test('reject resolves the waiter with a composed reason and clears the entry', () => {
    resetStore();
    const w = waiter();
    const planId = register('s1', PLAN, 60_000, w.resolve);
    assert.strictEqual(answer('s1', { planId, verdict: 'reject', feedback: 'add tests' }), 'ok');
    assert.strictEqual(w.results.length, 1);
    assert.strictEqual(w.results[0].status, 'rejected');
    assert.ok(w.results[0].reason!.includes('add tests'));
    assert.strictEqual(getPendingPlan('s1'), null);
  })) p++; else f++;

  if (test('dismiss hands the plan back to the card, with no reason', () => {
    resetStore();
    const w = waiter();
    const planId = register('s1', PLAN, 60_000, w.resolve);
    assert.strictEqual(answer('s1', { planId, verdict: 'dismiss' }), 'ok');
    assert.deepStrictEqual(w.results, [{ status: 'dismissed' }]);
  })) p++; else f++;

  if (test('a reject with no usable feedback is malformed — a bare no belongs on the card', () => {
    resetStore();
    const w = waiter();
    const planId = register('s1', PLAN, 60_000, w.resolve);
    assert.strictEqual(answer('s1', { planId, verdict: 'reject' }), 'malformed');
    assert.strictEqual(answer('s1', { planId, verdict: 'reject', feedback: '   ' }), 'malformed');
    assert.strictEqual(w.results.length, 0);
    assert.ok(getPendingPlan('s1'));
  })) p++; else f++;

  if (test('accept is not a verdict this store knows', () => {
    resetStore();
    const w = waiter();
    const planId = register('s1', PLAN, 60_000, w.resolve);
    assert.strictEqual(answer('s1', { planId, verdict: 'accept' }), 'malformed');
    assert.strictEqual(w.results.length, 0);
  })) p++; else f++;

  if (test('feedback is capped before it reaches the model', () => {
    resetStore();
    const w = waiter();
    const planId = register('s1', PLAN, 60_000, w.resolve);
    answer('s1', { planId, verdict: 'reject', feedback: 'y'.repeat(FEEDBACK_CAP + 400) });
    assert.ok(w.results[0].reason!.includes('y'.repeat(FEEDBACK_CAP)));
    assert.ok(!w.results[0].reason!.includes('y'.repeat(FEEDBACK_CAP + 1)));
  })) p++; else f++;

  if (test('a stale planId mismatches instead of answering the current plan', () => {
    resetStore();
    const first = waiter();
    const stale = register('s1', PLAN, 60_000, first.resolve);
    const second = waiter();
    register('s1', 'newer plan', 60_000, second.resolve);
    assert.deepStrictEqual(first.results, [{ status: 'superseded' }]);
    assert.strictEqual(answer('s1', { planId: stale, verdict: 'reject', feedback: 'no' }), 'mismatch');
    assert.strictEqual(second.results.length, 0);
  })) p++; else f++;

  if (test('answering an unknown session is not-found, and a malformed body is malformed', () => {
    resetStore();
    assert.strictEqual(answer('nobody', { planId: 'x', verdict: 'dismiss' }), 'not-found');
    const w = waiter();
    register('s1', PLAN, 60_000, w.resolve);
    assert.strictEqual(answer('s1', null), 'malformed');
    assert.strictEqual(answer('s1', { verdict: 'dismiss' }), 'malformed');
  })) p++; else f++;

  if (test('cancel drops the entry without resolving; a stale id is a no-op', () => {
    resetStore();
    const w = waiter();
    const planId = register('s1', PLAN, 60_000, w.resolve);
    cancel('s1', 'some-other-id');
    assert.ok(getPendingPlan('s1'));
    cancel('s1', planId);
    assert.strictEqual(getPendingPlan('s1'), null);
    assert.strictEqual(w.results.length, 0);
  })) p++; else f++;

  if (test('dismissAll releases every held plan and reports the count', () => {
    resetStore();
    const a = waiter(), b = waiter();
    register('s1', PLAN, 60_000, a.resolve);
    register('s2', PLAN, 60_000, b.resolve);
    assert.strictEqual(dismissAll(), 2);
    assert.deepStrictEqual(a.results, [{ status: 'dismissed' }]);
    assert.deepStrictEqual(b.results, [{ status: 'dismissed' }]);
    assert.strictEqual(planSessionIds().size, 0);
  })) p++; else f++;

  if (await testAsync('the deadline reaps the entry, and a late verdict then 404s', async () => {
    resetStore();
    const w = waiter();
    const planId = register('s1', PLAN, 10, w.resolve);
    await new Promise(r => setTimeout(r, 40));
    assert.deepStrictEqual(w.results, [{ status: 'timeout' }]);
    assert.strictEqual(answer('s1', { planId, verdict: 'dismiss' }), 'not-found');
  })) p++; else f++;


  /* ------------------------------------------------ sweepDecided (the terminal won) */

  if (test('sweepDecided releases a plan whose session moved on — the card decided it', () => {
    resetStore();
    const w = waiter();
    register('s1', PLAN, 60_000, w.resolve);
    assert.strictEqual(sweepDecided(() => true), 1);
    assert.deepStrictEqual(w.results, [{ status: 'dismissed' }]);
    assert.strictEqual(getPendingPlan('s1'), null);
    assert.strictEqual(planSessionIds().size, 0);
  })) p++; else f++;

  if (test('sweepDecided leaves a plan that is still genuinely waiting', () => {
    resetStore();
    const w = waiter();
    register('s1', PLAN, 60_000, w.resolve);
    assert.strictEqual(sweepDecided(() => false), 0);
    assert.strictEqual(w.results.length, 0);
    assert.ok(getPendingPlan('s1'));
  })) p++; else f++;

  if (test('sweepDecided hands the predicate the sessionId and askedAt in ms', () => {
    resetStore();
    const w = waiter();
    register('s7', PLAN, 60_000, w.resolve);
    const asked = getPendingPlan('s7')!.askedAt;
    const seen: Array<[string, number]> = [];
    sweepDecided((sessionId, askedAtMs) => { seen.push([sessionId, askedAtMs]); return false; });
    assert.deepStrictEqual(seen, [['s7', Date.parse(asked)]]);
  })) p++; else f++;

  if (test('sweepDecided with nothing held is free — the predicate never runs', () => {
    resetStore();
    let calls = 0;
    assert.strictEqual(sweepDecided(() => { calls++; return true; }), 0);
    assert.strictEqual(calls, 0);
  })) p++; else f++;

  if (test('a verdict sent after the sweep 404s instead of feeding an orphaned hook', () => {
    resetStore();
    const w = waiter();
    const planId = register('s1', PLAN, 60_000, w.resolve);
    sweepDecided(() => true);
    assert.strictEqual(answer('s1', { planId, verdict: 'reject', feedback: 'too big' }), 'not-found');
  })) p++; else f++;

  if (test('sweepDecided sweeps only the sessions the predicate names', () => {
    resetStore();
    const a = waiter(), b = waiter();
    register('gone', PLAN, 60_000, a.resolve);
    register('live', PLAN, 60_000, b.resolve);
    assert.strictEqual(sweepDecided(sessionId => sessionId === 'gone'), 1);
    assert.deepStrictEqual(a.results, [{ status: 'dismissed' }]);
    assert.strictEqual(b.results.length, 0);
    assert.deepStrictEqual([...planSessionIds()], ['live']);
  })) p++; else f++;

  /* ----------------------------------------------------- idle auto-release */

  if (await testAsync('reapIdle releases a held plan when you are back at the keyboard', async () => {
    await inTmpCwdAsync(async () => {
      resetStore();
      setSettings({ idleSecs: 60 });
      const w = waiter();
      register('s1', PLAN, 60_000, w.resolve);
      setIdleReader(() => 3); // 3s idle < 60s threshold
      try {
        assert.strictEqual(await reapIdle(), 1);
        assert.deepStrictEqual(w.results, [{ status: 'released' }]);
        assert.strictEqual(getPendingPlan('s1'), null);
      } finally {
        setIdleReader(null);
      }
    });
  })) p++; else f++;

  if (await testAsync('reapIdle leaves a held plan alone while still away', async () => {
    await inTmpCwdAsync(async () => {
      resetStore();
      setSettings({ idleSecs: 60 });
      const w = waiter();
      register('s1', PLAN, 60_000, w.resolve);
      setIdleReader(() => 9999); // 9999s idle >= 60s threshold
      try {
        assert.strictEqual(await reapIdle(), 0);
        assert.strictEqual(w.results.length, 0);
      } finally {
        setIdleReader(null);
      }
    });
  })) p++; else f++;

  if (await testAsync('unreadable idle never auto-releases a plan (Docker/non-macOS)', async () => {
    await inTmpCwdAsync(async () => {
      resetStore();
      setSettings({ idleSecs: 60 });
      const w = waiter();
      register('s1', PLAN, 60_000, w.resolve);
      setIdleReader(() => null); // unreadable idle
      try {
        assert.strictEqual(await reapIdle(), 0);
        assert.strictEqual(w.results.length, 0);
      } finally {
        setIdleReader(null);
      }
    });
  })) p++; else f++;

  if (await testAsync('reapIdle returns 0 when idleSecs is 0 (idle check disabled)', async () => {
    await inTmpCwdAsync(async () => {
      resetStore();
      setSettings({ idleSecs: 0 });
      const w = waiter();
      register('s1', PLAN, 60_000, w.resolve);
      setIdleReader(() => 3);
      try {
        assert.strictEqual(await reapIdle(), 0);
        assert.strictEqual(w.results.length, 0);
      } finally {
        setIdleReader(null);
      }
    });
  })) p++; else f++;

  if (await testAsync('reapIdle with nothing held never reads idle', async () => {
    await inTmpCwdAsync(async () => {
      resetStore();
      setSettings({ idleSecs: 60 });
      let reads = 0;
      setIdleReader(() => { reads++; return 3; });
      try {
        assert.strictEqual(await reapIdle(), 0);
        assert.strictEqual(reads, 0);
      } finally {
        setIdleReader(null);
      }
    });
  })) p++; else f++;

  if (await testAsync('reapIdle releases every held plan, not just the first', async () => {
    await inTmpCwdAsync(async () => {
      resetStore();
      setSettings({ idleSecs: 60 });
      const a = waiter(), b = waiter();
      register('s1', PLAN, 60_000, a.resolve);
      register('s2', PLAN, 60_000, b.resolve);
      setIdleReader(() => 3);
      try {
        assert.strictEqual(await reapIdle(), 2);
        assert.deepStrictEqual(a.results, [{ status: 'released' }]);
        assert.deepStrictEqual(b.results, [{ status: 'released' }]);
        assert.deepStrictEqual([...planSessionIds()], []);
      } finally {
        setIdleReader(null);
      }
    });
  })) p++; else f++;

  resetStore();
  console.log('\nPassed: ' + p + '  Failed: ' + f + '\n');
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) run().then(f => process.exit(f > 0 ? 1 : 0));
