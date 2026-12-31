/**
 * `scripts/lib/cli-args.ts` — the one flag reader every `scripts/` audit goes through. `flagValue`, `flagValues` and `parseDays` exit the process on a
 * bad value, so each case runs them in a child: a `.mts` fixture written to a tmpdir outside the repo (a `.ts` there would load under a second transform in
 * `pnpm test:coverage`), which prints what the reader returned as JSON.
 *
 * The bug this pins: a hand-copied `arg()` returned whatever token followed the flag, so `--root --days 7` set the root to `"--days"`, and a trailing `--root`
 * silently fell back to the real `~/.claude/projects`.
 *
 * `argProblem`, the check for an unknown or repeated argument, is pure and runs in this process; each audit's use of it runs end to end.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { argProblem } from '../../scripts/lib/cli-args.js';
import { runTsx } from '../tsx-child.js';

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
  const r = runTsx([file, ...args], { cwd: REPO, encoding: 'utf8' });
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
      const r = runTsx([path.join(REPO, 'scripts', 'rates-audit.ts'), '--root', '--days', '7'], { cwd: REPO, encoding: 'utf8' });
      assert.strictEqual(r.status, 2, (r.stdout ?? '') + (r.stderr ?? ''));
      assert.strictEqual((r.stdout ?? '').trim(), '');
      assert.strictEqual((r.stderr ?? '').trim(), '--root needs a value, got nothing');
    })) p++; else f++;

    const flags = { values: ['--root', '--days'], repeatable: ['--root'], switches: ['--json'], words: 1 };
    const cases: Array<[string, string[], string | null]> = [
      ['no arguments', [], null],
      ['each argument once', ['ledger', '--root', '/a', '--days', '7', '--json'], null],
      ['a lone --', ['--', 'ledger', '--days', '7'], null],
      ['a repeated --root, which may repeat', ['--root', '/a', '--root', '/b'], null],
      ['a value is not read as a word', ['--root', 'one', 'ledger', '--days', 'two'], null],
      ['an unknown flag', ['ledger', '--day', '7'], 'unknown argument --day'],
      ['a flag spelled with =', ['--days=7'], 'unknown argument --days=7'],
      ['a second word', ['ledger', 'gap'], 'unknown argument gap'],
      ['a repeated value flag', ['--days', '7', '--days', '30'], '--days given more than once'],
      ['a repeated switch', ['--json', '--json'], '--json given more than once'],
      ['a value flag with no value is the reader\'s to refuse', ['--root', '--days', '7'], null],
      ['a trailing value flag too', ['--days'], null],
      ['a value flag with no value does not hide the unknown flag after it', ['--root', '--day', '7'], 'unknown argument --day'],
    ];
    for (const [name, args, want] of cases) {
      if (test(`argProblem: ${name} → ${want ?? 'accepted'}`, () => assert.strictEqual(argProblem(args, flags), want))) p++; else f++;
    }
    if (test('argProblem: a stray word where no word is allowed is refused', () =>
      assert.strictEqual(argProblem(['stray'], { values: ['--days'] }), 'unknown argument stray'))) p++; else f++;

    const audits: Array<[string, string[], string]> = [
      ['rates-audit.ts', ['ledger', '--day', '7'], 'unknown argument --day'],
      ['probe-usage-split.ts', ['--week'], 'unknown argument --week'],
      ['check-token-weights.ts', ['--day', '7'], 'unknown argument --day'],
    ];
    for (const [script, args, message] of audits) {
      if (test(`end to end: ${script} ${args.join(' ')} exits 2, naming the argument and printing no report`, () => {
        const r = runTsx([path.join(REPO, 'scripts', script), ...args], { cwd: REPO, encoding: 'utf8' });
        assert.strictEqual(r.status, 2, (r.stdout ?? '') + (r.stderr ?? ''));
        assert.strictEqual(r.stdout ?? '', '');
        assert.strictEqual((r.stderr ?? '').trim(), message);
      })) p++; else f++;
    }
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
