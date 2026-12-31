import assert from 'node:assert';

import { KEY_ORDER, checkPins, clampPermission, fileEntry, isListable, isWrapperCommand, lockHolder, matchPin, parseJob, sameBoot, serializeEnabled } from '../../shared/routine-file.js';
import type { PinSnapshot } from '../../shared/routine-file.js';
import type { RoutineJob } from '../../shared/types.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

// The spec's example file, verbatim, comments and all.
const EXAMPLE = [
  '---',
  'cron: "0 22 * * *"            # five fields, local time of the machine that runs it',
  'run: claude                   # shell | claude',
  'foreach: pinned               # absent = run once in `cwd`; pinned = every pinned repo; [a, b] = only these pins, by name',
  '# cwd: ~/Documents/x          # only without foreach; default = the routines folder\'s parent',
  'enabled: true                 # absent = true',
  'model: opus                   # claude only; absent = CLI default',
  'effort: medium                # claude only',
  'permission-mode: acceptEdits  # claude only; plan | acceptEdits | auto; default = the Sync button\'s (`SYNC_PERMISSION_MODE`, `auto`)',
  'allowed-tools: [Bash, Read]   # claude only; absent = CLI default',
  'max-turns: 60                 # claude only',
  'timeout: 30m                  # both; 30s | 30m | 2h; wrapper kills the step after this; default 60m',
  '---',
  '/git-sync',
  '',
].join('\n');

/** A minimal valid claude job with `extra` lines appended inside the frontmatter. */
function claude(...extra: string[]): string {
  return ['---', 'cron: "0 9 * * *"', 'run: claude', ...extra, '---', '/git-sync', ''].join('\n');
}

function shell(...extra: string[]): string {
  return ['---', 'cron: "0 9 * * *"', 'run: shell', ...extra, '---', 'Runs a thing.', '', '```bash', 'echo hi', 'ls', '```', ''].join('\n');
}

function must(name: string, text: string): RoutineJob {
  const r = parseJob(name, text, 'mac');
  assert.deepStrictEqual(r.errors, []);
  assert.ok(r.job);
  return r.job;
}

const errs = (name: string, text: string) => parseJob(name, text, 'mac').errors;

