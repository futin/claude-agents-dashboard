import assert from 'node:assert';

import { appendTranscript, fmtElapsed, micErrorMessage, pickMimeType, transcribeErrorText } from '../../client/src/lib/dictation.js';
import { READ_ONLY_TEXT } from '../../client/src/lib/writeRefusal.js';

/** The exact body the server sends a write from a read-only network. */
const READ_ONLY_BODY = { error: 'read-only from this network' };

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== dictation.ts (client) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  check(test('appends to existing text with a single space', () => {
    assert.equal(appendTranscript('first thought', 'second thought', 4000), 'first thought second thought');
  }));

  check(test('an empty composer takes the transcript verbatim', () => {
    assert.equal(appendTranscript('', 'hello', 4000), 'hello');
    assert.equal(appendTranscript('   ', 'hello', 4000), 'hello');
  }));

  check(test('an empty transcript leaves the composer untouched', () => {
    assert.equal(appendTranscript('keep me', '', 4000), 'keep me');
    assert.equal(appendTranscript('keep me', '   ', 4000), 'keep me');
  }));

  check(test('truncates to the cap rather than overflowing maxLength', () => {
    assert.equal(appendTranscript('abcd', 'efgh', 6), 'abcd e');
    assert.equal(appendTranscript('abcdef', 'ghi', 6), 'abcdef');
  }));

  check(test('a first dictation into an empty box is cut to the cap too', () => {
    assert.equal(appendTranscript('', 'abcdefgh', 6), 'abcdef');
  }));

  check(test('a box of only spaces counts as empty, and the cap applies to the trimmed transcript', () => {
    assert.equal(appendTranscript('   ', '  abcdefgh ', 6), 'abcdef');
  }));

  check(test('a first dictation of exactly the cap keeps every character', () => {
    assert.equal(appendTranscript('', 'abcdef', 6), 'abcdef');
  }));

  check(test('fmtElapsed reads as a stopwatch', () => {
    assert.equal(fmtElapsed(0), '0:00');
    assert.equal(fmtElapsed(7), '0:07');
    assert.equal(fmtElapsed(83), '1:23');
    assert.equal(fmtElapsed(120), '2:00');
  }));

  check(test('pickMimeType prefers mp4, falls back to webm, then to nothing', () => {
    assert.equal(pickMimeType(t => t === 'audio/mp4'), 'audio/mp4');
    assert.equal(pickMimeType(t => t === 'audio/webm;codecs=opus'), 'audio/webm;codecs=opus');
    assert.equal(pickMimeType(() => false), '');
  }));

  // Each row offers two neighbours of the order, so the first three fix all of it.
  for (const [supported, expected] of [
    [['audio/mp4', 'audio/webm;codecs=opus'], 'audio/mp4'],
    [['audio/webm;codecs=opus', 'audio/webm'], 'audio/webm;codecs=opus'],
    [['audio/webm', 'audio/ogg'], 'audio/webm'],
    [['audio/ogg'], 'audio/ogg']
  ] as [string[], string][]) {
    check(test(`pickMimeType picks ${expected} when the browser records ${supported.join(' and ')}`, () => {
      assert.equal(pickMimeType(t => supported.includes(t)), expected);
    }));
  }

  check(test('pickMimeType picks audio/mp4 when the browser records everything', () => {
    assert.equal(pickMimeType(() => true), 'audio/mp4');
  }));

  check(test('a denied permission names the settings fix, not a missing device', () => {
    const msg = micErrorMessage({ name: 'NotAllowedError' });
    assert.equal(msg, 'mic blocked — allow it in browser + OS settings');
    assert.equal(micErrorMessage({ name: 'SecurityError' }), msg);
  }));

  check(test('separates no-device from busy-device', () => {
    assert.equal(micErrorMessage({ name: 'NotFoundError' }), 'no microphone found');
    assert.equal(micErrorMessage({ name: 'OverconstrainedError' }), 'no microphone found');
    assert.equal(micErrorMessage({ name: 'NotReadableError' }), 'mic busy in another app');
    assert.equal(micErrorMessage({ name: 'AbortError' }), 'mic busy in another app');
  }));

  check(test('an unmapped rejection still surfaces its DOMException name', () => {
    assert.equal(micErrorMessage({ name: 'TypeError' }), 'microphone unavailable (TypeError)');
  }));

  check(test('a nameless throw falls back to the plain wording', () => {
    assert.equal(micErrorMessage(undefined), 'microphone unavailable');
    assert.equal(micErrorMessage(null), 'microphone unavailable');
    assert.equal(micErrorMessage('boom'), 'microphone unavailable');
    assert.equal(micErrorMessage({}), 'microphone unavailable');
  }));

  // --- transcribeErrorText: useDictation's non-ok branch -----------------

  check(test('a 429 is the single-flight refusal, whatever the body says', () => {
    assert.equal(transcribeErrorText(429, undefined), 'another clip is transcribing');
    assert.equal(transcribeErrorText(429, READ_ONLY_BODY), 'another clip is transcribing');
  }));

  check(test('a read-only 403 says so instead of asking for a token', () => {
    assert.equal(transcribeErrorText(403, READ_ONLY_BODY), READ_ONLY_TEXT);
  }));

  check(test('a request-guard 403 shows the guard text, never the token text', () => {
    for (const error of ['host not allowed — add it to ALLOWED_HOSTS (docs/subsystems/remote-access.md)', 'cross-site request refused']) assert.equal(transcribeErrorText(403, { error }), error);
  }));

  check(test('any other 403 asks for the token', () => {
    assert.equal(transcribeErrorText(403, undefined), 'token needed — tap send to enter it');
    assert.equal(transcribeErrorText(403, { error: 'bad token' }), 'token needed — tap send to enter it');
  }));

  check(test('a 404 remote answers disabled names the pill as the cause', () => {
    assert.equal(transcribeErrorText(404, { error: 'remote answers disabled' }), 'remote answers are off — turn them on to dictate');
  }));

  check(test("any other refusal carrying the server's reason shows it", () => {
    assert.equal(transcribeErrorText(404, { error: 'no transcription engine' }), 'transcription failed: no transcription engine');
    assert.equal(transcribeErrorText(413, { error: 'clip too large' }), 'transcription failed: clip too large');
  }));

  check(test('a failure with no reason, a network one included, is the generic one', () => {
    assert.equal(transcribeErrorText(500, undefined), 'transcription failed');
    assert.equal(transcribeErrorText(413, undefined), 'transcription failed');
    assert.equal(transcribeErrorText(0, undefined), 'transcription failed');
  }));

  console.log(`\n  ${ok}/${total} passed`);
  return total - ok;
}
