/**
 * git-sync's SKILL.md tells a question nobody answered from one the user skipped by the words the server sends (`pending.ts` unansweredReason): the first
 * plans the preset, the second keeps everything. Reworded on one side only, a click on Sync with nobody there would clean up nothing, or a skip would
 * delete branches. This holds the two together.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { answer, cancel, register, resetStore, unheldResult } from '../../server/lib/pending.js';
import type { WaitResult } from '../../shared/types.js';

const SKILL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugin', 'skills', 'git-sync', 'SKILL.md');
const NOBODY = 'Nobody answered this question on the dashboard';
const SKIPPED = 'The user skipped this question on the dashboard';

async function test(name: string, fn: () => void | Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export async function run(): Promise<number> {
  console.log('\n=== unanswered-question prose ===\n');
  let p = 0, f = 0;
  const none = (): void => undefined;

  if (await test('the server opens every "nobody answered" with the same words, and a skip with others', async () => {
    resetStore();
    const late = await new Promise<WaitResult>(done => { register('s1', [], 5, done, true); });
    assert.ok(late.unansweredReason?.startsWith(NOBODY), late.unansweredReason);
    cancel('s2', register('s2', [], 60_000, none, true));
    assert.ok(unheldResult('s2')?.unansweredReason?.startsWith(NOBODY), 'a question that was not held');
    let skipped: WaitResult | undefined;
    answer('s3', { questionId: register('s3', [], 60_000, r => { skipped = r; }, true), dismiss: true });
    assert.ok(skipped?.unansweredReason?.startsWith(SKIPPED), skipped?.unansweredReason);
    resetStore();
  })) p++; else f++;

  if (await test('git-sync\'s SKILL.md names both', () => {
    const text = fs.readFileSync(SKILL, 'utf8').replace(/\s+/g, ' ');
    assert.ok(text.includes(`\`${NOBODY}\``), NOBODY);
    assert.ok(text.includes(`\`${SKIPPED}\``), SKIPPED);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed\n`);
  return f;
}
