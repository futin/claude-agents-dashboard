/**
 * Pins the two rules that keep secrets off `GET /api/configs/file` and the configs payloads, because both came back after being fixed for one file kind at a
 * time (#372, #453, #524, #657 for the values; #301, #714 for the links; #851):
 *
 * 1. `server/lib/redact.ts` is the only scrubber under `server/`, and every body `readServableFile` serves went through it.
 * 2. Every function in `management.ts` that reads config rows holds them to their own tree with `linkFilter`, or says why it need not.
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

const OWNER = 'server/lib/redact.ts';
const MANAGEMENT = 'server/lib/management.ts';

/** Blanks both comment kinds in one pass, so the `/*` of a glob inside a `// …` comment opens nothing. `://` inside a URL string is left alone. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, '');
}

/** A regex literal: a slash where an expression may start, up to the next unescaped slash outside a character class. */
const REGEX_LITERAL = /(?<=(?:^|[=(,:;!&|?{}[\n]|return)\s*)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/g;
const REGEX_CALL = /\bRegExp\([^\n]*/g;
const SECRET_PATTERN = /password|Bearer\|Basic/i;
/** Vendor prefixes nothing but a credential list spells. */
const VENDOR_PREFIX = /ghp_|github_pat_|glpat-|xox[bp]-|\bAKIA/;

/** The files, among `files` (repo-relative path → text), that hold a scrubber pattern outside a comment, the owner excluded, sorted. */
export function scanScrubbers(files: Record<string, string>): string[] {
  return Object.entries(files).filter(([rel, text]) => {
    if (rel === OWNER) return false;
    const src = stripComments(text);
    return VENDOR_PREFIX.test(src) || [...src.matchAll(REGEX_LITERAL), ...src.matchAll(REGEX_CALL)].some(m => SECRET_PATTERN.test(m[0]));
  }).map(([rel]) => rel).sort();
}

/** Top-level functions of `src`, name → text up to the next one, comments blanked. */
function functionsOf(src: string): Map<string, string> {
  const text = stripComments(src);
  const heads = [...text.matchAll(/^(?:export )?(?:async )?function (\w+)/gm)];
  return new Map(heads.map((m, i) => [m[1], text.slice(m.index, heads[i + 1]?.index)]));
}

/** The `content:` expressions of `readServableFile` that no scrubber call stands behind: directly, or through one `const` of the same function. */
export function unscrubbedBodies(src: string): string[] {
  const body = functionsOf(src).get('readServableFile') ?? '';
  const scrubbed = /^(?:Buffer\.from\(JSON\.stringify\()?(?:scrubSecretText|redactSettings)\(/;
  return [...body.matchAll(/\bcontent\s*(?::\s*([^\n]*)|(?=[,}]))/g)].map(m => m[1] ?? 'content').filter(expr => {
    if (scrubbed.test(expr)) return false;
    const source = body.match(new RegExp(`\\bconst ${/^\w*/.exec(expr)![0] || '-'} = ([^\\n]*)`));
    return !source || !scrubbed.test(source[1]);
  });
}

/** The calls that read config rows off disk, and the `links` method that must hold each one to its tree. */
const READERS: Record<string, 'items' | 'hooks' | 'inside'> = {
  readSkillsDir: 'items', readMdDir: 'items', memoryItems: 'items', readHooksConfig: 'hooks', settingsHooks: 'hooks', readMcpJson: 'inside',
  readJsonIfFile: 'inside'
};

/** Callers whose reader calls need no filter, each with why; `calls` is how many. Every other caller is held to its tree. */
const UNFILTERED: Record<string, { calls: number; why: string }> = {
  readGlobalScope: { calls: 7, why: "~/.claude is the user's own, and a dotfiles setup links it out on purpose (#683)" },
  readProjectScope: { calls: 1, why: 'the memory store, which lies under ~/.claude and not in the project' },
  readPlugins: { calls: 1, why: 'the registry of installed plugins, which lies under ~/.claude' },
  readMcpJson: { calls: 1, why: 'a reader itself; its caller gates' },
  readMdDir: { calls: 1, why: 'its own recursion; its callers filter' },
  settingsHooks: { calls: 1, why: 'a reader itself; its callers filter' }
};
/** Every function that calls a reader. A new one must be added here, which is the moment to ask whose tree it reads. */
const CALLERS = ['pluginDeclarations', 'readGlobalScope', 'readMcpJson', 'readMdDir', 'readPlugin', 'readPlugins', 'readProjectScope', 'settingsHooks'];

/** What is wrong with the reader calls of `src`, one line per problem, each naming its function. */
export function linkProblems(src: string): string[] {
  const problems: string[] = [];
  const callers = new Set<string>();
  for (const [name, text] of functionsOf(src)) {
    const body = text.slice(text.indexOf('(') + 1);
    let unfiltered = 0;
    // Each `links.hooks(` vouches for one hooks read: the hooks are often filtered lines after they were read, so the filter cannot be looked for beside the
    // call, but a second read must not ride on the first one's filter.
    let hookFilters = body.split('links.hooks(').length - 1;
    for (const m of body.matchAll(new RegExp(`\\b(${Object.keys(READERS).join('|')})\\(`, 'g'))) {
      callers.add(name);
      const how = READERS[m[1]];
      // Rows are wrapped where they are read, so one bare call shows; a JSON read is gated on its own line (`await links.inside(p) ? readMcpJson(p…`).
      const held = how === 'items' ? body.slice(0, m.index).endsWith('links.items(')
        : how === 'inside' ? body.slice(body.lastIndexOf('\n', m.index) + 1, m.index).includes('links.inside(')
          : hookFilters-- > 0;
      if (!held) unfiltered++;
    }
    const allowed = UNFILTERED[name]?.calls ?? 0;
    if (unfiltered !== allowed) problems.push(`${name}: ${unfiltered} reader calls outside the link filter, ${allowed} expected`);
  }
  for (const name of callers) if (!CALLERS.includes(name)) problems.push(`${name}: a new caller of a config reader; hold it to its tree and list it`);
  for (const name of CALLERS) if (!callers.has(name)) problems.push(`${name}: listed, but calls no config reader any more`);
  return problems;
}

function tsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) tsFiles(abs, out);
    else if (entry.name.endsWith('.ts')) out.push(abs);
  }
  return out;
}

export function run(): number {
  console.log('\n=== config secrets: one scrubber, one link filter ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const management = fs.readFileSync(path.join(root, MANAGEMENT), 'utf8');

  const cases: [string, Record<string, string>, string[]][] = [
    ['a second name pattern counts', { 'server/api.ts': 'const R = /password|token/i;' }, ['server/api.ts']],
    ['an inline one counts', { 'server/api.ts': 'if (/passwd|PASSWORD/.test(k)) x();' }, ['server/api.ts']],
    ['one built with RegExp counts', { 'server/api.ts': "const R = new RegExp('password', 'i');" }, ['server/api.ts']],
    ['a second auth-scheme pattern counts', { 'server/api.ts': 'const R = /\\b(Bearer|Basic)\\s/;' }, ['server/api.ts']],
    ['a second prefix list counts', { 'server/api.ts': "const P = ['ghp_', 'xoxb-'];" }, ['server/api.ts']],
    ['the owner does not count', { [OWNER]: 'const R = /password/;' }, []],
    ['a glob in a line comment hides nothing after it', { 'server/api.ts': '// memory/*.md\nconst R = /password/;\n/* x */' }, ['server/api.ts']],
    ['a comment, a property and a string do not count', { 'server/api.ts': "// was /password/\nu.password = '';\nrun(['find-generic-password', '-a']);" }, []]
  ];
  for (const [name, files, want] of cases) tally(test(`scanner: ${name}`, () => { assert.deepStrictEqual(scanScrubbers(files), want); }));

  tally(test('under server/, only redact.ts holds a scrubber pattern', () => {
    const files: Record<string, string> = {};
    for (const abs of tsFiles(path.join(root, 'server'))) files[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
    const copies = scanScrubbers(files);
    assert.deepStrictEqual(copies, [], `use ${OWNER} instead: ${copies.join(', ')}`);
  }));

  tally(test('redact.ts still holds them: the guard watches live patterns', () => {
    assert.deepStrictEqual(scanScrubbers({ copy: fs.readFileSync(path.join(root, OWNER), 'utf8') }), ['copy']);
  }));

  tally(test('scanner: a body served without a scrubber call is reported', () => {
    const fn = (lines: string) => `export async function readServableFile(p: string) {\n${lines}\n}\n`;
    assert.deepStrictEqual(unscrubbedBodies(fn("  return { content: await fsp.readFile(p, 'utf8'), size };")), ["await fsp.readFile(p, 'utf8'), size };"]);
    assert.deepStrictEqual(unscrubbedBodies(fn('  const text = read(p);\n  return { content: text.slice(0, 9) };')), ['text.slice(0, 9) };']);
    assert.deepStrictEqual(unscrubbedBodies(fn('  const content = read(p);\n  return { path: p, content, size };')), ['content']);
    assert.deepStrictEqual(unscrubbedBodies(fn('  const text = scrubSecretText(read(p));\n  return { content: text.slice(0, 9) };')), []);
  }));

  tally(test('every body readServableFile serves went through redact.ts', () => {
    assert.ok((functionsOf(management).get('readServableFile') ?? '').match(/\bcontent:/g)!.length >= 3, 'the guard found the served bodies');
    assert.deepStrictEqual(unscrubbedBodies(management), []);
  }));

  tally(test('every config reader call in management.ts goes through the link filter, or is listed with why', () => {
    assert.deepStrictEqual(linkProblems(management), []);
  }));

  tally(test('scanner: a dropped filter, a new caller and a stale entry are each reported by name', () => {
    const names = (src: string) => [...new Set(linkProblems(src).map(s => s.split(':')[0]))];
    assert.deepStrictEqual(names(management.replace("links.items(readMdDir(path.join(installPath, 'rules'), source, 1))", "readMdDir(path.join(installPath, 'rules'), source, 1)")), ['readPlugin']);
    assert.deepStrictEqual(names(management + "\nasync function readExtras(d: string) {\n  return readSkillsDir(d, 'x');\n}\n"), ['readExtras']);
    assert.deepStrictEqual(names(management.replace('links.inside(file) ? await readJsonIfFile(file) : null', 'readJsonIfFile(file)')), ['pluginDeclarations']);
  }));

  tally(test('scanner: a second read that rides on another read\'s filter is reported by name', () => {
    const names = (src: string) => [...new Set(linkProblems(src).map(s => s.split(':')[0]))];
    const mcp = 'const json = await links.inside(file)';
    assert.ok(management.includes(mcp), 'the pluginDeclarations fixture still matches');
    assert.deepStrictEqual(names(management.replace(mcp, "const extra = await readJsonIfFile(path.join(installPath, 'x.json'));\n    " + mcp)), ['pluginDeclarations']);
    const hooks = "settingsHooks(dir, 'project', [dir]),";
    assert.ok(management.includes(hooks), 'the readProjectScope fixture still matches');
    assert.deepStrictEqual(names(management.replace(hooks, `${hooks}\n    settingsHooks(projectPath, 'project', [projectPath]),`)), ['readProjectScope']);
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
