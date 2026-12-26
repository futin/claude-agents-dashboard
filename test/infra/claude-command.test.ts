/** `claudeCommand` (`server/lib/config.ts`): the one answer to which `claude` signs an account in and renews a login. */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { claudeCommand, loadConfig, resetEnvBaseline } from '../../server/lib/config.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

export function run(): number {
  console.log('\n=== claude command ===\n');
  let p = 0, f = 0;

  if (test('the configured CLAUDE_BIN, or `claude` on PATH when that is empty', () => {
    assert.strictEqual(claudeCommand({ claudeBin: '/opt/claude' }), '/opt/claude');
    assert.strictEqual(claudeCommand({ claudeBin: '' }), 'claude');
  })) p++; else f++;

  if (test('a value loadConfig trimmed, and one that was only spaces', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-command-'));
    const saved = process.env.CLAUDE_BIN; // it beats the file
    try {
      for (const [value, want] of [['  /opt/claude  ', '/opt/claude'], ['   ', 'claude']] as const) {
        process.env.CLAUDE_BIN = value;
        assert.strictEqual(claudeCommand(loadConfig({ envPath: path.join(dir, '.env') })), want);
      }
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_BIN; else process.env.CLAUDE_BIN = saved;
      resetEnvBaseline();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
