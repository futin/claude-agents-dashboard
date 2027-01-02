/**
 * A pin is identified by its dirName; its name is a folder's basename, which two pins can share. Run now and "run again" once looked pins up by name and ran
 * the job in both repos (#852), so a lookup by name may live only in the functions of `ALLOWED`, and no component decides for itself whether a job fans out.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findRepoRoot } from './docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const WRAPPER = 'plugin/lib/run-routine.mjs';

/** The functions that may look a pin or a step up by name, and why each is right. */
const ALLOWED: { file: string; fn: string; why: string }[] = [
  { file: 'shared/routine-file.ts', fn: 'matchPin', why: 'the one lookup of a file entry; it reports a shared name as ambiguous' },
  { file: 'shared/routine-file.ts', fn: 'fileEntry', why: 'it looks for a second pin of the name, to write the dirName when there is one' },
  { file: 'client/src/lib/routines.ts', fn: 'pinStep', why: 'the fallback for a step whose folder is no pin, while the name is unique in the list; `pinFailed` starts no run from it' },
  { file: 'client/src/lib/routines.ts', fn: 'repeats', why: 'it looks nothing up: it compares two steps in the same place of two runs, and their folders with them' },
  { file: WRAPPER, fn: 'pickOnly', why: 'the `--only` lookup: dirName first, and a name that means two pins is refused' },
];

/**
 * A source line that looks a pin or a step up by name, as far as its text shows it. `.name` belongs to jobs, tools and branches too, so it counts only on a
 * variable called `p` or `pin`, on a line that reads `pins` or `pinned`, or in what a run is sent; a lookup spelled another way, or split over lines, passes.
 */
