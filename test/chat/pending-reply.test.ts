import assert from 'node:assert';

import { afterDismiss, afterPoll, afterSend, canSend, replyDraftHeld, replyOutcome, replyRefusedText } from '../../client/src/lib/pendingReply.js';
import type { WriteResult } from '../../client/src/lib/postWrite.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** A `WriteResult` for `status`; `refusal` as `postWrite` would classify it. */
function result(status: number, refusal: WriteResult['refusal'] = null, body: unknown = undefined): WriteResult {
  return { status, ok: status >= 200 && status < 300, refusal, body };
}

export function run(): number {
  console.log('\n=== pendingReply.ts (client) ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean): void => { if (ok) p++; else f++; };

  tally(test('replyOutcome: 200 ok, 403 by refusal, 404/409 gone, everything else error', () => {
    assert.strictEqual(replyOutcome(result(200)), 'ok');
    assert.strictEqual(replyOutcome(result(403, 'read-only')), 'read-only');
    assert.strictEqual(replyOutcome(result(403, 'token')), 'token');
    assert.strictEqual(replyOutcome(result(404)), 'gone');
    assert.strictEqual(replyOutcome(result(409)), 'gone');
    assert.strictEqual(replyOutcome(result(400)), 'error');
    assert.strictEqual(replyOutcome(result(500)), 'error');
    assert.strictEqual(replyOutcome(result(0)), 'error');
  }));

  tally(test('replyRefusedText: a guard 403 gives its text; a gate 403, another status or another body gives null', () => {
    assert.strictEqual(replyRefusedText(result(403, null, { error: 'host not allowed — add it to ALLOWED_HOSTS (docs/subsystems/remote-access.md)' })), 'host not allowed — add it to ALLOWED_HOSTS (docs/subsystems/remote-access.md)');
    assert.strictEqual(replyRefusedText(result(403, null, { error: 'cross-site request refused' })), 'cross-site request refused');
    assert.strictEqual(replyOutcome(result(403, null, { error: 'cross-site request refused' })), 'error', 'a guard 403 is an error outcome');
    assert.strictEqual(replyRefusedText(result(403, 'token', { error: 'bad token' })), null);
    assert.strictEqual(replyRefusedText(result(500, null, { error: 'cross-site request refused' })), null, 'only a 403 is the guard');
    assert.strictEqual(replyRefusedText(result(0)), null);
  }));

  tally(test('afterSend: success clears both flags; a refusal sets its flag and clears the other; only error shows the guard text, every outcome else clears it', () => {
    assert.deepStrictEqual(afterSend('ok', 'sent'), { phase: 'sent', needsToken: false, readOnly: false, refused: null });
    assert.deepStrictEqual(afterSend('ok', 'submitted'), { phase: 'submitted', needsToken: false, readOnly: false, refused: null });
    assert.deepStrictEqual(afterSend('token', 'sent'), { phase: 'idle', needsToken: true, readOnly: false, refused: null });
    assert.deepStrictEqual(afterSend('read-only', 'sent'), { phase: 'idle', readOnly: true, needsToken: false, refused: null });
    assert.deepStrictEqual(afterSend('gone', 'sent'), { phase: 'gone', refused: null });
    assert.deepStrictEqual(afterSend('error', 'sent'), { phase: 'idle', refused: null });
    assert.deepStrictEqual(afterSend('error', 'sent', 'cross-site request refused'), { phase: 'idle', refused: 'cross-site request refused' });
  }));

  tally(test('afterDismiss: a refusal sets only its own flag — the other flag key is absent', () => {
    assert.deepStrictEqual(afterDismiss('ok'), { phase: 'idle', clearPending: true, refused: null });
    assert.deepStrictEqual(afterDismiss('token'), { phase: 'idle', needsToken: true, refused: null });
    assert.ok(!('readOnly' in afterDismiss('token')), 'token dismiss leaves readOnly alone');
    assert.deepStrictEqual(afterDismiss('read-only'), { phase: 'idle', readOnly: true, refused: null });
    assert.ok(!('needsToken' in afterDismiss('read-only')), 'read-only dismiss leaves needsToken alone');
    assert.deepStrictEqual(afterDismiss('gone'), { phase: 'gone', refused: null });
    assert.deepStrictEqual(afterDismiss('error'), { phase: 'idle', refused: null });
    assert.deepStrictEqual(afterDismiss('error', 'cross-site request refused'), { phase: 'idle', refused: 'cross-site request refused' });
  }));

  tally(test('afterPoll: a fresh accepted banner outlives the wait; a new id resets the panel', () => {
    assert.deepStrictEqual(afterPoll('q1', null, 'sent', 'sent'), { phaseFor: 'q1', phase: 'sent', fresh: false });
    assert.deepStrictEqual(afterPoll('q1', null, 'gone', 'sent'), { phaseFor: 'q1', phase: 'idle', fresh: false });
    assert.deepStrictEqual(afterPoll(null, null, 'idle', 'sent'), { phaseFor: null, phase: 'idle', fresh: false });
    assert.deepStrictEqual(afterPoll('q1', 'q2', 'sent', 'sent'), { phaseFor: 'q2', phase: 'idle', fresh: true });
    assert.deepStrictEqual(afterPoll('q1', 'q1', 'submitting', 'sent'), { phaseFor: 'q1', phase: 'submitting', fresh: false });
  }));

  tally(test('canSend: needs something pending, no POST out, and non-blank text when text is given', () => {
    const pending = { messageId: 'm1' };
    assert.strictEqual(canSend(null, 'idle'), false);
    assert.strictEqual(canSend(pending, 'submitting'), false);
    assert.strictEqual(canSend(pending, 'idle', '  '), false);
    assert.strictEqual(canSend(pending, 'idle', 'x'), true);
    assert.strictEqual(canSend(pending, 'idle'), true);
  }));

  tally(test('replyDraftHeld: non-blank text in a live composer holds, a submitting POST included; gone, sent, blank or nothing pending does not', () => {
    const pending = { messageId: 'm1' };
    assert.strictEqual(replyDraftHeld(null, 'idle', 'hi'), false);
    assert.strictEqual(replyDraftHeld(undefined, 'idle', 'hi'), false);
    assert.strictEqual(replyDraftHeld(pending, 'idle', 'hi'), true);
    // Unlike canSend: the text is still in the box while the POST is out.
    assert.strictEqual(replyDraftHeld(pending, 'submitting', 'hi'), true);
    assert.strictEqual(replyDraftHeld(pending, 'sent', 'hi'), false);
    assert.strictEqual(replyDraftHeld(pending, 'gone', 'hi'), false);
    assert.strictEqual(replyDraftHeld(pending, 'idle', ''), false);
    assert.strictEqual(replyDraftHeld(pending, 'idle', '  \n\t'), false);
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
