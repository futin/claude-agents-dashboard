/**
 * `client/src/lib/answerWindow.ts` — when the Settings answer window outgrows the installed hook timeout — and its tie to `scripts/install-hooks.sh`.
 *
 * The client cannot import the installer, so `HOOK_TIMEOUT_SECS` is a copy: this suite reads the installer's `ENTRIES` rows and fails the moment a holding
 * hook's timeout and the constant part. A source guard keeps `SettingsView.tsx` on the helpers instead of its own literals.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  HOOK_TIMEOUT_MARGIN_SECS, HOOK_TIMEOUT_SECS, MAX_COVERED_ANSWER_SECS, needsHookTimeoutRaise, requiredHookTimeout
} from '../../client/src/lib/answerWindow.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INSTALLER = path.join(REPO, 'scripts', 'install-hooks.sh');
const SETTINGS_VIEW = path.join(REPO, 'client', 'src', 'components', 'settings', 'SettingsView.tsx');
const HOLDING_HOOKS = ['ask-remote.sh', 'plan-remote.sh', 'stop-notify.sh'];

async function ok(name: string, fn: () => void | Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/**
 * The installer's `ENTRIES` rows as installed name → timeouts. A row is `<event>|<matcher>|<name>|<timeout>` and the matcher may itself hold `|`, so the
 * name and timeout are read from the end, the way the installer splits it.
 */
export function entryTimeouts(src: string): Map<string, number[]> {
  const block = src.match(/^ENTRIES="\n([\s\S]*?)^"/m);
  if (!block) throw new Error('no ENTRIES="…" block in install-hooks.sh');
  const out = new Map<string, number[]>();
  for (const line of block[1].split('\n')) {
    const fields = line.trim().split('|');
    if (fields.length < 4) continue;
    const name = fields[fields.length - 2];
    out.set(name, [...(out.get(name) ?? []), Number(fields[fields.length - 1])]);
  }
  return out;
}

export async function run(): Promise<number> {
  console.log('\n=== answerWindow.ts: answer window vs installed hook timeout ===\n');
  let p = 0, f = 0;

  if (await ok('needsHookTimeoutRaise: 600 and 615 false, 616 and 1800 true', () => {
    assert.deepStrictEqual([600, 615, 616, 1800].map(needsHookTimeoutRaise), [false, false, true, true]);
  })) p++; else f++;

  if (await ok('requiredHookTimeout(620) is 635, and the covered maximum is 615', () => {
    assert.strictEqual(requiredHookTimeout(620), 635);
    assert.strictEqual(HOOK_TIMEOUT_MARGIN_SECS, 15);
    assert.strictEqual(MAX_COVERED_ANSWER_SECS, 615);
  })) p++; else f++;

  if (await ok(`install-hooks.sh installs ${HOLDING_HOOKS.join(', ')} with timeout HOOK_TIMEOUT_SECS (${HOOK_TIMEOUT_SECS})`, () => {
    const timeouts = entryTimeouts(fs.readFileSync(INSTALLER, 'utf8'));
    for (const hook of HOLDING_HOOKS) {
      assert.deepStrictEqual(timeouts.get(hook), [HOOK_TIMEOUT_SECS], `${hook}'s ENTRIES timeout`);
    }
  })) p++; else f++;

  if (await ok('entryTimeouts reads a row whose matcher holds | from the end', () => {
    const t = entryTimeouts('ENTRIES="\nPreToolUse|Bash|Edit|x.sh|640\nStop||y.sh|5\n"\n');
    assert.deepStrictEqual([...t.entries()], [['x.sh', [640]], ['y.sh', [5]]]);
  })) p++; else f++;

  if (await ok('SettingsView.tsx has no answerSecs > 600 or answerSecs + 15 of its own', () => {
    const src = fs.readFileSync(SETTINGS_VIEW, 'utf8');
    assert.ok(!src.includes('answerSecs > 600'), 'answerSecs > 600 is back');
    assert.ok(!src.includes('answerSecs + 15'), 'answerSecs + 15 is back');
    assert.match(src, /needsHookTimeoutRaise\(server\.state\.answerSecs\)/);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