const BY_NAME: RegExp[] = [
  // A `.repo` compared with anything but null, or a step's (`s`, `step`) on the right.
  /\.repo [!=]==? (?!null\b)/, /[!=]==? s(tep)?\??\.repo\b/, /\.repo!/,
  // A pin's name compared, from either side.
  /\.name ===? entry\b/, /\bp(in)?\??\.name [!=]==? /, /[!=]==? p(in)?\??\.name\b/, /\bpin(s|ned)\b.*(\.name [!=]==? |(?<!dirName |[!=])[!=]==? [\w.?]+\.name\b)/,
  // A pin's name in an array (`[c.entry, c.pin?.name].some(…)`, a Map's `[p.name, p]`), or that name or a `.repo` handed to a membership test.
  /\[[^\]]*\bp(in)?\??\.name\b/, /\.(includes|indexOf|has|get)\([^()]*(\bp(in)?\??\.name|\.repo)\b(?!\.)/,
  // Anywhere in the pins a run is sent, a `map` over them included. `runNow`'s first argument is the job's name, and a `.repo.dirName` is a dirName.
  /\brunNow\([^,()]*,(?:[^()]|\([^()]*\)|\()*\.(repo|name)\b(?!\.)/, /\brun\((?:[^()]|\([^()]*\)|\()*\.(repo|name)\b(?!\.)/,
];
const FAN_OUT = /\bforeach\s*[!=]==?\s*null\b/;

/**
 * Blanks `/* … *\/` and `// …` comments, keeping line numbers. One pass, so a `/*` inside a line comment opens nothing; a quoted string is stepped over, so a
 * glob or a URL in it opens nothing either.
 */
function stripComments(src: string): string {
  return src.replace(/('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*")|\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, (c, quoted?: string) => quoted ?? c.replace(/[^\n]/g, ''));
}

/** The text of function or method `fn`: its first line to the line that closes it at the same indent, or null when the file has none. */
function bodyOf(src: string, fn: string): string | null {
  const m = new RegExp(`^([ \\t]*)(?:export )?(?:function )?${fn}\\([^\\n]*\\{\\n[\\s\\S]*?^\\1\\}`, 'm').exec(src);
  return m ? m[0] : null;
}

/** `file:line` of every pin or step looked up by name outside {@link ALLOWED}, and of every fan-out rule written in a component. */
export function scanPinIdentity(files: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    let src = stripComments(text);
    for (const a of ALLOWED) {
      const body = a.file === file ? bodyOf(src, a.fn) : null;
      if (body !== null) src = src.replace(body, () => body.replace(/[^\n]/g, ''));
    }
    src.split('\n').forEach((line, i) => {
      if (BY_NAME.some(re => re.test(line)) || (file.startsWith('client/src/components/') && FAN_OUT.test(line))) out.push(`${file}:${i + 1}`);
    });
  }
  return out;
}

function sources(root: string): Record<string, string> {
  const out: Record<string, string> = { [WRAPPER]: fs.readFileSync(path.join(root, WRAPPER), 'utf8') };
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) out[path.relative(root, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
    }
  };
  for (const dir of ['client/src', 'server', 'shared']) walk(path.join(root, dir));
  return out;
}

export function run(): number {
  console.log('\n=== pin identity ===\n');
  let p = 0, f = 0;
  const files = sources(findRepoRoot(path.dirname(fileURLToPath(import.meta.url))));

  if (test('no pin or step is looked up by name outside the allowed functions, and no component has its own fan-out rule', () => {
    assert.deepStrictEqual(scanPinIdentity(files), []);
  })) p++; else f++;

  if (test('every allowed function exists and still looks something up by name', () => {
    for (const { file, fn } of ALLOWED) {
      const body = bodyOf(stripComments(files[file]), fn);
      assert.ok(body !== null, `${file} has no ${fn}`);
      assert.ok(body.split('\n').some(l => BY_NAME.some(re => re.test(l))), `${fn} needs no exception`);
    }
  })) p++; else f++;

  const C = 'client/src/components/routines/X.tsx';
  const cases: [string, string, string, boolean][] = [
    ['run again by the step\'s repo', C, 'onClick={() => ctl.runNow(run.job, [step.repo!])}', true],
    ['a popover row run by its name', C, 'onClick={() => run([o.name])}', true],
    ['the failed rows run by their names', C, 'onClick={() => run(failed.map(o => o.name))}', true],
    ['the failed rows run by their names, the parameter in parentheses', C, 'onClick={() => ctl.runNow(row.name, failed.map((o) => o.name))}', true],
    ['the failed rows run by key, a name drawn after', C, 'onClick={() => run(failed.map(o => o.key))}>{o.name}</button>', false],
    ['a run by a repo object\'s dirName', C, 'ctx.unpin.run(a.repo.dirName);', false],
    ['a step found by its repo', 'client/src/lib/routines.ts', 'const step = last?.steps.find(s => s.repo === pin);', true],
    ['a second copy of the entry lookup', WRAPPER, 'const byName = listed.filter((p) => p.name === entry);', true],
    ['the wrapper\'s old --only filter by name', WRAPPER,
      'const wanted = this.only === null ? candidates : candidates.filter((c) => [c.entry, c.pin?.name, c.pin?.dirName].some((v) => v != null && this.only.includes(v)));', true],
    ['a list tested for a pin\'s name', WRAPPER, 'candidates.filter((c) => this.only.includes(c.pin.name))', true],
    ['a pin found by a step\'s repo', 'client/src/lib/x.ts', 'const pin = pins.find(p => p.name === step.repo);', true],
    ['a step\'s repo on the right', 'client/src/lib/x.ts', 'const row = rows.find(r => r.key === step.repo);', true],
    ['a label\'s repo on the right', 'server/lib/x.ts', 'const name = label.name !== label.repo ? label.name : null;', false],
    ['a pin found by a bare name', 'client/src/lib/x.ts', 'const pin = pins.find(p => p.name === name);', true],
    ['a pin found by a bare name under another variable', 'client/src/lib/x.ts', 'const pin = ctl.pins.find(x => x.name === name);', true],
    ['a name compared from the right', 'client/src/lib/x.ts', 'const pin = pins.find(p => name === p.name);', true],
    ['a name compared from the right under another variable', 'client/src/lib/x.ts', 'const pin = pins.find(x => name === x.name);', true],
    ['a loose comparison', 'client/src/lib/x.ts', 'const pin = pins.find(p => p.name == name);', true],
    ['a step\'s repo looked up in a list of names', 'client/src/lib/x.ts', 'const known = names.includes(step.repo);', true],
    ['pins keyed by name', 'client/src/lib/x.ts', 'const byName = new Map(pins.map(p => [p.name, p]));', true],
    ['a repo object\'s dirName', C, 'const selected = repo.dirName === cur.repo.dirName;', false],
    ['a repo object\'s dirName in a set', C, 'isOpen={open.has(a.repo.dirName)}', false],
    ['a pin found by dirName, held in a name', 'client/src/lib/x.ts', 'const at = pinned.findIndex(r => r.dirName === drag.name);', false],
    ['a job found by its name', 'server/lib/x.ts', 'const job = jobs.find(j => j.name === name);', false],
    ['a pin\'s name copied into a row', 'server/lib/x.ts', 'const base = { dirName: pin.dirName, name: pin.name, path: pin.path };', false],
    ['a pin\'s name drawn', C, '<option key={p.dirName} value={p.dirName}>{p.name}</option>', false],
    ['a component\'s own fan-out rule', C, 'const fanOut = job !== null && (job.foreach !== null);', true],
    ['a run by the job\'s name', C, 'onClick={() => ctl.runNow(row.name)}', false],
    ['a run by key', C, 'onClick={() => run([o.key])}', false],
    ['a repo compared with null', 'client/src/lib/routines.ts', 'return run.steps.some(s => s.repo !== null);', false],
    ['a comment', C, '// was ctl.runNow(run.job, [step.repo!])', false],
    ['a lookup after a line comment that holds a `/*`', 'server/lib/x.ts',
      '// reads .../memory/*.md\nconst pin = pins.find(p => p.name === name);\n/** Next. */', true],
    ['a lookup after a string that holds a `/*`', 'server/lib/x.ts', 'const glob = \'memory/*.md\';\nconst pin = pins.find(p => p.name === name);\n/** Next. */', true],
    ['a lookup in a block comment', 'server/lib/x.ts', '/*\n * const pin = pins.find(p => p.name === name);\n */', false],
    ['an allowed function', 'shared/routine-file.ts', 'export function matchPin(entry: string): X {\n  return pins.filter(p => p.name === entry);\n}', false],
    ['the same function in another file', 'server/lib/x.ts', 'export function matchPin(entry: string): X {\n  return pins.filter(p => p.name === entry);\n}', true],
  ];
  for (const [name, file, src, caught] of cases) {
    if (test(`scanner: ${name} is ${caught ? 'caught' : 'left alone'}`, () => { assert.strictEqual(scanPinIdentity({ [file]: src }).length, caught ? 1 : 0); })) p++; else f++;
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
