/** `server/lib/read-fault.ts`: which caught errors say something about the file, over the errors Node and `JSON.parse` really throw. */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readFault, readRefused } from '../../server/lib/read-fault.js';
import { emfile } from '../fs-bytes.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const thrownBy = (fn: () => unknown): unknown => { try { fn(); } catch (e) { return e; } throw new Error('did not throw'); };

export function run(): number {
  console.log('\n=== read-fault.ts ===\n');
  let p = 0, f = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-fault-'));
  const file = path.join(dir, 'f');
  fs.writeFileSync(file, '{');

  if (test('no file, and a folder on the way that is a file: missing', () => {
    assert.strictEqual(readFault(thrownBy(() => fs.readFileSync(path.join(dir, 'gone')))), 'missing');
    assert.strictEqual(readFault(thrownBy(() => fs.readFileSync(path.join(file, 'x')))), 'missing');
  })) p++; else f++;

  if (test('a read the system refused: failed', () => {
    assert.strictEqual(readFault(emfile('/x')), 'failed');
    for (const code of ['EACCES', 'EIO', 'ENFILE', 'E2BIG']) assert.strictEqual(readFault(Object.assign(new Error(code), { code })), 'failed', code);
    for (const errno of [-116, -122]) { // ESTALE and EDQUOT, on Linux
      const code = `Unknown system error ${errno}`;
      assert.strictEqual(readFault(Object.assign(new Error(code), { errno, code, syscall: 'read' })), 'failed', 'an error Node has no name for');
    }
  })) p++; else f++;

  if (test('refused for want of permission, which waiting does not cure: only EACCES and EPERM', () => {
    for (const code of ['EACCES', 'EPERM']) assert.strictEqual(readRefused(Object.assign(new Error(code), { code })), true, code);
    for (const e of [emfile('/x'), { code: 'EIO' }, { code: 'ENOENT' }, new SyntaxError('x'), null]) assert.strictEqual(readRefused(e), false, String(e));
  })) p++; else f++;

  if (test('content that is no use, a folder in the file’s place, an error of Node itself, and anything thrown without a code: unusable', () => {
    assert.strictEqual(readFault(thrownBy(() => JSON.parse('{'))), 'unusable');
    assert.strictEqual(readFault(thrownBy(() => fs.readFileSync(dir))), 'unusable', 'EISDIR');
    assert.strictEqual(readFault(thrownBy(() => Buffer.alloc(-1))), 'unusable', 'ERR_OUT_OF_RANGE');
    for (const e of [new TypeError('x'), null, undefined, 'E', { code: 5 }]) assert.strictEqual(readFault(e), 'unusable', String(e));
  })) p++; else f++;

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
