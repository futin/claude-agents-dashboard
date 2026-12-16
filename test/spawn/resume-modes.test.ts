/** `resumeLaunchModes` (server/lib/resume-modes.ts): the effort and permission mode a resumed session launches with. `spawn-endpoint.test.ts` holds the same rules end to end. */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resumeLaunchModes } from '../../server/lib/resume-modes.js';
import type { PermissionMode } from '../../shared/types.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const effortRec = (effort: string): object => ({ type: 'assistant', effort, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
const modeRec = (permissionMode: string): object => ({ type: 'user', permissionMode, message: { role: 'user', content: 'go' } });
function transcript(...records: object[]): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cad-rm-')), 's.jsonl');
  fs.writeFileSync(file, records.map(r => JSON.stringify(r) + '\n').join(''));
  return file;
}
const MISSING = path.join(os.tmpdir(), 'cad-rm-no-such-dir', 's.jsonl');

/** The modes for `file` as a request naming nothing asks for them: parse's `auto`, under the default `auto` ceiling. */
const modes = (file: string, over: Partial<Parameters<typeof resumeLaunchModes>[1]> = {}): ReturnType<typeof resumeLaunchModes> =>
  resumeLaunchModes(file, { effort: undefined, permissionModeNamed: false, permissionMode: 'auto', ceiling: 'auto', ...over });

export function run(): number {
  console.log('\n=== resume launch modes (lib/resume-modes.ts) ===\n');
  let p = 0, f = 0;
  const check = (name: string, fn: () => void): void => { if (test(name, fn)) p++; else f++; };

  check('an effort the request names wins over the transcript', () => {
    assert.strictEqual(modes(transcript(effortRec('high')), { effort: 'low' }).effort, 'low');
  });
  check('a request naming both reads no transcript: a path that does not exist still answers', () => {
    const got = modes(MISSING, { effort: 'low', permissionModeNamed: true, permissionMode: 'plan' });
    assert.deepStrictEqual(got, { effort: 'low', permissionMode: 'plan' });
  });
  check('with none named, the transcript\'s last effort is carried', () => {
    assert.strictEqual(modes(transcript(effortRec('low'), effortRec('high'))).effort, 'high');
  });
  check('an effort outside EFFORTS, or none recorded, is undefined', () => {
    assert.strictEqual(modes(transcript(effortRec('bogus'))).effort, undefined);
    assert.strictEqual(modes(transcript(modeRec('plan'))).effort, undefined);
  });

  check('a mode the request names wins over the recorded one', () => {
    assert.strictEqual(modes(transcript(modeRec('plan')), { permissionModeNamed: true, permissionMode: 'acceptEdits' }).permissionMode, 'acceptEdits');
  });
  check('with none named, a recorded plan is kept over parse\'s auto (#674)', () => {
    assert.strictEqual(modes(transcript(modeRec('plan'))).permissionMode, 'plan');
  });
  for (const mode of ['default', 'dontAsk']) {
    check(`a recorded ${mode} resumes at plan (#764)`, () => { assert.strictEqual(modes(transcript(modeRec(mode))).permissionMode, 'plan'); });
  }
  check('a recorded bypassPermissions is clamped to the ceiling', () => {
    const file = transcript(modeRec('bypassPermissions'));
    assert.strictEqual(modes(file).permissionMode, 'auto');
    assert.strictEqual(modes(file, { ceiling: 'bypassPermissions' }).permissionMode, 'bypassPermissions');
  });
  check('no recorded mode, or an unknown one, keeps the parsed mode', () => {
    const parsed: PermissionMode = 'acceptEdits';
    assert.strictEqual(modes(transcript(effortRec('high')), { permissionMode: parsed }).permissionMode, parsed);
    assert.strictEqual(modes(transcript(modeRec('turbo')), { permissionMode: parsed }).permissionMode, parsed);
  });

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
