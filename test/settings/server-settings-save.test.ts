/**
 * `client/src/lib/serverSettingsSave.ts`: what one `POST /api/settings` leaves on the Settings page — why it was refused, for which keys, the settings to
 * show — and the in-flight multiset behind each row's `saving…`. `useServerSettings` only applies these. Pure, so no React and no DOM.
 */
import assert from 'node:assert';

import type { ServerSettings } from '../../shared/types.js';
import type { WriteResult } from '../../client/src/lib/postWrite.js';
import {
  acceptSnapshot, addSavingKeys, applyRefusal, distinctRefusals, removeSavingKeys, settingsSaveOutcome, type SaveRefusal
} from '../../client/src/lib/serverSettingsSave.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const result = (over: Partial<WriteResult>): WriteResult => ({ status: 200, ok: true, refusal: null, body: undefined, ...over });
const ECHO = { idleSecs: 120, answerSecs: 45 } as ServerSettings;

export function run(): number {
  let pass = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) pass++; };

  // The in-flight multiset
  check(test('saving keys: the first of two overlapping saves of one key finishing leaves the second still saving', () => {
    let inFlight = addSavingKeys([], ['idleSecs']);
    inFlight = addSavingKeys(inFlight, ['idleSecs']);
    inFlight = removeSavingKeys(inFlight, ['idleSecs']);
    assert.deepStrictEqual(inFlight, ['idleSecs']);
    assert.deepStrictEqual(removeSavingKeys(inFlight, ['idleSecs']), []);
  }));
  check(test('saving keys: a save of one key never clears another key in flight', () => {
    const inFlight = addSavingKeys(addSavingKeys([], ['notify']), ['answerSecs']);
    assert.deepStrictEqual(removeSavingKeys(inFlight, ['notify']), ['answerSecs']);
  }));
  check(test('saving keys: removing a key not in flight is a no-op, and the input is never mutated', () => {
    const inFlight = Object.freeze(['idleSecs']);
    assert.deepStrictEqual(removeSavingKeys(inFlight, ['answerSecs']), ['idleSecs']);
    assert.deepStrictEqual(addSavingKeys(inFlight, ['idleSecs', 'answerSecs']), ['idleSecs', 'idleSecs', 'answerSecs']);
  }));

  // settingsSaveOutcome: the refusal mapping, the echoed body
  check(test('outcome: a bad-token 403 and a read-only 403 are each their own kind, with no text of their own', () => {
    assert.deepStrictEqual(settingsSaveOutcome(result({ status: 403, ok: false, refusal: 'token' })), { refusal: { kind: 'token' }, state: null });
    assert.deepStrictEqual(settingsSaveOutcome(result({ status: 403, ok: false, refusal: 'read-only' })), { refusal: { kind: 'read-only' }, state: null });
  }));
  check(test("outcome: a 2xx is no refusal and shows the server's echoed body, not the request", () => {
    assert.deepStrictEqual(settingsSaveOutcome(result({ body: ECHO })), { refusal: null, state: ECHO });
  }));
  check(test('outcome: a 2xx whose body is not settings is still no refusal but shows nothing new', () => {
    assert.deepStrictEqual(settingsSaveOutcome(result({ body: { ok: true } })), { refusal: null, state: null });
  }));
  check(test('outcome: a 400, a 500 or no answer says why, and never shows the body', () => {
    for (const [status, text] of [
      [400, 'The server refused that value — the setting was not saved.'],
      [500, "Couldn't save the setting (HTTP 500)."],
      [0, "Couldn't reach the server — the setting was not saved."]
    ] as const) {
      assert.deepStrictEqual(settingsSaveOutcome(result({ status, ok: false, body: ECHO })), { refusal: { kind: 'failed', text }, state: null });
    }
  }));

  check(test('outcome: a 2xx with persisted: false shows the reply and holds not-on-disk; persisted: true holds nothing (#1012)', () => {
    const body = { ...ECHO, persisted: false };
    assert.deepStrictEqual(settingsSaveOutcome(result({ body })), { refusal: { kind: 'not-on-disk' }, state: body });
    const stored = { ...ECHO, persisted: true };
    assert.deepStrictEqual(settingsSaveOutcome(result({ body: stored })), { refusal: null, state: stored });
  }));

  // applyRefusal: which keys an outcome sets and clears
  const TOKEN: SaveRefusal = { kind: 'token' }, READ_ONLY: SaveRefusal = { kind: 'read-only' };
  const GUARD: SaveRefusal = { kind: 'guard', text: 'cross-site request refused' }, FAILED: SaveRefusal = { kind: 'failed', text: 'boom' };
  check(test('refusals: each kind is held under the keys of its own save, and replaces only what those keys held', () => {
    for (const refusal of [TOKEN, READ_ONLY, GUARD, FAILED]) {
      assert.deepStrictEqual(applyRefusal({}, ['idleSecs', 'answerSecs'], refusal), { idleSecs: refusal, answerSecs: refusal });
      assert.deepStrictEqual(applyRefusal({ notify: TOKEN, idleSecs: FAILED }, ['idleSecs'], refusal), { notify: TOKEN, idleSecs: refusal });
    }
  }));
  check(test('refusals: a save that lands clears every 403, whichever key holds it — the network and the token are the whole page’s', () => {
    assert.deepStrictEqual(applyRefusal({ notify: TOKEN, gitFetchSecs: READ_ONLY, idleSecs: GUARD }, ['trustTailnet'], null), {});
  }));
  check(test('refusals: a save that lands clears a failed save only of its own keys', () => {
    const held = Object.freeze({ gitFetchSecs: FAILED, trustTailnet: FAILED, notify: TOKEN });
    assert.deepStrictEqual(applyRefusal(held, ['trustTailnet'], null), { gitFetchSecs: FAILED });
  }));

  const NOT_ON_DISK: SaveRefusal = { kind: 'not-on-disk' };
  check(test('refusals: a save that is not on disk is held under its own keys and clears a 403 held elsewhere, as any accepted write does (#1012)', () => {
    assert.deepStrictEqual(applyRefusal({ idleSecs: TOKEN }, ['trustTailnet'], NOT_ON_DISK), { trustTailnet: NOT_ON_DISK });
    assert.deepStrictEqual(applyRefusal({ gitFetchSecs: NOT_ON_DISK }, ['trustTailnet'], NOT_ON_DISK), { gitFetchSecs: NOT_ON_DISK, trustTailnet: NOT_ON_DISK });
  }));
  check(test('refusals: a save that reaches the disk clears not-on-disk under every key, because it stores the whole file; a refused one clears none', () => {
    const held = Object.freeze({ trustTailnet: NOT_ON_DISK, gitFetchSecs: NOT_ON_DISK });
    assert.deepStrictEqual(applyRefusal(held, ['notify'], null), {});
    assert.deepStrictEqual(applyRefusal(held, ['notify'], TOKEN), { ...held, notify: TOKEN });
  }));
  check(test('refusals: a failed save of another setting outlasts both a save that is not on disk and one that is', () => {
    const held = applyRefusal({ idleSecs: FAILED }, ['trustTailnet'], NOT_ON_DISK);
    assert.deepStrictEqual(held, { idleSecs: FAILED, trustTailnet: NOT_ON_DISK });
    assert.deepStrictEqual(applyRefusal(held, ['notify'], null), { idleSecs: FAILED });
  }));

  // distinctRefusals: what one card draws
  check(test('card: two keys holding the same line draw it once, two different lines both draw, and none draws nothing', () => {
    assert.deepStrictEqual(distinctRefusals([TOKEN, TOKEN]), [TOKEN]);
    assert.deepStrictEqual(distinctRefusals([FAILED, { ...FAILED }]), [FAILED]);
    assert.deepStrictEqual(distinctRefusals([FAILED, null, READ_ONLY]), [FAILED, READ_ONLY]);
    assert.deepStrictEqual(distinctRefusals([null, null]), []);
  }));
  check(test('card: a line already drawn in it is left out by what it says, not by its kind; another line stays', () => {
    assert.deepStrictEqual(distinctRefusals([READ_ONLY], READ_ONLY), []);
    assert.deepStrictEqual(distinctRefusals([GUARD], { kind: 'failed', text: 'cross-site request refused' }), []);
    assert.deepStrictEqual(distinctRefusals([READ_ONLY], TOKEN), [READ_ONLY]);
    assert.deepStrictEqual(distinctRefusals([FAILED], { kind: 'failed', text: 'other' }), [FAILED]);
  }));

  // Overlapping saves: only a snapshot newer than the one on screen is applied
  check(test('acceptSnapshot: an answer sent later than the one shown applies; an older or the same one is dropped', () => {
    assert.strictEqual(acceptSnapshot(0, 1), true);
    assert.strictEqual(acceptSnapshot(1, 2), true);
    assert.strictEqual(acceptSnapshot(2, 1), false);
    assert.strictEqual(acceptSnapshot(2, 2), false);
  }));

  // #679: the mount GET takes a number from the saves' counter, so whichever lands first, the newer snapshot wins.
  check(test('acceptSnapshot: a mount GET (1) answering after a save (2) is dropped; answering before it, the save still applies', () => {
    const GET = 1, SAVE = 2;
    assert.strictEqual(acceptSnapshot(SAVE, GET), false, 'save answered first: the older GET must not overwrite it');
    assert.strictEqual(acceptSnapshot(GET, SAVE), true, 'GET answered first: the save that follows must still apply');
    assert.strictEqual(acceptSnapshot(0, GET), true, 'no save landed (or it failed): the GET applies');
  }));

  console.log(`\nserver-settings-save: ${pass}/${total} passed`);
  return total - pass;
}
