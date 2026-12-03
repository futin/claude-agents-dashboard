/**
 * `scripts/lib/cli-args.ts` — the one flag reader every `scripts/` audit goes through. `flagValue`, `flagValues` and `parseDays` exit the process on a
 * bad value, so each case runs them in a child: a `.mts` fixture written to a tmpdir outside the repo (a `.ts` there would load under a second transform in
 * `pnpm test:coverage`), which prints what the reader returned as JSON.
 *
 * The bug this pins: a hand-copied `arg()` returned whatever token followed the flag, so `--root --days 7` set the root to `"--days"`, and a trailing `--root`
 * silently fell back to the real `~/.claude/projects`.
 */

import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIB = pathToFileURL(path.join(REPO, 'scripts', 'lib', 'cli-args.ts')).href;

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

type Child = { status: number; stdout: string; stderr: string };

let dir: string | null = null;

/** Run `expr` (an expression over the imported `m`) in a child whose argv carries `args`; it prints `JSON.stringify(expr)`. */
function child(expr: string, ...args: string[]): Child {
  dir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'cli-args-'));
  const file = path.join(dir, `c${Math.random().toString(36).slice(2)}.mts`);
  fs.writeFileSync(file, `const m = await import(${JSON.stringify(LIB)});\nconst v = ${expr};\nconsole.log(JSON.stringify(v ?? null));\n`);
  const r = spawnSync('npx', ['tsx', file, ...args], { cwd: REPO, encoding: 'utf8' });
  return { status: r.status ?? -1, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim() };
}

function ok(r: Child, json: string): void {
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual(r.stdout, json);
  assert.strictEqual(r.stderr, '');
}

function refused(r: Child, message: string): void {
  assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  assert.strictEqual(r.stdout, '', 'nothing printed after the refusal');
  assert.strictEqual(r.stderr, message);
}

export function run(): number {
  console.log('\n=== scripts/lib/cli-args.ts ===\n');
  let p = 0, f = 0;
  const one = "m.flagValue('root')";
  const many = "m.flagValues('root')";
  const days = 'm.parseDays(3)';

  try {
    if (test('flagValue: --root /x is /x', () => ok(child(one, '--root', '/x'), '"/x"'))) p++; else f++;
    if (test('flagValue: absent is undefined, so the caller default applies', () => ok(child(one, '--dir', '/d'), 'null'))) p++; else f++;
    if (test('flagValue: --root --days 7 is refused, never read as "--days"', () =>
      refused(child(one, '--root', '--days', '7'), '--root needs a value, got nothing'))) p++; else f++;
    if (test('flagValue: a trailing --root is refused, never a silent default', () =>
      refused(child(one, '--days', '7', '--root'), '--root needs a value, got nothing'))) p++; else f++;

    if (test('flagValues: every value in order', () => ok(child(many, '--root', '/a', '--root', '/b'), '["/a","/b"]'))) p++; else f++;
    if (test('flagValues: absent is an empty list', () => ok(child(many), '[]'))) p++; else f++;
    if (test('flagValues: one bad occurrence refuses the whole read', () =>
      refused(child(many, '--root', '/a', '--root'), '--root needs a value, got nothing'))) p++; else f++;

    if (test('parseDays: --days 7 is 7', () => ok(child(days, '--days', '7'), '7'))) p++; else f++;
    if (test('parseDays: absent is the fallback', () => ok(child(days), '3'))) p++; else f++;
    if (test('parseDays: --days 7d keeps its message byte-identical', () =>
      refused(child(days, '--days', '7d'), '--days must be a positive whole number, got "7d"'))) p++; else f++;
    if (test('parseDays: --days --root x is "got nothing"', () =>
      refused(child(days, '--days', '--root', 'x'), '--days must be a positive whole number, got nothing'))) p++; else f++;

    if (test('end to end: rates-audit --root --days 7 exits 2 before reading any transcript', () => {
      const r = spawnSync('npx', ['tsx', path.join(REPO, 'scripts', 'rates-audit.ts'), '--root', '--days', '7'], { cwd: REPO, encoding: 'utf8' });
      assert.strictEqual(r.status, 2, (r.stdout ?? '') + (r.stderr ?? ''));
      assert.strictEqual((r.stdout ?? '').trim(), '');
      assert.strictEqual((r.stderr ?? '').trim(), '--root needs a value, got nothing');
    })) p++; else f++;
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
