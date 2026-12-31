/**
 * The drawer form's field registry (`client/src/lib/routineForm.ts`): each field's read / write / summary over a job file's text, and the router that
 * hands validator errors to rows. The fixtures are the drawer's own templates, comments and alignment padding included, so "touches only its own lines"
 * is checked against the files people actually start from.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FIELDS, UNREADABLE, cronFor, defaultTimeoutText, fmValue, formKind, frontmatterReadable, reposFlip, reposPickList, reposSwitch, routeErrors, scheduleEdit, schedulePick, setKey, switchPreset, timeoutAmountEdit, timeoutUnitView, timeoutWithUnit, validMinute, validTime, visibleFields
} from '../../client/src/lib/routineForm.js';
import { jobTemplate, setRepos } from '../../client/src/lib/routines.js';
import { KEY_ORDER, PERMISSION_MODES, TIMEOUT_RE, checkPins, matchPin, parseJob } from '../../shared/routine-file.js';
import type { JobError } from '../../shared/routine-file.js';
import type { FieldId, Schedule } from '../../client/src/lib/routineForm.js';
import { findRepoRoot } from '../guards/docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const SKILL = jobTemplate('skill');
const SHELL = jobTemplate('shell');
const crlf = (s: string): string => s.replace(/\n/g, '\r\n');
const ctx = { pinCount: 6, kind: 'claude' as const };
const lineOf = (text: string, prefix: string): number => text.split('\n').findIndex(l => l.startsWith(prefix)) + 1;

/** Every line but `except` (0-based) is byte-identical, and the line count is unchanged. */
function onlyLineChanged(before: string, after: string, except: number): void {
  const a = before.split('\n'), b = after.split('\n');
  assert.strictEqual(b.length, a.length);
  a.forEach((l, i) => { if (i !== except) assert.strictEqual(b[i], l, `line ${i + 1} changed`); });
}

