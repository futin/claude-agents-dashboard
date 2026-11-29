import assert from 'node:assert';

import { NETWORK_TEXT, type WriteResult } from '../../client/src/lib/postWrite.js';
import { stopControl, stopOutcome } from '../../client/src/lib/stopControl.js';
import { READ_ONLY_TEXT } from '../../client/src/lib/writeRefusal.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== stopControl.ts ===\n');
  let p = 0, f = 0;

  if (test('no stopState renders nothing — the post-restart orphan case', () => {
    // The server holds no handle for the session, so a button could only fail.
    // Absent, not false: see `Session.stopState`.
    assert.deepStrictEqual(stopControl(undefined, false), { render: false });
    // And an armed confirm from a previous poll cannot conjure one back.
    assert.deepStrictEqual(stopControl(undefined, true), { render: false });
  })) p++; else f++;

  if (test('ready, not confirming: the primary label only arms, and sends nothing', () => {
    const view = stopControl('ready', false);
    assert.strictEqual(view.render, true);
    if (!view.render) return;
    assert.strictEqual(view.label, 'Stop session');
    assert.strictEqual(view.arms, true);
    assert.strictEqual(view.cancel, false);
    assert.strictEqual(view.badge, null);
  })) p++; else f++;

  if (test('ready, confirming: the confirm pair, sending the NON-force stop', () => {
    const view = stopControl('ready', true);
    assert.strictEqual(view.render, true);
    if (!view.render) return;
    assert.strictEqual(view.label, 'Really stop?');
    assert.strictEqual(view.arms, false, 'the second tap must actually send');
    assert.strictEqual(view.cancel, true, 'a destructive confirm needs a way out');
    // The graceful path in both ready states — force is never reachable from here.
    assert.strictEqual(view.force, false);
  })) p++; else f++;

  if (test('stopping: a visible badge plus force, with no confirm step reachable', () => {
    for (const confirming of [false, true]) {
      const view = stopControl('stopping', confirming);
      assert.strictEqual(view.render, true);
      if (!view.render) return;
      // Real text, because a `title` attribute never appears on touch — and the
      // phone is the surface this control exists for.
      assert.strictEqual(view.badge, 'stopping…');
      assert.strictEqual(view.label, 'Force stop');
      assert.strictEqual(view.force, true);
      assert.strictEqual(view.arms, false);
      // `confirming` is ignored here on purpose: the graceful stop was already
      // confirmed and sent, so a stale flag must not resurrect an arming step.
      assert.strictEqual(view.cancel, false, `confirming=${confirming} must not reach the confirm pair`);
    }
  })) p++; else f++;

  // stopOutcome: what one stop POST's result does to useStopSession's state.
  const res = (status: number, refusal: WriteResult['refusal'] = null, body: unknown = undefined): WriteResult =>
    ({ status, ok: status >= 200 && status < 300, refusal, body });

  if (test('stopOutcome: a network failure shows NETWORK_TEXT and leaves needsToken as it was', () => {
    const out = stopOutcome({ status: 0, ok: false, refusal: null, body: undefined });
    assert.deepStrictEqual(out, { stopped: false, error: NETWORK_TEXT });
    assert.ok(!('needsToken' in out));
  })) p++; else f++;

  if (test('stopOutcome: a token 403 asks for the token with no error; a read-only 403 shows READ_ONLY_TEXT', () => {
    assert.deepStrictEqual(stopOutcome(res(403, 'token')), { stopped: false, error: null, needsToken: true });
    assert.deepStrictEqual(stopOutcome(res(403, 'read-only')), { stopped: false, error: READ_ONLY_TEXT, needsToken: false });
  })) p++; else f++;

  if (test('stopOutcome: 200 stops; any other status shows the server\'s error, else "Stop failed (<status>)."', () => {
    assert.deepStrictEqual(stopOutcome(res(200)), { stopped: true, error: null, needsToken: false });
    assert.deepStrictEqual(stopOutcome(res(404, null, { error: 'no handle for that session' })),
      { stopped: false, error: 'no handle for that session', needsToken: false });
    assert.deepStrictEqual(stopOutcome(res(500)), { stopped: false, error: 'Stop failed (500).', needsToken: false });
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