export function run(): number {
  console.log('\n=== routine-file.ts ===\n');
  let p = 0, f = 0;

  if (test('the spec example parses as written', () => {
    const j = must('nightly-sync', EXAMPLE);
    assert.deepStrictEqual(j, {
      name: 'nightly-sync', cron: '0 22 * * *', run: 'claude', foreach: 'pinned', cwd: null, enabled: true,
      model: 'opus', effort: 'medium', permissionMode: 'acceptEdits', allowedTools: ['Bash', 'Read'], maxTurns: 60, timeoutMs: 1_800_000,
      when: null, body: '/git-sync', script: null,
    });
  })) p++; else f++;

  if (test('absent optional keys: enabled true, timeout 60m, everything else null', () => {
    const j = must('a', claude());
    assert.strictEqual(j.enabled, true);
    assert.strictEqual(j.timeoutMs, 3_600_000);
    assert.strictEqual(j.foreach, null);
    assert.strictEqual(j.cwd, null);
    assert.strictEqual(j.model, null);
    assert.strictEqual(j.effort, null);
    assert.strictEqual(j.permissionMode, null);
    assert.strictEqual(j.allowedTools, null);
    assert.strictEqual(j.maxTurns, null);
  })) p++; else f++;

  if (test('name errors are whole-file (line 0): Runs and runs', () => {
    assert.deepStrictEqual(errs('Runs', claude()), [{ line: 0, message: 'name must match [a-z0-9-]+' }]);
    assert.deepStrictEqual(errs('runs', claude()), [{ line: 0, message: 'name is reserved' }]);
    for (const n of ['validate', 'reconcile', 'reveal']) assert.deepStrictEqual(errs(n, claude()), [{ line: 0, message: 'name is reserved' }]);
  })) p++; else f++;

  if (test('a job with errors comes back with job null', () => {
    assert.strictEqual(parseJob('a', claude('foo: 1'), 'mac').job, null);
  })) p++; else f++;

  if (test('four-field cron gives the Task 1 message at the cron line', () => {
    const text = ['---', 'cron: "0 22 * *"', 'run: claude', '---', 'x'].join('\n');
    assert.deepStrictEqual(errs('a', text), [{ line: 2, message: 'cron needs five fields (minute hour day month weekday); got 4' }]);
  })) p++; else f++;

  if (test('a file with machines: is an error on that line', () => {
    const inline = ['---', 'cron: "0 9 * * *"', 'machines: [mac]', 'run: claude', '---', 'x'].join('\n');
    const r = parseJob('a', inline, 'mac');
    assert.strictEqual(r.job, null);
    assert.strictEqual(r.errors.length, 1);
    assert.strictEqual(r.errors[0].line, 3);
    assert.ok(r.errors[0].message.includes('machines') && r.errors[0].message.includes('no longer used'));
    const block = ['---', 'cron: "0 9 * * *"', 'machines:', '  - mac', 'run: claude', '---', 'x'].join('\n');
    const b = parseJob('a', block, 'mac');
    assert.strictEqual(b.errors.length, 1);
    assert.strictEqual(b.errors[0].line, 3);
    assert.ok(b.errors[0].message.includes('no longer used'));
  })) p++; else f++;

  if (test('a file without machines: parses, and the job has no machines property', () => {
    const j = must('a', ['---', 'cron: "0 9 * * *"', 'run: claude', '---', '/git-sync'].join('\n'));
    assert.strictEqual('machines' in j, false);
  })) p++; else f++;

  if (test('run: python -> run must be shell or claude', () => {
    const text = ['---', 'cron: "0 9 * * *"', 'run: python', '---', 'x'].join('\n');
    assert.deepStrictEqual(errs('a', text), [{ line: 3, message: 'run must be shell or claude' }]);
  })) p++; else f++;

  if (test('permission-mode: bypassPermissions and dontAsk are errors, never clamped', () => {
    for (const mode of ['bypassPermissions', 'dontAsk']) {
      assert.deepStrictEqual(errs('a', claude(`permission-mode: ${mode}`)), [{ line: 4, message: 'permission-mode must be plan, acceptEdits or auto' }]);
    }
    for (const mode of ['plan', 'acceptEdits', 'auto']) assert.strictEqual(must('a', claude(`permission-mode: ${mode}`)).permissionMode, mode);
  })) p++; else f++;

  if (test('foreach with cwd is an error at the cwd line; foreach alone and cwd alone are fine', () => {
    assert.deepStrictEqual(errs('a', claude('foreach: pinned', 'cwd: ~/x')), [{ line: 5, message: 'cwd is not used with foreach' }]);
    assert.deepStrictEqual(errs('a', claude('cwd: ~/x', 'foreach: [a]')), [{ line: 4, message: 'cwd is not used with foreach' }]);
    assert.strictEqual(must('a', claude('cwd: ~/x')).cwd, '~/x');
    assert.deepStrictEqual(must('a', claude('foreach: [lookout, dir-b]')).foreach, ['lookout', 'dir-b']);
  })) p++; else f++;

  if (test('foreach: a bare word other than pinned, and an empty list, are errors', () => {
    assert.deepStrictEqual(errs('a', claude('foreach: lookout')), [{ line: 4, message: 'foreach must be pinned or a list [a, b]' }]);
    assert.deepStrictEqual(errs('a', claude('foreach: []')), [{ line: 4, message: 'foreach list is empty' }]);
  })) p++; else f++;

  if (test('run: shell without a bash fence is an error at the run line', () => {
    const text = ['---', 'cron: "0 9 * * *"', 'run: shell', '---', 'just prose', ''].join('\n');
    assert.deepStrictEqual(errs('a', text), [{ line: 3, message: 'shell job needs a ```bash block', field: 'script' }]);
  })) p++; else f++;

  if (test('run: shell body with a fence -> script is the fence inner text; body is the whole body', () => {
    const j = must('a', shell());
    assert.strictEqual(j.script, 'echo hi\nls');
    assert.strictEqual(j.body, 'Runs a thing.\n\n```bash\necho hi\nls\n```');
  })) p++; else f++;

  if (test('run: shell takes only the first bash fence, and an unclosed fence is an error at the fence line', () => {
    const two = ['---', 'cron: "0 9 * * *"', 'run: shell', '---', '```bash', 'one', '```', '```bash', 'two', '```'].join('\n');
    assert.strictEqual(must('a', two).script, 'one');
    const open = ['---', 'cron: "0 9 * * *"', 'run: shell', '---', 'x', '```bash', 'one'].join('\n');
    assert.deepStrictEqual(errs('a', open), [{ line: 6, message: 'shell job needs a ```bash block', field: 'script' }]);
  })) p++; else f++;

  /** A shell job whose body is `body`; the body starts at line 5. */
  const job = (...body: string[]) => ['---', 'cron: "0 9 * * *"', 'run: shell', '---', ...body, ''].join('\n');

  if (test('longer fence: a block of four backticks holds a line of three, so the script is whole', () => {
    const inner = ['cat > n.md <<EOF', '```', 'sample', '```', 'EOF', 'echo after'];
    assert.strictEqual(must('a', job('````bash', ...inner, '````')).script, inner.join('\n'));
    assert.strictEqual(must('a', job('````bash', ...inner, '````').replace(/\n/g, '\r\n')).script, inner.join('\n'));
  })) p++; else f++;

  if (test('longer fence: a block of three is closed by neither an indented line of three nor a line of four', () => {
    assert.strictEqual(must('a', job('```bash', 'one', '  ```', 'two', '```')).script, 'one\n  ```\ntwo');
    assert.strictEqual(must('a', job('```bash', 'one', '````', 'two', '```')).script, 'one\n````\ntwo');
  })) p++; else f++;

  if (test('longer fence: a block of four closed only by a line of three is unclosed, an error at its opening line', () => {
    assert.deepStrictEqual(errs('a', job('x', '````bash', 'one', '```')), [{ line: 6, message: 'shell job needs a ```bash block', field: 'script' }]);
  })) p++; else f++;

  if (test('longer fence: a first block of four wins over a second of three', () => {
    assert.strictEqual(must('a', job('````bash', 'one', '````', '```bash', 'two', '```')).script, 'one');
  })) p++; else f++;

  if (test('model / effort must be one token', () => {
    assert.deepStrictEqual(errs('a', claude('model: claude opus')), [{ line: 4, message: 'model must be one token' }]);
    assert.deepStrictEqual(errs('a', claude('effort: "very high"')), [{ line: 4, message: 'effort must be one token' }]);
  })) p++; else f++;

  if (test('unknown key is rejected with the key named', () => {
    assert.deepStrictEqual(errs('a', claude('foo: 1')), [{ line: 4, message: 'unknown key foo' }]);
  })) p++; else f++;

  if (test('duplicate key is an error at the second line', () => {
    assert.deepStrictEqual(errs('a', claude('cron: "1 1 * * *"')), [{ line: 4, message: 'cron given twice' }]);
  })) p++; else f++;

  if (test('a nested block under allowed-tools -> must be an inline list', () => {
    assert.deepStrictEqual(errs('a', claude('allowed-tools:', '  - Bash')), [{ line: 4, message: 'allowed-tools must be an inline list [a, b]' }]);
  })) p++; else f++;

  if (test('a list key given a bare scalar -> must be an inline list', () => {
    assert.deepStrictEqual(errs('a', claude('allowed-tools: Bash')), [{ line: 4, message: 'allowed-tools must be an inline list [a, b]' }]);
  })) p++; else f++;

  if (test('an empty value is "<key> is empty" (cron), with and without a trailing comment', () => {
    const text = ['---', 'cron:', 'run: claude', '---', 'x'].join('\n');
    assert.deepStrictEqual(errs('a', text), [{ line: 2, message: 'cron is empty' }]);
    const commented = ['---', 'cron:   # todo', 'run: claude', '---', 'x'].join('\n');
    assert.deepStrictEqual(errs('a', commented), [{ line: 2, message: 'cron is empty' }]);
  })) p++; else f++;

  if (test('a nested block under a scalar key is an error naming the key', () => {
    assert.deepStrictEqual(errs('a', claude('model:', '  opus')), [{ line: 4, message: 'model must be a single-line value' }]);
    assert.deepStrictEqual(errs('a', claude('model: >', '  opus')), [{ line: 4, message: 'model must be a single-line value' }]);
  })) p++; else f++;

  if (test('whole-line comments (also indented) inside the frontmatter are ignored, and do not break a nested-block lookahead', () => {
    assert.strictEqual(must('a', claude('# note', '   # indented note', 'model: opus')).model, 'opus');
  })) p++; else f++;

  if (test('a " #" outside quotes starts a comment; inside quotes it does not', () => {
    assert.strictEqual(must('a', claude('model: opus   # why')).model, 'opus');
    const j = must('a', ['---', 'cron: "0 22 * * *"  # c', 'run: claude', '---', 'x'].join('\n'));
    assert.strictEqual(j.cron, '0 22 * * *');
    assert.strictEqual(must('a', claude('cwd: "~/a #b"  # c')).cwd, '~/a #b');
  })) p++; else f++;

  if (test('a "#" glued to a word is not a comment', () => {
    assert.strictEqual(must('a', claude('cwd: ~/a#b')).cwd, '~/a#b');
  })) p++; else f++;

  if (test('enabled: true | false parse; anything else is an error', () => {
    assert.strictEqual(must('a', claude('enabled: false')).enabled, false);
    assert.strictEqual(must('a', claude('enabled: true')).enabled, true);
    assert.deepStrictEqual(errs('a', claude('enabled: yes')), [{ line: 4, message: 'enabled must be true or false' }]);
  })) p++; else f++;

  if (test('timeout: 30s / 30m / 2h convert to ms; anything else is an error', () => {
    assert.strictEqual(must('a', claude('timeout: 30s')).timeoutMs, 30_000);
    assert.strictEqual(must('a', claude('timeout: 30m')).timeoutMs, 1_800_000);
    assert.strictEqual(must('a', claude('timeout: 2h')).timeoutMs, 7_200_000);
    for (const bad of ['x', '30', '0m', '1d', '1.5h']) {
      assert.deepStrictEqual(errs('a', claude(`timeout: ${bad}`)), [{ line: 4, message: 'timeout must be like 30s, 30m or 2h' }], bad);
    }
  })) p++; else f++;

  if (test('max-turns must be a positive integer', () => {
    assert.strictEqual(must('a', claude('max-turns: 7')).maxTurns, 7);
    for (const bad of ['0', '-1', 'x', '2.5']) {
      assert.deepStrictEqual(errs('a', claude(`max-turns: ${bad}`)), [{ line: 4, message: 'max-turns must be a positive integer' }], bad);
    }
  })) p++; else f++;

  if (test('missing cron / run are whole-file errors', () => {
    const text = ['---', 'model: opus', '---', 'x'].join('\n');
    assert.deepStrictEqual(errs('a', text).map((e) => e.message), ['cron is required', 'run is required']);
    assert.ok(errs('a', text).every((e) => e.line === 0));
  })) p++; else f++;

  if (test('a claude job with an empty body is an error', () => {
    const text = ['---', 'cron: "0 9 * * *"', 'run: claude', '---', '', '  '].join('\n');
    assert.deepStrictEqual(errs('a', text), [{ line: 0, message: 'claude job needs a prompt', field: 'prompt' }]);
  })) p++; else f++;

  if (test('no frontmatter / unclosed frontmatter are line-0 errors', () => {
    assert.deepStrictEqual(errs('a', '# hi\nbody'), [{ line: 0, message: 'file must start with a --- frontmatter block' }]);
    assert.deepStrictEqual(errs('a', '---\ncron: "0 9 * * *"\n'), [{ line: 0, message: 'frontmatter is not closed with ---' }]);
    assert.deepStrictEqual(errs('a', ''), [{ line: 0, message: 'file must start with a --- frontmatter block' }]);
  })) p++; else f++;

  if (test('CRLF and BOM files parse, with line numbers unchanged', () => {
    const crlf = EXAMPLE.replace(/\n/g, '\r\n');
    assert.strictEqual(must('a', crlf).body, '/git-sync');
    assert.strictEqual(must('a', '﻿' + EXAMPLE).cron, '0 22 * * *');
    assert.strictEqual(must('a', '\uFEFF' + EXAMPLE.replace(/\n/g, '\r\n')).foreach, 'pinned');
    assert.deepStrictEqual(errs('a', claude('foo: 1').replace(/\n/g, '\r\n')), [{ line: 4, message: 'unknown key foo' }]);
  })) p++; else f++;

  if (test('a stray indented line that follows no empty key is an error', () => {
    assert.deepStrictEqual(errs('a', claude('model: opus', '  extra')), [{ line: 5, message: 'unexpected indented line' }]);
  })) p++; else f++;

  if (test('launchd rule follows the validating machine: dom + dow is an error on mac, fine on wsl; manual is fine on mac', () => {
    const text = ['---', 'cron: "0 9 1 * 1"', 'run: claude', '---', 'x'].join('\n');
    assert.deepStrictEqual(parseJob('a', text, 'mac').errors, [{ line: 2, message: 'cron: launchd cannot combine day-of-month and weekday; use one' }]);
    assert.deepStrictEqual(parseJob('a', text, 'wsl').errors, []);
    assert.deepStrictEqual(parseJob('a', text.replace('"0 9 1 * 1"', 'manual'), 'mac').errors, []);
  })) p++; else f++;

  if (test('launchd rule: a stepped day plus a weekday is the same error on mac, fine on wsl', () => {
    const text = ['---', 'cron: "0 9 */2 * 1-5"', 'run: claude', '---', 'x'].join('\n');
    assert.deepStrictEqual(parseJob('a', text, 'mac').errors, [{ line: 2, message: 'cron: launchd cannot combine day-of-month and weekday; use one' }]);
    assert.deepStrictEqual(parseJob('a', text, 'wsl').errors, []);
  })) p++; else f++;

  if (test('cron: manual is valid (bare or quoted) and keeps the literal as job.cron', () => {
    const bare = shell().replace('cron: "0 9 * * *"', 'cron: manual');
    assert.deepStrictEqual(errs('a', bare), []);
    assert.strictEqual(must('a', bare).cron, 'manual');
    const quoted = shell().replace('cron: "0 9 * * *"', 'cron: "manual"');
    assert.strictEqual(must('a', quoted).cron, 'manual');
  })) p++; else f++;

  if (test('cron: manual gets no launchd error', () => {
    assert.deepStrictEqual(errs('a', claude().replace('cron: "0 9 * * *"', 'cron: manual')), []);
  })) p++; else f++;

  if (test('an absent cron line is still "cron is required", so a forgotten line does not become Manual', () => {
    const text = ['---', 'run: claude', '---', 'x'].join('\n');
    assert.deepStrictEqual(errs('a', text), [{ line: 0, message: 'cron is required', field: 'cron' }]);
  })) p++; else f++;

  if (test('cron: Manual is not manual: five-fields error at the cron line', () => {
    const text = claude().replace('cron: "0 9 * * *"', 'cron: Manual');
    assert.deepStrictEqual(errs('a', text), [{ line: 2, message: 'cron needs five fields (minute hour day month weekday); got 1' }]);
    assert.strictEqual(parseJob('a', text, 'mac').job, null);
  })) p++; else f++;

  if (test('several errors are all reported, in file order', () => {
    const text = ['---', 'cron: "0 22 * *"', 'machines: [linux]', 'run: python', 'zzz: 1', '---', 'x'].join('\n');
    assert.deepStrictEqual(errs('a', text).map((e) => e.line), [2, 3, 4, 5]);
  })) p++; else f++;

  const pin = (dirName: string, name: string, over: Partial<PinSnapshot> = {}): PinSnapshot => ({ dirName, name, path: `/r/${name}`, listed: true, ...over });
  const withForeach = (foreach: RoutineJob['foreach']): RoutineJob => ({ ...must('a', claude()), foreach });

  if (test('checkPins: a unique name, pinned or fan-out, has no errors', () => {
    assert.deepStrictEqual(checkPins(withForeach(['lookout']), [{ dirName: 'x', name: 'lookout', path: null, listed: true }]), []);
    assert.deepStrictEqual(checkPins(withForeach('pinned'), [pin('a', 'lookout'), pin('b', 'lookout')]), []);
    assert.deepStrictEqual(checkPins(withForeach(null), [pin('a', 'lookout'), pin('b', 'lookout')]), []);
  })) p++; else f++;

  if (test('checkPins: two pins named lookout is one ambiguity error naming both dirNames', () => {
    assert.deepStrictEqual(
      checkPins(withForeach(['lookout']), [pin('dir-a', 'lookout'), pin('dir-b', 'lookout')]),
      [{ line: 0, message: 'foreach: lookout is ambiguous here (dir-a, dir-b); use the dirName', field: 'foreach' }],
    );
  })) p++; else f++;

  if (test('checkPins: a dirName entry resolves the ambiguity; an unlisted twin does not count', () => {
    assert.deepStrictEqual(checkPins(withForeach(['dir-a']), [pin('dir-a', 'lookout'), pin('dir-b', 'lookout')]), []);
    assert.deepStrictEqual(checkPins(withForeach(['lookout']), [pin('dir-a', 'lookout'), pin('dir-b', 'lookout', { listed: false })]), []);
  })) p++; else f++;

  if (test('checkPins: an unpinned name is not an error here (the wrapper logs skipped: not pinned)', () => {
    assert.deepStrictEqual(checkPins(withForeach(['ghost']), [pin('dir-a', 'lookout')]), []);
  })) p++; else f++;

  // --- one lookup of a file entry (#852) ---

  if (test('matchPin: a name one listed pin has is that pin; a name two listed pins share is ambiguous with both; no match is null', () => {
    const [a, b, c] = [pin('dir-a', 'api'), pin('dir-b', 'api'), pin('dir-c', 'web')];
    assert.deepStrictEqual(matchPin('web', [a, b, c]), { pin: c });
    assert.deepStrictEqual(matchPin('api', [a, b, c]), { ambiguous: [a, b] });
    assert.strictEqual(matchPin('ghost', [a, b, c]), null);
  })) p++; else f++;

  if (test('matchPin: a dirName names its own pin, also when the name is shared', () => {
    const [a, b] = [pin('dir-a', 'api'), pin('dir-b', 'api')];
    assert.deepStrictEqual(matchPin('dir-b', [a, b]), { pin: b });
  })) p++; else f++;

  if (test('matchPin: an unlisted pin matches by name or dirName, after every listed one, and never makes a name ambiguous', () => {
    const [on, off] = [pin('dir-a', 'api'), pin('dir-b', 'api', { listed: false })];
    assert.deepStrictEqual(matchPin('api', [off, on]), { pin: on });
    assert.deepStrictEqual(matchPin('api', [off]), { unlisted: off });
    assert.deepStrictEqual(matchPin('dir-b', [off, on]), { unlisted: off });
  })) p++; else f++;

  if (test('fileEntry: the name while no other listed pin has it, else the dirName; an unlisted twin leaves the name', () => {
    const [a, b, c] = [pin('dir-a', 'api'), pin('dir-b', 'api'), pin('dir-c', 'web')];
    assert.strictEqual(fileEntry(c, [a, b, c]), 'web');
    assert.strictEqual(fileEntry(a, [a, b, c]), 'dir-a');
    assert.strictEqual(fileEntry(b, [a, b, c]), 'dir-b');
    assert.strictEqual(fileEntry(a, [a, { ...b, listed: false }]), 'api');
  })) p++; else f++;

  if (test('fileEntry and matchPin agree on every pin, also when a folder is named like another pin\'s dirName', () => {
    const [a, b, c] = [pin('dir-a', 'api'), pin('dir-b', 'api'), pin('dir-c', 'dir-a')];
    assert.deepStrictEqual([a, b, c].map(p => fileEntry(p, [a, b, c])), ['dir-a', 'dir-b', 'dir-c']);
    for (const p of [a, b, c]) assert.deepStrictEqual(matchPin(fileEntry(p, [a, b, c]), [a, b, c]), { pin: p });
    assert.deepStrictEqual(matchPin('dir-a', [c, a]), { pin: a });
  })) p++; else f++;

  if (test('isListable: an entry a `[a, b]` list gives back as written; a comma, a ` #`, a quoted, padded, empty or two-line one is not (#944)', () => {
    for (const ok of ['api', "it's", 'a b', 'Bash(pnpm test:*)', 'c#', 'a"b', '[x]']) assert.strictEqual(isListable(ok), true, JSON.stringify(ok));
    for (const bad of ['api, old', 'a,b', 'C #', 'Bash(echo #x)', '"api"', "'api'", ' api', 'api ', '', 'a\nb', 'a\rb']) assert.strictEqual(isListable(bad), false, JSON.stringify(bad));
    for (const cp of [0x2028, 0x2029]) assert.strictEqual(isListable(`Ed${String.fromCharCode(cp)}it`), false, `U+${cp.toString(16)}: parseJob reads no line with it`);
    assert.strictEqual(isListable('#x'), false, 'fine as the first entry, a comment after any other');
  })) p++; else f++;

  if (test('isListable agrees with parseJob: what it accepts comes back from a foreach list in any place, what it refuses does not (#944)', () => {
    const back = (entry: string): boolean => [[entry], [entry, 'web'], ['web', entry]].every(list => {
      const { job } = parseJob('a', `---\ncron: manual\nrun: claude\nforeach: [${list.join(', ')}]\n---\nhi\n`, 'wsl');
      return JSON.stringify(job?.foreach) === JSON.stringify(list);
    });
    for (const entry of ['api', "it's", 'a b', 'c#', '[x]', 'api, old', 'C #', '#x', '"api"', ' api', '', 'a\nb', 'a\u2028b', 'a\u2029b', 'a\u0085b', 'a\u00a0b']) {
      assert.strictEqual(isListable(entry), back(entry), JSON.stringify(entry));
    }
  })) p++; else f++;

  if (test('fileEntry: a name the list cannot hold is written as the dirName, which matchPin finds again (#944)', () => {
    const [a, b, c] = [pin('-w-api--old', 'api, old'), pin('-w-api', 'api'), pin('-w-C--', 'C #')];
    assert.deepStrictEqual([a, b, c].map(x => fileEntry(x, [a, b, c])), ['-w-api--old', 'api', '-w-C--']);
    for (const x of [a, b, c]) assert.deepStrictEqual(matchPin(fileEntry(x, [a, b, c]), [a, b, c]), { pin: x });
  })) p++; else f++;

  // --- when: (the claude-only pre-spawn gate) ---

  if (test('F1 when: on a claude job parses to the raw command line', () => {
    assert.strictEqual(must('a', claude('when: node x.mjs decide --peek')).when, 'node x.mjs decide --peek');
  })) p++; else f++;

  if (test('F2 no when: line -> when is null', () => {
    assert.strictEqual(must('a', claude()).when, null);
  })) p++; else f++;

  if (test('F3 when: on a shell job is an error on its line naming the key', () => {
    assert.deepStrictEqual(errs('a', shell('when: true')), [{ line: 4, message: 'when is only for run: claude' }]);
  })) p++; else f++;

  if (test('F4 an empty when: is the empty-value error', () => {
    assert.deepStrictEqual(errs('a', claude('when:')), [{ line: 4, message: 'when is empty' }]);
  })) p++; else f++;

  if (test('F6 when: keeps its quotes: no unquoting of shell syntax', () => {
    assert.strictEqual(must('a', claude('when: "$HOME/x" decide --base "main"')).when, '"$HOME/x" decide --base "main"');
  })) p++; else f++;

  if (test('F7 when: keeps a # inside the command: no comment cut; outer blanks trimmed', () => {
    assert.strictEqual(must('a', claude('when: echo "a #b"; exit 10')).when, 'echo "a #b"; exit 10');
    assert.strictEqual(must('a', claude('when:   exit 10   ')).when, 'exit 10');
  })) p++; else f++;

  if (test('serializeEnabled: flips true to false and every other byte stays equal', () => {
    const out = serializeEnabled(EXAMPLE, false);
    assert.strictEqual(out, EXAMPLE.replace('enabled: true ', 'enabled: false '));
    assert.strictEqual(serializeEnabled(out, true), EXAMPLE);
  })) p++; else f++;

  if (test('serializeEnabled: an absent line is inserted directly after run:', () => {
    const text = claude('model: opus');
    assert.strictEqual(
      serializeEnabled(text, false),
      ['---', 'cron: "0 9 * * *"', 'run: claude', 'enabled: false', 'model: opus', '---', '/git-sync', ''].join('\n'),
    );
    assert.strictEqual(must('a', serializeEnabled(text, false)).enabled, false);
  })) p++; else f++;

  if (test('isWrapperCommand: a wrapper name followed by exactly the job, the old run-schedule.mjs name included', () => {
    assert.strictEqual(isWrapperCommand('node /p/lib/run-routine.mjs git-sync-all --trigger schedule', 'git-sync-all'), true);
    assert.strictEqual(isWrapperCommand('node /p/lib/run-routine.mjs git-sync-all --trigger schedule', 'git-sync'), false);
    assert.strictEqual(isWrapperCommand('node /p/lib/run-schedule.mjs j', 'j'), true, 'the wrapper under its pre-rename name');
    assert.strictEqual(isWrapperCommand('node /p/lib/run-routine.mjs j-all', 'j'), false);
    assert.strictEqual(isWrapperCommand('node /p/lib/run-other.mjs git-sync-all', 'git-sync-all'), false);
    assert.strictEqual(isWrapperCommand('node /p/lib/run-routine.mjs git-sync', 'git-sync-all'), false);
    assert.strictEqual(isWrapperCommand('  /usr/bin/node   /p/lib/run-routine.mjs   x  ', 'x'), true);
    assert.strictEqual(isWrapperCommand('node run-routine.mjs x', 'x'), true, 'a bare name with no directory');
    assert.strictEqual(isWrapperCommand('vim run-routine.mjs', 'x'), false);
    assert.strictEqual(isWrapperCommand('node /p/other.mjs git-sync', 'git-sync'), false);
    assert.strictEqual(isWrapperCommand('node /p/lib/xrun-routine.mjs x', 'x'), false, 'the basename must be the whole name');
  })) p++; else f++;

  if (test('sameBoot: a boot id missing on either side is the same boot; two present ids must match', () => {
    assert.strictEqual(sameBoot(null, 'a'), true);
    assert.strictEqual(sameBoot(undefined, 'a'), true);
    assert.strictEqual(sameBoot('a', null), true);
    assert.strictEqual(sameBoot('a', 'a'), true);
    assert.strictEqual(sameBoot('a', 'b'), false);
    assert.strictEqual(sameBoot(1, '1'), false, 'a non-string held id never equals the string one');
  })) p++; else f++;

  if (test('sameBoot: boot UUIDs compare as strings; the old all-digits form against a UUID is left to the pid check (#853)', () => {
    const a = 'A1E7F476-02A9-4069-970B-3FEC505ADAC7', b = 'B2E7F476-02A9-4069-970B-3FEC505ADAC7';
    assert.strictEqual(sameBoot(a, a), true);
    assert.strictEqual(sameBoot(a, b), false);
    assert.strictEqual(sameBoot('1733000000', a), true, 'an old lock read by a new process');
    assert.strictEqual(sameBoot(a, '1733000000'), true, 'a new lock read by an old-form id');
    assert.strictEqual(sameBoot('1733000000', '1733000001'), false);
    assert.strictEqual(sameBoot(1733000000, a), false, 'a non-string held id is not the old form');
  })) p++; else f++;

  if (test('lockHolder: live, stale and unknown, each with the pid the lock names (#944)', () => {
    const text = (over: Record<string, unknown> = {}): string => JSON.stringify({ pid: 7, bootId: 'boot-a', job: 'j', ...over });
    const holder = (held: string, command: string | null, up = true) => lockHolder(held, 'j', 'boot-a', () => up, () => command);
    const mine = 'node /p/lib/run-routine.mjs j --trigger schedule';
    assert.deepStrictEqual(holder(text(), mine), { pid: 7, state: 'live' });
    assert.deepStrictEqual(holder(text(), 'vim notes.md'), { pid: 7, state: 'stale' }, 'alive with another command');
    assert.deepStrictEqual(holder(text(), 'node /p/lib/run-routine.mjs j-all'), { pid: 7, state: 'stale' }, 'another job\'s wrapper');
    assert.deepStrictEqual(holder(text(), mine, false), { pid: 7, state: 'stale' }, 'dead pid');
    assert.deepStrictEqual(holder(text({ bootId: 'boot-b' }), mine), { pid: 7, state: 'stale' }, 'another boot');
    assert.deepStrictEqual(holder(text({ bootId: '1733000000' }), mine), { pid: 7, state: 'live' }, 'the old all-digits id says nothing, so the pid decides');
    assert.deepStrictEqual(holder(text(), null), { pid: 7, state: 'unknown' }, 'alive, command line unreadable');
    let asked = 0;
    assert.deepStrictEqual(lockHolder(text(), 'j', 'boot-a', () => asked++ === 0, () => null), { pid: 7, state: 'stale' }, 'gone between the two probes');
    for (const torn of ['', '{"pid": 7', 'null', '7', text({ pid: 0 }), text({ pid: -7 }), text({ pid: 1.5 }), text({ pid: '7' })]) {
      assert.deepStrictEqual(holder(torn, mine), { pid: null, state: 'stale' }, torn);
    }
  })) p++; else f++;

  if (test('lockHolder probes no pid it can rule out without: a torn lock or another boot\'s starts no `ps`', () => {
    const never = (): never => { throw new Error('probed'); };
    assert.strictEqual(lockHolder('{', 'j', 'a', never, never).state, 'stale');
    assert.strictEqual(lockHolder('{"pid":7,"bootId":"b"}', 'j', 'a', never, never).state, 'stale');
    assert.strictEqual(lockHolder('{"pid":7,"bootId":"a"}', 'j', 'a', () => false, never).state, 'stale');
  })) p++; else f++;

  // #631: the one routine clamp the drawer and the runner both call.
  if (test('clampPermission: the lower rung wins, an unknown or missing value ranks as auto', () => {
    assert.strictEqual(clampPermission('plan', 'auto'), 'plan');
    assert.strictEqual(clampPermission('auto', 'acceptEdits'), 'acceptEdits');
    assert.strictEqual(clampPermission('bypassPermissions', 'auto'), 'auto', 'bypassPermissions is not on the routine ladder');
    assert.strictEqual(clampPermission(undefined, 'plan'), 'plan');
    assert.strictEqual(clampPermission('auto', undefined), 'auto');
    assert.strictEqual(clampPermission('garbage', 'garbage'), 'auto');
  })) p++; else f++;

  if (test('KEY_ORDER is the parser key list, in order, and the parser accepts exactly its keys', () => {
    assert.deepStrictEqual([...KEY_ORDER], ['cron', 'run', 'foreach', 'cwd', 'enabled', 'model', 'effort', 'permission-mode', 'allowed-tools', 'max-turns', 'timeout', 'when']);
    for (const k of KEY_ORDER.filter(k => k !== 'cron' && k !== 'run')) {
      assert.ok(!errs('a', claude(`${k}: x`)).some(e => e.message === `unknown key ${k}`), k);
    }
    assert.deepStrictEqual(errs('a', claude('schedule: x')), [{ line: 4, message: 'unknown key schedule' }]);
  })) p++; else f++;

  console.log(`\nroutine-file: ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