export function run(): number {
  console.log('\n=== routineForm.ts (drawer form field registry) ===\n');
  let p = 0, f = 0;
  const t = (name: string, fn: () => void) => { if (test(name, fn)) p++; else f++; };

  // --- line helpers ---

  t('fmValue: quotes and the trailing comment dropped, 1-based line; a commented-out key is absent', () => {
    assert.deepStrictEqual(fmValue(SKILL, 'cron'), { value: '0 22 * * *', line: 2 });
    assert.strictEqual(fmValue(SKILL, 'cwd'), null);
    assert.deepStrictEqual(fmValue(crlf(SKILL), 'model'), { value: 'opus', line: 7 });
  });

  t('fmValue: never reads past the closing fence', () => {
    assert.strictEqual(fmValue('---\nrun: claude\n---\nmodel: opus\n', 'model'), null);
  });

  t('fmValue reads what parseJob runs: comment and quotes off, a shell line raw — with LF, CRLF and a BOM', () => {
    const file = (line: string): string => `---\ncron: 0 7 * * *\nrun: claude\n${line}\n---\nhi\n`;
    const rows: Array<['model' | 'cwd' | 'when', string, string]> = [
      ['model', 'model: opus', 'opus'],
      ['model', 'model:   opus  ', 'opus'],
      ['model', 'model: "opus"', 'opus'],
      ['model', "model: 'opus'", 'opus'],
      ['model', 'model: opus # note', 'opus'],
      ['model', 'model: "opus" # note', 'opus'],
      ['cwd', 'cwd: "/tmp/a # b" # note', '/tmp/a # b'],
      ['when', 'when: test "a" = "a" # b', 'test "a" = "a" # b'],
    ];
    for (const [key, line, want] of rows) {
      const lf = file(line);
      for (const [how, text] of [['lf', lf], ['crlf', crlf(lf)], ['bom', '\uFEFF' + lf]]) {
        assert.strictEqual(fmValue(text, key)?.value, want, `fmValue, ${how}: ${line}`);
        assert.strictEqual(parseJob('x', text, 'mac').job?.[key], want, `parseJob, ${how}: ${line}`);
      }
    }
  });

  t('frontmatterReadable: needs the opening fence on line 1 and a closing one', () => {
    assert.strictEqual(frontmatterReadable(SKILL), true);
    assert.strictEqual(frontmatterReadable(crlf(SKILL)), true);
    assert.strictEqual(frontmatterReadable('cron: x\n---\n'), false);
    assert.strictEqual(frontmatterReadable('---\ncron: x\n'), false);
  });

  t('setKey in place: only the model line changes, padding and comment kept', () => {
    const out = setKey(SKILL, 'model', 'sonnet');
    const orig = SKILL.split('\n')[6];
    assert.ok(orig.startsWith('model: opus '));
    assert.strictEqual(out.split('\n')[6], orig.replace('opus', 'sonnet'));
    onlyLineChanged(SKILL, out, 6);
  });

  t('setKey null drops exactly that line; CRLF result is the LF result with CRLF endings', () => {
    const at = lineOf(SKILL, 'max-turns:') - 1;
    const out = setKey(SKILL, 'max-turns', null);
    const want = SKILL.split('\n');
    want.splice(at, 1);
    assert.strictEqual(out, want.join('\n'));
    assert.strictEqual(setKey(crlf(SKILL), 'max-turns', null), crlf(out));
  });

  t('setKey null on an absent key returns the text unchanged', () => {
    assert.strictEqual(setKey(SKILL, 'cwd', null), SKILL);
  });

  t('setKey inserts after the nearest preceding existing key', () => {
    const noEffort = setKey(SKILL, 'effort', null);
    const out = setKey(noEffort, 'effort', 'high');
    const lines = out.split('\n');
    const m = lines.findIndex(l => l.startsWith('model:'));
    assert.strictEqual(lines[m + 1], 'effort: high');
    assert.strictEqual(out, SKILL.split('\n').map((l, i) => (i === m + 1 ? 'effort: high' : l)).join('\n'));

    const small = '---\ncron: "0 7 * * *"\nrun: shell\n---\nbody\n';
    assert.strictEqual(setKey(small, 'timeout', '30m'), '---\ncron: "0 7 * * *"\nrun: shell\ntimeout: 30m\n---\nbody\n');
  });

  t('setKey insert: no preceding key goes before the closing fence; CRLF kept on the new line', () => {
    assert.strictEqual(setKey('---\ntimeout: 1h\n---\n', 'cron', '0 7 * * *'), '---\ntimeout: 1h\ncron: 0 7 * * *\n---\n');
    assert.strictEqual(setKey('---\r\nrun: shell\r\n---\r\n', 'timeout', '2h'), '---\r\nrun: shell\r\ntimeout: 2h\r\n---\r\n');
  });

  t('setKey insert skips a block under the anchor key instead of splitting it', () => {
    const text = '---\nrun: claude\nallowed-tools:\n  - Bash\n---\nhi\n';
    assert.strictEqual(setKey(text, 'max-turns', '5'), '---\nrun: claude\nallowed-tools:\n  - Bash\nmax-turns: 5\n---\nhi\n');
  });

  t('formKind: the run: value; anything else or no line is null', () => {
    assert.strictEqual(formKind(SKILL), 'claude');
    assert.strictEqual(formKind(SHELL), 'shell');
    assert.strictEqual(formKind('---\ncron: x\nrun: bash\n---\n'), null);
    assert.strictEqual(formKind('---\ncron: x\n---\n'), null);
  });

  // --- machines are gone ---

  t('no Machines field', () => {
    for (const kind of ['shell', 'claude', null] as const) assert.ok(!(visibleFields(kind) as string[]).includes('machines'), String(kind));
    assert.ok(!('machines' in FIELDS));
  });

  t('every new-job template parses on mac and wsl', () => {
    for (const kind of ['shell', 'prompt', 'skill'] as const) {
      for (const machine of ['mac', 'wsl'] as const) {
        assert.deepStrictEqual(parseJob('t', jobTemplate(kind), machine).errors, [], `${kind} on ${machine}`);
      }
    }
  });

  t('cwd lands after run: in a template without it', () => {
    const out = setKey('---\ncron: "0 7 * * *"\nrun: shell\n---\nbody\n', 'cwd', '~/x');
    assert.strictEqual(out, '---\ncron: "0 7 * * *"\nrun: shell\ncwd: ~/x\n---\nbody\n');
  });

  // --- repos ---

  t('repos: a write over an unreadable line leaves the text unchanged', () => {
    const block = '---\nforeach:\n  - a\n---\n';
    assert.strictEqual(FIELDS.repos.write(block, { mode: 'all', picks: [], cwd: '' }), block);
    assert.strictEqual(FIELDS.repos.write(block, { mode: 'cwd', picks: [], cwd: '~/y' }), block);
  });

  t('repos: read and summaries', () => {
    const r = FIELDS.repos;
    assert.deepStrictEqual(r.read(SKILL), { mode: 'all', picks: [], cwd: '' });
    assert.deepStrictEqual(r.summary({ mode: 'all', picks: [], cwd: '' }, { pinCount: 6, kind: 'claude' }), { text: 'All pinned (6)', tone: 'set' });
    const pick = r.read('---\nforeach: [a, b]\n---\n');
    assert.deepStrictEqual(pick, { mode: 'pick', picks: ['a', 'b'], cwd: '' });
    assert.deepStrictEqual(r.summary({ mode: 'pick', picks: ['a', 'b'], cwd: '' }, ctx), { text: '2 repos: a, b', tone: 'set' });
    const one = r.read('---\ncwd: ~/x\n---\n');
    assert.deepStrictEqual(one, { mode: 'cwd', picks: [], cwd: '~/x' });
    assert.deepStrictEqual(r.summary({ mode: 'cwd', picks: [], cwd: '~/x' }, ctx), { text: '~/x', tone: 'set' });
    const neither = r.read('---\nrun: shell\n---\n');
    assert.deepStrictEqual(neither, { mode: 'cwd', picks: [], cwd: '' });
    assert.deepStrictEqual(r.summary({ mode: 'cwd', picks: [], cwd: '' }, ctx), { text: 'Your home folder', tone: 'dim' });
    assert.strictEqual(r.read('---\nforeach: everything\n---\n'), UNREADABLE);
    assert.deepStrictEqual(r.read('\uFEFF---\ncron: "0 22 * * *"\nrun: claude\nforeach: pinned\n---\n/x\n'), { mode: 'all', picks: [], cwd: '' });
    // A value holding ` #` would read back cut at the comment, so it is written quoted and reads back whole.
    const hashed = r.write('---\nrun: shell\n---\n', { mode: 'cwd', picks: [], cwd: '~/a #b' });
    assert.strictEqual(hashed, '---\nrun: shell\ncwd: "~/a #b"\n---\n');
    assert.deepStrictEqual(r.read(hashed), { mode: 'cwd', picks: [], cwd: '~/a #b' });
    assert.strictEqual(r.write(hashed, { mode: 'cwd', picks: [], cwd: '~/a #b' }), hashed);
  });

  t('repos: One folder drops foreach and writes cwd; empty cwd removes it', () => {
    const r = FIELDS.repos;
    const out = r.write(SKILL, { mode: 'cwd', picks: [], cwd: '~/y' });
    assert.strictEqual(fmValue(out, 'foreach'), null);
    assert.strictEqual(fmValue(out, 'cwd')?.value, '~/y');
    const want = SKILL.split('\n').filter(l => !l.startsWith('foreach:'));
    want.splice(want.findIndex(l => l.startsWith('run:')) + 1, 0, 'cwd: ~/y');
    assert.strictEqual(out, want.join('\n'));
    const cleared = r.write(out, { mode: 'cwd', picks: [], cwd: '' });
    assert.strictEqual(cleared, SKILL.split('\n').filter(l => !l.startsWith('foreach:')).join('\n'));
  });

  // The shell template's foreach explanation rides on the foreach line, so it leaves with it (#285).
  t('repos: One folder on the shell template leaves no foreach comment behind', () => {
    const out = FIELDS.repos.write(SHELL, { mode: 'cwd', picks: [], cwd: '~/x' });
    assert.ok(!/pinned = every pinned repo/.test(out), out);
    assert.ok(!/foreach/.test(out.split('\n---\n')[0]), out);
    assert.strictEqual(fmValue(out, 'cwd')?.value, '~/x');
  });

  t('repos: Pick on the shell template keeps the trailing explanation; Pick then All round-trips', () => {
    const r = FIELDS.repos;
    const picked = r.write(SHELL, { mode: 'pick', picks: ['a'], cwd: '' });
    const line = picked.split('\n').find(l => l.startsWith('foreach:'));
    assert.match(line ?? '', /^foreach: \[a\]\s+# pinned = every pinned repo; a list = only these, by folder name$/);
    assert.strictEqual(r.write(picked, { mode: 'all', picks: [], cwd: '' }), SHELL);
  });

  t('repos: All and Pick writes are setRepos', () => {
    const r = FIELDS.repos;
    assert.strictEqual(r.write(SKILL, { mode: 'pick', picks: ['a', 'b'], cwd: '' }), setRepos(SKILL, 'pick', ['a', 'b']));
    const single = '---\ncron: x\nrun: shell\ncwd: ~/z\n---\n```bash\nls\n```\n';
    assert.strictEqual(r.write(single, { mode: 'all', picks: [], cwd: '' }), setRepos(single, 'all', []));
    assert.strictEqual(r.write(SKILL, { mode: 'all', picks: [], cwd: '' }), SKILL);
  });

  // --- script ---

  t('script: reads the fence inside; a write replaces only it', () => {
    const s = FIELDS.script;
    assert.strictEqual(s.read(SHELL), 'git pull --ff-only --quiet');
    const framed = SHELL.replace('```bash\n', 'Before.\n```bash\n') + 'After.\n';
    const out = s.write(framed, 'echo hi');
    assert.strictEqual(out, framed.replace('git pull --ff-only --quiet', 'echo hi'));
    assert.strictEqual(s.write(crlf(framed), 'echo hi\nls'), crlf(framed.replace('git pull --ff-only --quiet', 'echo hi\nls')));
    assert.strictEqual(s.read(crlf(framed)), 'git pull --ff-only --quiet');
    assert.strictEqual(s.write(SHELL, 'git pull --ff-only --quiet'), SHELL);
  });

  t('script: no fence reads empty and a write appends one after the body', () => {
    const s = FIELDS.script;
    const head = '---\ncron: x\nrun: shell\n---\n';
    assert.strictEqual(s.read(head + 'note\n'), '');
    assert.strictEqual(s.write(head + 'note\n', 'echo hi'), head + 'note\n\n```bash\necho hi\n```\n');
    assert.strictEqual(s.write(head, 'echo hi'), head + '```bash\necho hi\n```\n');
    assert.strictEqual(s.write(head + 'note\n', ''), head + 'note\n');
  });

  t('script: an unclosed fence is unreadable; summary is the first non-empty line', () => {
    const s = FIELDS.script;
    assert.strictEqual(s.read('---\nrun: shell\n---\n```bash\nls\n'), UNREADABLE);
    assert.deepStrictEqual(s.summary('\n  git pull\nls', ctx), { text: 'git pull', tone: 'set' });
    assert.deepStrictEqual(s.summary('', ctx), { text: 'Empty script', tone: 'err' });
  });

  const INNER = 'cat > n.md <<EOF\n```\nsample\n```\nEOF\necho after';
  /** What the Script box does: one write per keystroke. */
  const typed = (text: string, v: string): string => [...v].reduce((out, _, i) => FIELDS.script.write(out, v.slice(0, i + 1)), text);
  const runs = (text: string): string | null => {
    const { job, errors } = parseJob('a', text, 'mac');
    assert.deepStrictEqual(errors, []);
    return job!.script;
  };

  t('script, inner fence pasted: a line of three backticks gets a longer fence, and the job runs the whole script', () => {
    const out = FIELDS.script.write(SHELL, INNER);
    assert.strictEqual(out, SHELL.replace('```bash\ngit pull --ff-only --quiet\n```', '````bash\n' + INNER + '\n````'));
    assert.strictEqual(FIELDS.script.read(out), INNER);
    assert.strictEqual(runs(out), INNER);
  });

  t('script, inner fence typed: one write per character ends in the same bytes as one write', () => {
    assert.strictEqual(typed(SHELL, INNER), FIELDS.script.write(SHELL, INNER));
  });

  t('script, inner fence: the fence is one longer than the longest line of backticks, trailing blanks or not; other lines do not count', () => {
    const fenceFor = (v: string) => FIELDS.script.write(SHELL, v).split('\n').find(l => l.endsWith('bash'));
    assert.strictEqual(fenceFor('a\n````\nb\n```'), '`````bash');
    assert.strictEqual(fenceFor('a\n```  \nb'), '````bash');
    assert.strictEqual(fenceFor('a\n``\n  ```\n```js\nb'), '```bash');
  });

  t('script, inner fence removed again: nothing of it is left behind, the script reads right and the job is valid', () => {
    const out = FIELDS.script.write(FIELDS.script.write(SHELL, INNER), 'echo after');
    assert.strictEqual(out, SHELL.replace('```bash\ngit pull --ff-only --quiet\n```', '````bash\necho after\n````'));
    assert.strictEqual(FIELDS.script.read(out), 'echo after');
    assert.strictEqual(runs(out), 'echo after');
  });

  t('script, inner fence in a CRLF file: every line keeps CRLF, the fences included', () => {
    assert.strictEqual(FIELDS.script.write(crlf(SHELL), INNER), crlf(FIELDS.script.write(SHELL, INNER)));
    assert.strictEqual(runs(FIELDS.script.write(crlf(SHELL), INNER)), INNER);
  });

  t('script, inner fence with no block in the file yet: the appended block has the longer fence', () => {
    const head = '---\ncron: "0 9 * * *"\nrun: shell\n---\n';
    const out = FIELDS.script.write(head + 'note\n', INNER);
    assert.strictEqual(out, head + 'note\n\n````bash\n' + INNER + '\n````\n');
    assert.strictEqual(runs(out), INNER);
  });

  t('script: an edit leaves a fence that is long enough as it is, trailing blanks and extra length included', () => {
    const at = (open: string, close: string, v: string) => SHELL.replace('```bash\ngit pull --ff-only --quiet\n```', `${open}\n${v}\n${close}`);
    assert.strictEqual(FIELDS.script.write(at('```bash ', '``` ', 'ls'), 'pwd'), at('```bash ', '``` ', 'pwd'));
    assert.strictEqual(FIELDS.script.write(at('`````bash', '`````', 'ls'), 'pwd'), at('`````bash', '`````', 'pwd'));
  });

  // --- prompt ---

  t('prompt: reads the body; a write replaces only it and ends with one newline', () => {
    const pr = FIELDS.prompt;
    assert.strictEqual(pr.read(SKILL), '/git-sync');
    const out = pr.write(SKILL, 'Do the thing.\nThen stop.\n\n');
    const fm = SKILL.slice(0, SKILL.indexOf('/git-sync'));
    assert.strictEqual(out, fm + 'Do the thing.\nThen stop.\n');
    assert.strictEqual(pr.write(crlf(SKILL), 'a\nb'), crlf(fm + 'a\nb\n'));
    assert.strictEqual(pr.write(SKILL, '/git-sync'), SKILL);
    assert.strictEqual(pr.write('---\nrun: claude\n---', 'hi'), '---\nrun: claude\n---\nhi\n');
  });

  t('prompt: summary is the first line, cut at 60 with …; empty is the red "No prompt yet"', () => {
    const pr = FIELDS.prompt;
    assert.deepStrictEqual(pr.summary('/git-sync', ctx), { text: '/git-sync', tone: 'set' });
    assert.deepStrictEqual(pr.summary('', ctx), { text: 'No prompt yet', tone: 'err' });
    const long = 'x'.repeat(70);
    assert.deepStrictEqual(pr.summary(long + '\nmore', ctx), { text: 'x'.repeat(60) + '…', tone: 'set' });
    assert.deepStrictEqual(pr.summary('x'.repeat(60), ctx), { text: 'x'.repeat(60), tone: 'set' });
  });

  // --- model ---

  t('model: read, summaries, writes', () => {
    const m = FIELDS.model;
    assert.deepStrictEqual(m.read(SKILL), { model: 'opus', effort: 'medium' });
    assert.deepStrictEqual(m.summary({ model: 'opus', effort: 'medium' }, ctx), { text: 'opus · medium effort', tone: 'set' });
    assert.deepStrictEqual(m.summary({ model: null, effort: null }, ctx), { text: 'Default model', tone: 'dim' });
    assert.deepStrictEqual(m.summary({ model: null, effort: 'high' }, ctx), { text: 'Default model · high effort', tone: 'set' });
    const out = m.write(SKILL, { model: null, effort: 'medium' });
    assert.strictEqual(out, SKILL.split('\n').filter(l => !l.startsWith('model:')).join('\n'));
    const quoted = SKILL.replace('model: opus', 'model: "opus"');
    assert.strictEqual(m.write(quoted, m.read(quoted) as { model: string | null; effort: string | null }), quoted);
    assert.strictEqual(m.read('---\nmodel: >\n  opus\n---\n'), UNREADABLE);
  });

  // --- permission ---

  t('permission: read, summaries, remove', () => {
    const pm = FIELDS.permission;
    assert.strictEqual(pm.read(SKILL), 'acceptEdits');
    assert.deepStrictEqual(pm.summary('acceptEdits', ctx), { text: 'acceptEdits', tone: 'set' });
    assert.strictEqual(pm.read('---\nrun: claude\n---\n'), null);
    assert.deepStrictEqual(pm.summary(null, ctx), { text: 'Default', tone: 'dim' });
    const bypass = SKILL.replace('permission-mode: acceptEdits', 'permission-mode: bypassPermissions');
    assert.strictEqual(pm.read(bypass), 'bypassPermissions');
    assert.deepStrictEqual(pm.summary('bypassPermissions', ctx), { text: 'bypassPermissions', tone: 'err' });
    assert.strictEqual(pm.write(SKILL, null), SKILL.split('\n').filter(l => !l.startsWith('permission-mode:')).join('\n'));
  });

  t('permission: every mode the validator accepts reads as set', () => {
    for (const mode of PERMISSION_MODES) assert.deepStrictEqual(FIELDS.permission.summary(mode, ctx), { text: mode, tone: 'set' }, mode);
  });

  t('permission: no client or plugin file keeps its own copy of the routine mode list — shared/routine-file.ts owns it', () => {
    const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
    const copy = /\[\s*['"]plan['"]\s*,\s*['"]acceptEdits['"]\s*,\s*['"]auto['"]\s*\]/;
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true })
      .flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(ts|tsx|mjs)$/.test(e.name) ? [path.join(dir, e.name)] : []);
    const generated = path.join(root, 'plugin', 'lib', 'routine-file.mjs');
    const hits = [...walk(path.join(root, 'client', 'src')), ...walk(path.join(root, 'plugin', 'lib'))]
      .filter(f => f !== generated && copy.test(fs.readFileSync(f, 'utf8')))
      .map(f => path.relative(root, f));
    assert.deepStrictEqual(hits, []);
  });

  // --- limits ---

  t('limits: read and kind-aware summaries', () => {
    const lm = FIELDS.limits;
    assert.deepStrictEqual(lm.read(SKILL), { maxTurns: '60', timeout: '30m', when: null });
    assert.deepStrictEqual(lm.summary({ maxTurns: '60', timeout: '30m', when: null }, ctx), { text: '60 turns · 30m timeout', tone: 'set' });
    const none = lm.read('---\nrun: claude\n---\n');
    assert.deepStrictEqual(none, { maxTurns: null, timeout: null, when: null });
    assert.deepStrictEqual(lm.summary({ maxTurns: null, timeout: null, when: null }, ctx), { text: 'No turn limit · 1h timeout (default)', tone: 'dim' });
    assert.deepStrictEqual(lm.summary({ maxTurns: null, timeout: null, when: null }, { pinCount: 0, kind: 'shell' }), { text: '1h timeout (default)', tone: 'dim' });
    assert.deepStrictEqual(lm.summary({ maxTurns: '60', timeout: '2h', when: null }, { pinCount: 0, kind: 'shell' }), { text: '2h timeout', tone: 'set' });
    assert.deepStrictEqual(lm.summary({ maxTurns: null, timeout: null, when: 'exit 0' }, ctx), { text: 'No turn limit · 1h timeout (default) · gated', tone: 'set' });
  });

  t('limits: blank removes, a value writes in place', () => {
    const lm = FIELDS.limits;
    const at = lineOf(SKILL, 'timeout:') - 1;
    const out = lm.write(SKILL, { maxTurns: '60', timeout: '2h', when: null });
    assert.strictEqual(out.split('\n')[at], SKILL.split('\n')[at].replace('30m', '2h'));
    onlyLineChanged(SKILL, out, at);
    assert.strictEqual(lm.write(SKILL, { maxTurns: '', timeout: '30m', when: null }), SKILL.split('\n').filter(l => !l.startsWith('max-turns:')).join('\n'));
    assert.strictEqual(lm.write(SHELL, { maxTurns: null, timeout: '2h', when: null }), SHELL.replace('enabled: true\n', 'enabled: true\ntimeout: 2h\n'));
  });

  // --- limits: the when: gate (raw shell line: never unquoted, never comment-cut) ---

  t('F5 when: set lands after timeout, clear removes it, a timeout edit leaves it byte-identical', () => {
    const lm = FIELDS.limits;
    const set = lm.write(SKILL, { maxTurns: '60', timeout: '30m', when: 'node x.mjs decide --peek' });
    const lines = set.split('\n');
    assert.strictEqual(lines[lineOf(SKILL, 'timeout:')], 'when: node x.mjs decide --peek');
    assert.strictEqual(parseJob('a', set, 'mac').job?.when, 'node x.mjs decide --peek');
    assert.strictEqual(lm.write(set, { maxTurns: '60', timeout: '30m', when: null }), SKILL);
    assert.strictEqual(lm.write(set, { maxTurns: '60', timeout: '30m', when: '  ' }), SKILL);
    const at = lineOf(set, 'timeout:') - 1;
    const edited = lm.write(set, { maxTurns: '60', timeout: '2h', when: 'node x.mjs decide --peek' });
    onlyLineChanged(set, edited, at);
  });

  t('F6 when: with quotes reads back exactly and writes verbatim on a file without it', () => {
    const lm = FIELDS.limits;
    const cmd = '"$HOME/x" decide --base "main"';
    const withIt = SKILL.replace(/(timeout:[^\n]*\n)/, `$1when: ${cmd}\n`);
    assert.strictEqual((lm.read(withIt) as { when: string | null }).when, cmd);
    const out = lm.write(SKILL, { maxTurns: '60', timeout: '30m', when: cmd });
    assert.ok(out.split('\n').includes(`when: ${cmd}`));
    assert.strictEqual(parseJob('a', out, 'mac').job?.when, cmd);
    assert.strictEqual((lm.read(out) as { when: string | null }).when, cmd);
  });

  t('F7 when: with a # reads back exactly and writes verbatim on a file without it', () => {
    const lm = FIELDS.limits;
    const cmd = 'echo "a #b"; exit 10';
    const withIt = SKILL.replace(/(timeout:[^\n]*\n)/, `$1when: ${cmd}\n`);
    assert.strictEqual((lm.read(withIt) as { when: string | null }).when, cmd);
    const out = lm.write(SKILL, { maxTurns: '60', timeout: '30m', when: cmd });
    assert.ok(out.split('\n').includes(`when: ${cmd}`));
    assert.strictEqual(parseJob('a', out, 'mac').job?.when, cmd);
  });

  t('F8 replacing a when: holding a # writes exactly the new line, nothing re-appended', () => {
    const lm = FIELDS.limits;
    const withIt = SKILL.replace(/(timeout:[^\n]*\n)/, '$1when: echo "a #b"; exit 10\n');
    const out = lm.write(withIt, { maxTurns: '60', timeout: '30m', when: 'true' });
    const at = lineOf(withIt, 'when:') - 1;
    assert.strictEqual(out.split('\n')[at], 'when: true');
    onlyLineChanged(withIt, out, at);
    const crlfIn = crlf(withIt);
    assert.strictEqual(lm.write(crlfIn, { maxTurns: '60', timeout: '30m', when: 'true' }).split('\n')[at], 'when: true\r');
  });

  t('when: is routed to the limits row', () => {
    const text = SHELL.replace('enabled: true\n', 'enabled: true\nwhen: true\n');
    const r = parseJob('a', text, 'mac');
    assert.deepStrictEqual(routeErrors(text, r.errors, 'shell').byField.limits, [{ line: lineOf(text, 'when:'), message: 'when is only for run: claude' }]);
  });

  t('limits: the timeout unit is the file\'s, the pick before any timeout, and none for an unparsed one', () => {
    assert.deepStrictEqual(timeoutUnitView('30m', null), { amount: '30', shown: 'm', commit: 'm' });
    assert.deepStrictEqual(timeoutUnitView('30m', 'h'), { amount: '30', shown: 'm', commit: 'm' });
    assert.deepStrictEqual(timeoutUnitView(null, null), { amount: '', shown: 'm', commit: 'm' });
    assert.deepStrictEqual(timeoutUnitView(null, 's'), { amount: '', shown: 's', commit: 's' });
    assert.deepStrictEqual(timeoutUnitView('90', null), { amount: '90', shown: null, commit: 'm' });
    assert.deepStrictEqual(timeoutUnitView('90', 'h'), { amount: '90', shown: 'h', commit: 'h' });
    assert.deepStrictEqual(timeoutUnitView('1.5h', null), { amount: '1.5h', shown: null, commit: 'm' });
  });

  t('limits: a typed amount keeps the unit that was on screen, so clearing 2h and typing 3 writes 3h', () => {
    const cases: Array<[Parameters<typeof timeoutAmountEdit>, ReturnType<typeof timeoutAmountEdit>]> = [
      [['2h', null, ''], { timeout: null, pick: 'h' }],
      [['2h', 's', ''], { timeout: null, pick: 'h' }],
      [['30s', null, ' '], { timeout: null, pick: 's' }],
      [[null, 'h', '3'], { timeout: '3h', pick: 'h' }],
      [[null, null, ''], { timeout: null, pick: null }],
      [[null, null, '3'], { timeout: '3m', pick: null }],
      [['30m', null, '45'], { timeout: '45m', pick: null }],
      [['90', null, ''], { timeout: null, pick: null }],
    ];
    for (const [args, want] of cases) assert.deepStrictEqual(timeoutAmountEdit(...args), want, JSON.stringify(args));
  });

  t('limits: a unit click rewrites a parsed timeout, repairs a bare whole number, and writes nothing otherwise', () => {
    assert.strictEqual(timeoutWithUnit('30m', 'h'), '30h');
    assert.strictEqual(timeoutWithUnit('90', 's'), '90s');
    assert.strictEqual(timeoutWithUnit(' 90 ', 's'), '90s');
    assert.strictEqual(timeoutWithUnit('1.5h', 'm'), null);
    assert.strictEqual(timeoutWithUnit('0', 'm'), null);
    assert.strictEqual(timeoutWithUnit(null, 'm'), null);
  });

  // --- tools ---

  t('tools: read, summaries, writes, block list unreadable', () => {
    const tl = FIELDS.tools;
    assert.deepStrictEqual(tl.read(SKILL), ['Bash', 'Read']);
    assert.deepStrictEqual(tl.summary(['Bash', 'Read'], ctx), { text: 'Bash, Read', tone: 'set' });
    assert.deepStrictEqual(tl.read('---\nrun: claude\n---\n'), []);
    assert.deepStrictEqual(tl.summary([], ctx), { text: 'Any tool', tone: 'dim' });
    assert.strictEqual(tl.write(SKILL, []), SKILL.split('\n').filter(l => !l.startsWith('allowed-tools:')).join('\n'));
    assert.strictEqual(tl.read('---\nrun: claude\nallowed-tools:\n  - Bash\n---\nhi\n'), UNREADABLE);
    assert.strictEqual(tl.write(SKILL, ['Bash', 'Read']), SKILL);
    const at = lineOf(SKILL, 'allowed-tools:') - 1;
    onlyLineChanged(SKILL, tl.write(SKILL, ['Bash']), at);
  });

  // --- visibility and routing ---

  t('visibleFields: table order per kind', () => {
    assert.deepStrictEqual(visibleFields('shell'), ['schedule', 'repos', 'script', 'limits']);
    assert.deepStrictEqual(visibleFields('claude'), ['schedule', 'repos', 'prompt', 'model', 'permission', 'limits', 'tools']);
    assert.deepStrictEqual(visibleFields(null), ['schedule', 'repos', 'limits']);
  });

  /** The validator's own errors for `text`, so a case holds no message text of its own. */
  const errorsOf = (text: string) => parseJob('a', text, 'mac').errors;
  const claudeFile = (...extra: string[]): string => ['---', 'cron: 0 7 * * *', 'run: claude', ...extra, '---', 'hi', ''].join('\n');
  const shellFile = (...body: string[]): string => ['---', 'cron: 0 7 * * *', 'run: shell', '---', ...body, ''].join('\n');
  /** Every error of `text` lands in the one row `field`, and none in `rest`. */
  const allIn = (text: string, errors: JobError[], kind: 'claude' | 'shell', field: FieldId): void => {
    assert.strictEqual(errors.length, 1, JSON.stringify(errors));
    assert.deepStrictEqual(routeErrors(text, errors, kind), { byField: { [field]: errors }, rest: [] });
  };

  t('routeErrors: what the validator reports about a missing part goes to that part\'s row', () => {
    const noCron = claudeFile().replace('cron: 0 7 * * *\n', '');
    allIn(noCron, errorsOf(noCron), 'claude', 'schedule');
    const noPrompt = claudeFile().replace('hi\n', '');
    allIn(noPrompt, errorsOf(noPrompt), 'claude', 'prompt');
    const noBlock = shellFile('just prose');
    allIn(noBlock, errorsOf(noBlock), 'shell', 'script');
    const openBlock = shellFile('x', '```bash', 'one');
    allIn(openBlock, errorsOf(openBlock), 'shell', 'script');
  });

  t('routeErrors: a repo name two listed pins share is the Repos row\'s error', () => {
    const text = claudeFile('foreach: [api]');
    const { job } = parseJob('a', text, 'mac');
    assert.ok(job);
    const pins = ['dir-a', 'dir-b'].map(dirName => ({ dirName, name: 'api', path: `/r/${dirName}`, listed: true }));
    allIn(text, checkPins(job, pins), 'claude', 'repos');
  });

  t('routeErrors: owned lines go to their row, hidden rows and unowned lines to rest', () => {
    const e = (line: number, message: string) => ({ line, message });
    const model = e(lineOf(SKILL, 'model:'), 'model must be one token');
    const comment = e(lineOf(SKILL, '# cwd:'), 'x');
    const whole = e(0, 'run is required');
    const cron = e(2, 'cron: bad');
    const r = routeErrors(SKILL, [model, comment, whole, cron], 'claude');
    assert.deepStrictEqual(r.byField, { model: [model], schedule: [cron] });
    assert.deepStrictEqual(r.rest, [comment, whole]);
    assert.deepStrictEqual(routeErrors(SKILL, [model], 'shell'), { byField: {}, rest: [model] });

    const noPrompt = claudeFile().replace('hi\n', '');
    const prompt = errorsOf(noPrompt);
    assert.strictEqual(prompt.length, 1);
    assert.deepStrictEqual(routeErrors(noPrompt, prompt, 'shell'), { byField: {}, rest: prompt });
  });

  t('routeErrors: an error on each key\'s line lands in the row that shows the key; run and enabled have no row', () => {
    const rows: Array<[string, FieldId | null]> = [
      ['cron', 'schedule'], ['foreach', 'repos'], ['cwd', 'repos'], ['model', 'model'], ['effort', 'model'], ['permission-mode', 'permission'],
      ['allowed-tools', 'tools'], ['max-turns', 'limits'], ['timeout', 'limits'], ['when', 'limits'], ['run', null], ['enabled', null],
    ];
    for (const [key, field] of rows) {
      const err = { line: 2, message: 'x' };
      const want = field === null ? { byField: {}, rest: [err] } : { byField: { [field]: [err] }, rest: [] };
      assert.deepStrictEqual(routeErrors(`---\n${key}: v\n---\nhi\n`, [err], 'claude'), want, key);
    }
  });

  t('every key a job file may carry, bar run and enabled, is owned by exactly one field, and no field owns another key', () => {
    const owned = Object.values(FIELDS).flatMap(field => field.keys);
    assert.deepStrictEqual([...owned].sort(), KEY_ORDER.filter(k => k !== 'run' && k !== 'enabled').sort());
  });

  // --- schedule presets ---

  const withCron = (value: string): string => setKey(SKILL, 'cron', value);
  const readCron = (value: string) => FIELDS.schedule.read(withCron(value));
  const daily = (hour: number, minute: number): Schedule => ({ preset: 'daily', hour, minute });

  t('schedule read: each preset from its raw cron text, a quoted value alike', () => {
    assert.deepStrictEqual(readCron('manual'), { preset: 'manual' });
    assert.deepStrictEqual(readCron('25 * * * *'), { preset: 'hourly', minute: 25, every: 1 });
    assert.deepStrictEqual(readCron('25 */6 * * *'), { preset: 'hourly', minute: 25, every: 6 });
    assert.deepStrictEqual(readCron('25 9 * * *'), daily(9, 25));
    assert.deepStrictEqual(readCron('"25 9 * * *"'), daily(9, 25));
    assert.deepStrictEqual(readCron('25 9 * * 1-5'), { preset: 'weekdays', hour: 9, minute: 25 });
    assert.deepStrictEqual(readCron('25 9 * * 1,4'), { preset: 'weekly', days: [1, 4], hour: 9, minute: 25 });
    assert.deepStrictEqual(readCron('25 9 * * 0,7'), { preset: 'weekly', days: [0], hour: 9, minute: 25 });
    assert.deepStrictEqual(FIELDS.schedule.read(SKILL), daily(22, 0));
  });

  t('schedule read: near-misses and mid-typing text are Custom with their text, a missing line is Custom empty', () => {
    for (const text of ['25 9 * * 1-3', '25 */5 * * *', '25 9 1 * *', '*/15 * * * *', '25 9 * 1 *', '0-5 9 * * *', '*/1', '25 9 * *']) {
      assert.deepStrictEqual(readCron(text), { preset: 'custom', text }, text);
    }
    assert.deepStrictEqual(FIELDS.schedule.read(setKey(SKILL, 'cron', null)), { preset: 'custom', text: '' });
  });

  t('schedule write: presets are quoted and keep the line comment, Manual is bare, Weekly with no day writes nothing', () => {
    const out = FIELDS.schedule.write(SKILL, daily(9, 25));
    assert.ok(out.split('\n')[1].startsWith('cron: "25 9 * * *"'), out.split('\n')[1]);
    assert.ok(out.split('\n')[1].endsWith('# five fields, local time of the machine that runs it'));
    onlyLineChanged(SKILL, out, 1);
    const manual = FIELDS.schedule.write(SKILL, { preset: 'manual' });
    assert.ok(manual.split('\n')[1].startsWith('cron: manual '), manual.split('\n')[1]);
    assert.ok(manual.split('\n')[1].endsWith('# five fields, local time of the machine that runs it'));
    assert.strictEqual(FIELDS.schedule.write(SKILL, { preset: 'weekly', days: [], hour: 9, minute: 25 }), SKILL);
    assert.strictEqual(fmValue(FIELDS.schedule.write(SKILL, { preset: 'custom', text: '*/15 9-17 * * 1-5' }), 'cron')!.value, '*/15 9-17 * * 1-5');
    assert.ok(FIELDS.schedule.write(SKILL, { preset: 'custom', text: '*/15 9-17 * * 1-5' }).includes('cron: "*/15 9-17 * * 1-5"'));
    assert.strictEqual(FIELDS.schedule.write(SKILL, FIELDS.schedule.read(SKILL) as Schedule), SKILL);
    assert.strictEqual(FIELDS.schedule.write(withCron('>'), daily(9, 0)), withCron('>'));
  });

  t('schedule write: an absent line goes before the closing fence, CRLF survives', () => {
    const bare = '---\nrun: claude\n---\nhi\n';
    assert.strictEqual(FIELDS.schedule.write(bare, daily(9, 0)), '---\nrun: claude\ncron: "0 9 * * *"\n---\nhi\n');
    const out = FIELDS.schedule.write(crlf(SKILL), daily(9, 25));
    assert.strictEqual(out.split('\n').length, SKILL.split('\n').length);
    assert.ok(out.split('\n').every((l, i, a) => i === a.length - 1 || l.endsWith('\r')));
  });

  t('schedule write: a blank Custom removes the cron line, never writes cron: ""', () => {
    const at = lineOf(SKILL, 'cron:') - 1;
    const without = SKILL.split('\n').filter((_, i) => i !== at).join('\n');
    for (const text of ['', '   ']) {
      const out = FIELDS.schedule.write(SKILL, { preset: 'custom', text });
      assert.strictEqual(fmValue(out, 'cron'), null, JSON.stringify(text));
      assert.strictEqual(out, without, JSON.stringify(text));
    }
    const bare = setKey(SKILL, 'cron', null);
    assert.strictEqual(FIELDS.schedule.write(bare, { preset: 'custom', text: '' }), bare);
    const out = FIELDS.schedule.write(crlf(SKILL), { preset: 'custom', text: '' });
    assert.strictEqual(out, crlf(without));
    assert.strictEqual(FIELDS.schedule.write(withCron('>'), { preset: 'custom', text: '' }), withCron('>'));
  });

  t('schedule: read(write(t, s)) round-trips one value of every preset', () => {
    const values: Schedule[] = [
      { preset: 'manual' }, { preset: 'hourly', minute: 25, every: 1 }, { preset: 'hourly', minute: 0, every: 12 }, daily(9, 25),
      { preset: 'weekdays', hour: 7, minute: 5 }, { preset: 'weekly', days: [0, 3, 6], hour: 23, minute: 59 },
      { preset: 'custom', text: '*/15 9-17 * * 1-5' }, { preset: 'custom', text: '25 9 1 * *' },
    ];
    for (const v of values) assert.deepStrictEqual(FIELDS.schedule.read(FIELDS.schedule.write(SKILL, v)), v, JSON.stringify(v));
    assert.strictEqual(cronFor({ preset: 'weekly', days: [], hour: 9, minute: 0 }), null);
    assert.strictEqual(cronFor({ preset: 'manual' }), 'manual');
    assert.strictEqual(cronFor({ preset: 'hourly', minute: 25, every: 2 }), '25 */2 * * *');
  });

  t('schedule summary: every preset, Mon-first weekdays, and the Custom states', () => {
    const s = (v: Schedule) => FIELDS.schedule.summary(v, ctx);
    assert.strictEqual(s({ preset: 'manual' }).text, 'Manual · Run now only');
    assert.strictEqual(s({ preset: 'hourly', minute: 25, every: 1 }).text, 'Every hour at :25');
    assert.strictEqual(s({ preset: 'hourly', minute: 25, every: 2 }).text, 'Every 2h at :25');
    assert.strictEqual(s(daily(9, 25)).text, 'Daily at 09:25');
    assert.strictEqual(s({ preset: 'weekdays', hour: 9, minute: 25 }).text, 'Weekdays at 09:25');
    assert.strictEqual(s({ preset: 'weekly', days: [1, 4], hour: 9, minute: 25 }).text, 'Mon, Thu at 09:25');
    assert.strictEqual(s({ preset: 'weekly', days: [0, 6], hour: 9, minute: 25 }).text, 'Sat, Sun at 09:25');
    assert.strictEqual(s({ preset: 'custom', text: '*/15 9-17 * * 1-5' }).text, 'Every 15 minutes, 09:00–17:45, Mon–Fri');
    assert.deepStrictEqual(s({ preset: 'custom', text: '25 9 *' }), { text: 'Cron needs fixing', tone: 'err' });
    assert.deepStrictEqual(s({ preset: 'custom', text: '' }), { text: 'No schedule', tone: 'err' });
  });

  t('switchPreset: carries time where both sides have one, derives through read, defaults to 09:00', () => {
    assert.deepStrictEqual(switchPreset(daily(9, 25), 'weekdays'), { preset: 'weekdays', hour: 9, minute: 25 });
    assert.deepStrictEqual(switchPreset(daily(9, 25), 'hourly'), { preset: 'hourly', minute: 25, every: 1 });
    assert.deepStrictEqual(switchPreset({ preset: 'hourly', minute: 25, every: 1 }, 'daily'), daily(9, 25));
    assert.deepStrictEqual(switchPreset(daily(9, 25), 'weekly'), { preset: 'weekly', days: [], hour: 9, minute: 25 });
    assert.deepStrictEqual(switchPreset({ preset: 'weekdays', hour: 9, minute: 25 }, 'custom'), { preset: 'custom', text: '25 9 * * 1-5' });
    assert.deepStrictEqual(switchPreset({ preset: 'custom', text: '0 14 * * *' }, 'daily'), daily(14, 0));
    assert.deepStrictEqual(switchPreset({ preset: 'custom', text: '*/15 * * * *' }, 'daily'), daily(9, 0));
    assert.deepStrictEqual(switchPreset(daily(9, 25), 'manual'), { preset: 'manual' });
    assert.deepStrictEqual(switchPreset({ preset: 'custom', text: '*/15 * * * *' }, 'manual'), { preset: 'manual' });
    assert.deepStrictEqual(switchPreset({ preset: 'manual' }, 'daily'), daily(9, 0));
  });

  t('scheduleEdit: a writable edit clears the view, Weekly with no day writes nothing, Custom keeps its view and is written', () => {
    const weekly = (days: number[]): Schedule => ({ preset: 'weekly', days, hour: 9, minute: 25 });
    const custom = (text: string): Schedule => ({ preset: 'custom', text });
    assert.deepStrictEqual(scheduleEdit(daily(9, 25)), { view: null, write: daily(9, 25) });
    assert.deepStrictEqual(scheduleEdit(weekly([])), { view: weekly([]), write: null });
    assert.deepStrictEqual(scheduleEdit(weekly([1])), { view: null, write: weekly([1]) });
    assert.deepStrictEqual(scheduleEdit(custom('0 14 * * *')), { view: custom('0 14 * * *'), write: custom('0 14 * * *') });
    assert.deepStrictEqual(scheduleEdit(custom('')), { view: custom(''), write: custom('') });
    assert.deepStrictEqual(scheduleEdit({ preset: 'manual' }), { view: null, write: { preset: 'manual' } });
  });

  t('schedulePick: same preset is a no-op, Custom starts from the file and writes nothing, the rest go through switchPreset', () => {
    const text = withCron('"25 9 * * *"');
    assert.strictEqual(schedulePick(text, daily(9, 25), 'daily'), null);
    assert.deepStrictEqual(schedulePick(text, daily(9, 25), 'custom'), { view: { preset: 'custom', text: '25 9 * * *' }, write: null });
    assert.deepStrictEqual(schedulePick(setKey(SKILL, 'cron', null), { preset: 'manual' }, 'custom'), { view: { preset: 'custom', text: '' }, write: null });
    assert.deepStrictEqual(schedulePick(text, daily(9, 25), 'weekly'), { view: { preset: 'weekly', days: [], hour: 9, minute: 25 }, write: null });
    const weekdays = schedulePick(text, daily(9, 25), 'weekdays');
    assert.deepStrictEqual(weekdays, { view: null, write: { preset: 'weekdays', hour: 9, minute: 25 } });
    assert.deepStrictEqual(schedulePick(text, { preset: 'custom', text: '0 14 * * *' }, 'daily'), { view: null, write: daily(14, 0) });
    assert.strictEqual(fmValue(FIELDS.schedule.write(text, weekdays!.write!), 'cron')?.value, '25 9 * * 1-5');
  });

  t('validTime: only a whole HH:MM is accepted', () => {
    assert.strictEqual(validTime('09:30'), true);
    assert.strictEqual(validTime('9:30'), false);
    assert.strictEqual(validTime(''), false);
  });

  t('validMinute: one or two digits up to 59, surrounding spaces allowed', () => {
    for (const s of ['0', '59', ' 7 ']) assert.strictEqual(validMinute(s), true, s);
    for (const s of ['60', '-1', '1.5', '', '123']) assert.strictEqual(validMinute(s), false, s);
  });

  // --- Repos control (#581) ---

  const mkPin = (dirName: string, name: string, listed = true) => ({ dirName, name, path: `/p/${dirName}`, listed });

  t('reposPickList: picks first in order, then every listed pin no pick means; an unpinned pick stays first', () => {
    const pins = [mkPin('-a', 'a'), mkPin('-b', 'b'), mkPin('-c', 'c'), mkPin('-off', 'off', false)];
    const values = (picks: string[]) => reposPickList({ mode: 'pick', picks, cwd: '' }, pins).map(c => c.value);
    assert.deepStrictEqual(values(['b']), ['b', 'a', 'c']);
    assert.deepStrictEqual(values(['z']), ['z', 'a', 'b', 'c']);
    assert.deepStrictEqual(values(['-b']), ['-b', 'a', 'c'], 'a pick by dirName already means b');
  });

  t('picking a pin whose name the list cannot hold writes its dirName, and the file means that pin again (#944)', () => {
    const pins = [['-w-api--old', 'api, old'], ['-w-api', 'api'], ['-w-C--', 'C #']].map(([dirName, name]) => ({ dirName, name, path: `/w/${name}`, listed: true }));
    const r = FIELDS.repos;
    const empty = { mode: 'pick' as const, picks: [], cwd: '' };
    for (const pin of pins) {
      const chip = reposPickList(empty, pins).find(c => c.name === pin.name)!;
      const text = r.write(SKILL, reposFlip(empty, chip.value));
      const { job, errors } = parseJob('nightly', text, 'wsl');
      assert.deepStrictEqual(errors, [], pin.name);
      assert.deepStrictEqual(job?.foreach, [pin.name === 'api' ? 'api' : pin.dirName]);
      assert.deepStrictEqual(matchPin((job!.foreach as string[])[0], pins), { pin });
    }
  });

  t('reposPickList: two pins named api are two chips, valued by dirName and labelled with their paths (#852)', () => {
    const pins = [mkPin('-w-api', 'api'), mkPin('-o-api', 'api'), mkPin('-web', 'web')];
    assert.deepStrictEqual(reposPickList({ mode: 'pick', picks: ['-o-api'], cwd: '' }, pins), [
      { value: '-o-api', name: 'api', where: '/p/-o-api' }, { value: '-w-api', name: 'api', where: '/p/-w-api' }, { value: 'web', name: 'web', where: null }
    ]);
    assert.deepStrictEqual(reposPickList({ mode: 'pick', picks: ['api'], cwd: '' }, pins).map(c => c.value), ['api', '-w-api', '-o-api', 'web'], 'an ambiguous pick means neither');
  });

  t('reposSwitch: Pick starts from every pin or keeps its picks; other modes clear them; cwd survives; same mode is null', () => {
    const pins = ['a', 'b', 'c'];
    assert.deepStrictEqual(reposSwitch({ mode: 'all', picks: [], cwd: '~/x' }, 'pick', pins), { mode: 'pick', picks: pins, cwd: '~/x' });
    assert.deepStrictEqual(reposSwitch({ mode: 'all', picks: ['b'], cwd: '~/x' }, 'pick', pins), { mode: 'pick', picks: ['b'], cwd: '~/x' });
    assert.deepStrictEqual(reposSwitch({ mode: 'pick', picks: ['b'], cwd: '~/x' }, 'all', pins), { mode: 'all', picks: [], cwd: '~/x' });
    assert.deepStrictEqual(reposSwitch({ mode: 'pick', picks: ['b'], cwd: '~/x' }, 'cwd', pins), { mode: 'cwd', picks: [], cwd: '~/x' });
    assert.strictEqual(reposSwitch({ mode: 'pick', picks: ['b'], cwd: '~/x' }, 'pick', pins), null);
  });

  t('reposFlip: removes a pick that is there, appends one that is not', () => {
    const v = { mode: 'pick' as const, picks: ['a', 'b'], cwd: '' };
    assert.deepStrictEqual(reposFlip(v, 'a'), { mode: 'pick', picks: ['b'], cwd: '' });
    assert.deepStrictEqual(reposFlip(v, 'c'), { mode: 'pick', picks: ['a', 'b', 'c'], cwd: '' });
  });

  t('defaultTimeoutText: the largest unit that divides exactly, defaulting to the shared 1h', () => {
    assert.strictEqual(defaultTimeoutText(), '1h');
    assert.strictEqual(defaultTimeoutText(7_200_000), '2h');
    assert.strictEqual(defaultTimeoutText(5_400_000), '90m', '1.5h is not whole hours');
    assert.strictEqual(defaultTimeoutText(60_000), '1m');
    assert.strictEqual(defaultTimeoutText(90_000), '90s');
  });

  t('defaultTimeoutText: every result is a value the timeout field accepts (TIMEOUT_RE)', () => {
    for (const ms of [undefined, 7_200_000, 5_400_000, 60_000, 90_000]) {
      const text = defaultTimeoutText(ms);
      assert.ok(TIMEOUT_RE.test(text), `${text} matches TIMEOUT_RE`);
    }
  });

  t('JobRows.tsx: the blank-timeout hint derives its figure, no `the 1h default` literal', () => {
    const rows = fs.readFileSync(new URL('../../client/src/components/routines/JobRows.tsx', import.meta.url), 'utf8');
    assert.ok(rows.includes('Blank timeout = the '), 'the hint is still there');
    assert.ok(!rows.includes('the 1h default'), 'the literal figure is gone');
  });

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
