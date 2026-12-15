/**
 * `refusalKind`: tell a read-only network apart from a token refusal, and both apart from the pinned-project 403, off the 403's status and body alone.
 * `refusalFlags`: what each kind sets. `needsTokenText`: the one token sentence.
 */

import assert from 'node:assert';

import type { RequestGuardError } from '../../shared/types.js';
import { READ_ONLY_TEXT, guardRefusalText, needsTokenText, refusalFlags, refusalKind } from '../../client/src/lib/writeRefusal.js';

const GUARD_ERRORS: RequestGuardError[] = ['host not allowed — add it to ALLOWED_HOSTS (docs/subsystems/remote-access.md)', 'cross-site request refused'];

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== write refusal kind (client/src/lib/writeRefusal.ts) ===\n');
  const results = [
    test('a 403 with the read-only body is read-only', () => {
      assert.equal(refusalKind(403, { error: 'read-only from this network' }), 'read-only');
    }),
    test('a 403 with bad token is a token refusal', () => {
      assert.equal(refusalKind(403, { error: 'bad token' }), 'token');
    }),
    test('a 403 with no readable body is a token refusal, as before this change', () => {
      assert.equal(refusalKind(403, undefined), 'token');
    }),
    test('a bare string body is not the read-only shape', () => {
      assert.equal(refusalKind(403, 'read-only from this network'), 'token');
    }),
    test('the match is exact, case included', () => {
      assert.equal(refusalKind(403, { error: 'Read-only from this network' }), 'token');
    }),
    test('the pinned-project 403 is not a refusal: the write gate passed, and no token fixes it', () => {
      assert.equal(refusalKind(403, { error: 'not a pinned project' }), null);
    }),
    test('the request guard 403s are not token refusals: no token fixes a host or a cross-site refusal', () => {
      for (const error of GUARD_ERRORS) assert.equal(refusalKind(403, { error }), null, error);
    }),
    test('guardRefusalText returns the guard string for both guard bodies', () => {
      for (const error of GUARD_ERRORS) assert.equal(guardRefusalText({ error }), error);
    }),
    test('guardRefusalText is null for every other body', () => {
      for (const body of [{ error: 'bad token' }, { error: 'read-only from this network' }, { error: 'not a pinned project' }, { error: 'something else' },
        {}, null, undefined, 'cross-site request refused']) {
        assert.equal(guardRefusalText(body), null, JSON.stringify(body));
      }
    }),
    test('an unknown 403 body is still a token refusal', () => {
      assert.equal(refusalKind(403, { error: 'something else' }), 'token');
    }),
    test('any status but 403 is not a refusal', () => {
      assert.equal(refusalKind(404, { error: 'read-only from this network' }), null);
      assert.equal(refusalKind(200, {}), null);
    }),
    test('a token refusal asks for the token and clears read-only', () => {
      assert.deepStrictEqual(refusalFlags('token'), { needsToken: true, readOnly: false });
    }),
    test('a read-only refusal sets read-only and clears the token prompt', () => {
      assert.deepStrictEqual(refusalFlags('read-only'), { needsToken: false, readOnly: true });
    }),
    test('the token sentence names the action and where the token is set', () => {
      assert.equal(needsTokenText('X'), 'X needs the Answer token — set it under Settings › Local › Connection.');
      assert.equal(needsTokenText('X', 'need'), 'X need the Answer token — set it under Settings › Local › Connection.');
    }),
    test('the read-only sentence is the spec copy', () => {
      assert.equal(READ_ONLY_TEXT, 'Read-only from this network: open the dashboard through Tailscale, or set ANSWER_TOKEN.');
    })
  ];
  const ok = results.filter(Boolean).length;
  console.log(`\n  ${ok}/${results.length} passed`);
  return results.length - ok;
}
