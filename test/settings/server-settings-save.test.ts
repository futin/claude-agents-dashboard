/**
 * `client/src/lib/serverSettingsSave.ts`: what one `POST /api/settings` leaves on the Settings page — the failure line, the 403 flags, the settings to show —
 * and the in-flight multiset behind each row's `saving…`. `useServerSettings` only applies these. Pure, so no React and no DOM.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ServerSettings } from '../../shared/types.js';
import type { WriteResult } from '../../client/src/lib/postWrite.js';
import { acceptSnapshot, addSavingKeys, removeSavingKeys, settingsSaveOutcome } from '../../client/src/lib/serverSettingsSave.js';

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

  // settingsSaveOutcome: the 403 mapping, the 2xx clear, the echoed body
  check(test('outcome: a bad-token 403 sets needsToken, clears readOnly, and has no failure line', () => {
    assert.deepStrictEqual(settingsSaveOutcome(result({ status: 403, ok: false, refusal: 'token' })),
      { saveError: null, flags: { needsToken: true, readOnly: false }, state: null });
  }));
  check(test('outcome: a read-only 403 sets readOnly and clears needsToken', () => {
    assert.deepStrictEqual(settingsSaveOutcome(result({ status: 403, ok: false, refusal: 'read-only' })),
      { saveError: null, flags: { needsToken: false, readOnly: true }, state: null });
  }));
  check(test("outcome: a 2xx clears both flags and shows the server's echoed body, not the request", () => {
    assert.deepStrictEqual(settingsSaveOutcome(result({ body: ECHO })), { saveError: null, flags: { needsToken: false, readOnly: false }, state: ECHO });
  }));
  check(test('outcome: a 2xx whose body is not settings still clears both flags but shows nothing new', () => {
    assert.deepStrictEqual(settingsSaveOutcome(result({ body: { ok: true } })), { saveError: null, flags: { needsToken: false, readOnly: false }, state: null });
  }));
  check(test('outcome: a 400 or no answer leaves the flags alone and says why', () => {
    const bad = settingsSaveOutcome(result({ status: 400, ok: false, body: ECHO }));
    assert.deepStrictEqual([bad.flags, bad.state], [null, null]);
    assert.strictEqual(bad.saveError, 'The server refused that value — the setting was not saved.');
    const none = settingsSaveOutcome(result({ status: 0, ok: false }));
    assert.deepStrictEqual([none.flags, none.state], [null, null]);
    assert.strictEqual(none.saveError, "Couldn't reach the server — the setting was not saved.");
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

  check(test('useServerSettings: the mount GET is ordered with the saves through acceptSnapshot', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const src = fs.readFileSync(path.join(root, 'client', 'src', 'hooks', 'useServerSettings.ts'), 'utf8');
    const mount = src.slice(src.indexOf('useEffect('), src.indexOf('const save = useCallback'));
    assert.ok(mount.length > 0, 'mount effect not found in useServerSettings.ts');
    assert.match(mount, /\+\+issued\.current/, 'the mount GET takes no number from the save counter');
    assert.match(mount, /acceptSnapshot\(applied\.current,\s*seq\)/, 'the mount GET applies its body without acceptSnapshot');
  }));

  console.log(`\nserver-settings-save: ${pass}/${total} passed`);
  return total - pass;
}
