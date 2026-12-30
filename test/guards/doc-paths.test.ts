/**
 * Checks the reference docs that code points at: a path of the overview, or of a doc in `docs/subsystems/` or `docs/workflows/`, written out in a comment or a
 * string must be a file, and a section named right after it must be in that doc. Renaming a heading, or deleting a doc, breaks these as surely as a link;
 * `docs-links.test.ts` checks the markdown links, this suite everything that is no link. The files read are those of `SCANNED`,
 * `ROOT_FILE` and `.claude/*.md`.
 *
 * A section is `#anchor`, which must be a heading's anchor, or `§name`, which must be the start of a heading or of a bold lead-in. A name ends at the first
 * `.` `,` `;` `:` `)`, at a blank line or where its comment ends, so end it there: "§Map lists every doc" is read as a section called that.
 *
 * Not checked: a path put together from parts or by a template, a doc named without its folder, a `§name` that does not follow a path directly ("§Map of the
 * overview"), paths into any other folder of `docs/`, and `README.md`, whose links are the other suite's.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { fenceScan } from '../../shared/markdown-fence.js';
import { findRepoRoot, headingAnchors } from './docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** The folders whose text files are read, recursively. */
const SCANNED = ['server', 'client', 'shared', 'scripts', 'plugin', 'test', '.github'];

/** The files read at the repo root. A list of what is read, not of what is skipped, so that `.env`, which holds this machine's secrets, is never opened. */
const ROOT_FILE = /^(?:\.env\.example|\.(?:git|docker)ignore|\.c8rc\.json|Dockerfile|docker-compose(?:\.\w+)?\.yml|\w+\.config\.ts|(?:package|tsconfig)\.json|pnpm-workspace\.yaml)$/;

/** A path in one file that is right although no doc is there, and why. */
interface Exception { file: string; path: string; why: string }

const EXCEPTIONS: Exception[] = [
  { file: 'test/infra/ci-scope.test.ts', path: ['docs', 'subsystems', 'x.md'].join('/'), why: 'a made-up doc in the fixture tree of a suite-selection case' },
];

/** A doc path in a text, on its 1-based line, and the section named after it: `#anchor` with its `#`, a `§` name without its `§`. */
export interface DocRef { line: number; path: string; section: string | null }

const DOC_PATH = /(?<![\w-])docs\/(?:overview|(?:subsystems|workflows)\/\w[\w.-]*?)\.md(?![\w-])/g;
// Digits alone after a `#` are an issue number.
const SECTION = /^[`'"”’)\]]?\s*(?:§([^.,;:)]*)|(#(?!\d+(?![\p{L}\p{M}\p{N}\p{Pc}-]))[\p{L}\p{M}\p{N}\p{Pc}-]+))/u;

/** `text` without quotes and backticks, each run of whitespace one space. */
const plain = (text: string) => text.replace(/[`'"“”‘’]/g, '').replace(/\s+/g, ' ').trim();

/** The text from `at` to the end of its comment or paragraph, each line break with the comment leader after it read as one space. */
function textAfter(content: string, at: number): string {
  const [first, ...rest] = content.slice(at).split('\n');
  // Code follows a `//` or `#` comment without a blank line between, so there a line without the mark ends the text.
  const mark = /(?:^|\s)(\/\/|#(?=\s))/.exec(content.slice(content.lastIndexOf('\n', at) + 1, at))?.[1];
  const read = [first];
  for (const line of rest) {
    const [lead, leader] = /^\s*(\/\/+|[*#](?=\s|$))?\s*/.exec(line)!;
    const body = line.slice(lead.length);
    if (body === '' || (mark && !leader?.startsWith(mark))) break;
    read.push(body);
  }
  return read.join(' ').split(/\*\/|-->/)[0];
}

/** Every doc path in a text, each with the section named right after it. A glob or a template is no path. */
export function docRefs(content: string): DocRef[] {
  return [...content.matchAll(DOC_PATH)].map(m => {
    const section = SECTION.exec(textAfter(content, m.index + m[0].length));
    return {
      line: content.slice(0, m.index).split('\n').length,
      path: m[0],
      section: section && (section[2] ?? plain(section[1])),
    };
  });
}

/** What a `§` name may point at: the text of each heading, and of each bold lead-in at the start of a line or a list item, outside code fences. */
export function sectionNames(markdown: string): string[] {
  const scan = fenceScan();
  const text = markdown.split('\n').map(line => (scan(line) === 'text' ? line : '')).join('\n');
  const headings = text.matchAll(/^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*\r?$/gm);
  const leadIns = text.matchAll(/^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?\*\*(?=\S)((?:(?!\*\*|\n[ \t]*\r?\n)[^])+)\*\*/gm);
  return [...headings, ...leadIns].map(m => plain(m[1].replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')));
}

/** Whether a `§` name is the start of one of `names`, ending where a word ends there; case is ignored. */
export function namesSection(section: string, names: string[]): boolean {
  const start = section.toLowerCase();
  return start !== '' && names.some(name => name.toLowerCase().startsWith(start) && !/^[\p{L}\p{M}\p{N}_]/u.test(name.slice(start.length)));
}

/** The references of `files` that lead nowhere, how many were read, and the exceptions that excused none. `docOf` gives a doc's text, or null for no such file. */
function deadRefs(files: { file: string; content: string }[], docOf: (path: string) => string | null, exceptions: Exception[]) {
  const used = new Set<Exception>();
  const dead: string[] = [];
  let read = 0;
  for (const { file, content } of files) {
    for (const ref of docRefs(content)) {
      read++;
      const markdown = docOf(ref.path);
      if (markdown === null) {
        const exception = exceptions.find(e => e.file === file && e.path === ref.path);
        if (exception) used.add(exception);
        else dead.push(`${file}:${ref.line} ${ref.path}`);
      } else if (ref.section?.startsWith('#')) {
        if (!headingAnchors(markdown).includes(ref.section.slice(1))) dead.push(`${file}:${ref.line} ${ref.path}${ref.section}`);
      } else if (ref.section !== null && !namesSection(ref.section, sectionNames(markdown))) {
        dead.push(`${file}:${ref.line} ${ref.path} §${ref.section}`);
      }
    }
  }
  return { read, dead, unused: exceptions.filter(e => !used.has(e)) };
}

/** A `docOf` over made-up docs. */
const docsOf = (docs: Record<string, string>) => (rel: string) => docs[rel] ?? null;

/** Every text file the suite reads, by its repo-relative path. A file with a NUL byte is no text. */
function scannedFiles(root: string): { file: string; content: string }[] {
  const found: { file: string; content: string }[] = [];
  const add = (rel: string) => {
    const bytes = fs.readFileSync(path.join(root, rel));
    if (!bytes.includes(0)) found.push({ file: rel, content: bytes.toString('utf8') });
  };
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isFile()) add(rel);
      else if (entry.isDirectory() && !entry.name.startsWith('.') && !['node_modules', 'dist'].includes(entry.name)) walk(rel);
    }
  };
  SCANNED.forEach(walk);
  fs.readdirSync(root).filter(name => ROOT_FILE.test(name)).forEach(add);
  for (const name of fs.readdirSync(path.join(root, '.claude'))) if (name.endsWith('.md')) add(`.claude/${name}`);
  return found;
}

export function run(): number {
  console.log('doc paths and section names in code');
  let p = 0, f = 0;
  const r = (ok: boolean) => { if (ok) p++; else f++; };

  // The fixtures' paths are built from parts, because this file is scanned too.
  const doc = (name: string) => ['docs', 'subsystems', `${name}.md`].join('/');
  const A = doc('a'), B = doc('b'), CHAT = doc('chat');
  const sectionsOf = (content: string) => docRefs(content).map(ref => ref.section);

  r(test('a path in a line comment, in a string and in a block comment is read, with its line', () => {
    const workflow = ['docs', 'workflows', 'ci.md'].join('/'), overview = ['docs', 'overview.md'].join('/');
    assert.deepStrictEqual(docRefs(`// see ${A}\nconst doc = '${workflow}';\n/**\n * Why: \`${overview}\`.\n */\n`), [
      { line: 1, path: A, section: null },
      { line: 2, path: workflow, section: null },
      { line: 4, path: overview, section: null },
    ]);
  }));

  r(test('a glob, a template and a bare folder are no paths', () => {
    assert.deepStrictEqual(docRefs([doc('*'), doc('usage-*'), doc('${name}'), doc('<name>'), 'docs/subsystems/', `${A}x`, `my${A}`].join('\n')), []);
  }));

  r(test('a missing doc is reported as file:line path, whatever section it names', () => {
    const { dead } = deadRefs([{ file: 'server/x.ts', content: `\n// ${A} and\n// ${B} §Gone.\n` }], docsOf({ [A]: '' }), []);
    assert.deepStrictEqual(dead, [`server/x.ts:3 ${B}`]);
  }));

  r(test('a § name follows the path and ends at the punctuation after it', () => {
    assert.deepStrictEqual(sectionsOf(` * already follows (#376, \`${CHAT}\` §Four ways out).`), ['Four ways out']);
    for (const end of ['.', ', then', '; x', ': x', ')', '\n\nmore', '\n *\n * more', ' */\nexport']) {
      assert.deepStrictEqual(sectionsOf(` * ${A} §First part${end}`), ['First part'], JSON.stringify(end));
    }
  }));

  r(test('an #anchor must be a heading\'s, never a lead-in\'s', () => {
    const check = (markdown: string) => deadRefs([{ file: 'x.ts', content: `// ${A}#first-part` }], docsOf({ [A]: markdown }), []).dead;
    assert.deepStrictEqual(sectionsOf(`// ${A}#first-part.`), ['#first-part']);
    assert.deepStrictEqual(check('# A\n\n## First part\n'), []);
    assert.deepStrictEqual(check('# A\n\n**First part** is bold.\n'), [`x.ts:1 ${A}#first-part`]);
    assert.deepStrictEqual(check('# A\n'), [`x.ts:1 ${A}#first-part`]);
  }));

  r(test('an issue number after a path is no anchor', () => {
    assert.deepStrictEqual(sectionsOf(`// ${A} #376\n// ${A}#2-steps`), [null, '#2-steps']);
  }));

  r(test('a § name wrapped over a comment line break reads as one name, and so does one that starts on the next line', () => {
    assert.deepStrictEqual(sectionsOf(` * asked in is \`${A}\` §Which account\n * a session belongs to. Accounts`), ['Which account a session belongs to']);
    assert.deepStrictEqual(sectionsOf(`  // ${A}\n  // §Which account\n  // a session, x`), ['Which account a session']);
    assert.deepStrictEqual(sectionsOf(`# ${A}\n# §Which\n# account.`), ['Which account']);
    assert.deepStrictEqual(sectionsOf(`read \`${A}\`\n§Which\naccount.`), ['Which account']);
  }));

  r(test('a line comment\'s name ends with the comment, not in the code below it', () => {
    assert.deepStrictEqual(sectionsOf(`  go(); // ${A} §First part\n  stop();`), ['First part']);
    assert.deepStrictEqual(sectionsOf(`# ${A} §First part\nexit 0`), ['First part']);
  }));

  r(test('quotes and backticks around or in a name are dropped', () => {
    assert.deepStrictEqual(sectionsOf(` * cost (\`${A}\` §"Directory mtime cannot replace \`stat\`").`), ['Directory mtime cannot replace stat']);
  }));

  r(test('section names are the headings and the bold lead-ins outside fences', () => {
    const markdown = ['# The `one` title', 'Text with **bold inside** it.', '**A lead-in.** Text', '- **In a list** x', '  1. **Numbered [link](b.md)** x', '* **Wrapped over',
      '  a line** x', '```', '## Sample', '**Sample too**', '```', '### Last ###'].join('\n');
    assert.deepStrictEqual(sectionNames(markdown).sort(),
      ['The one title', 'A lead-in.', 'In a list', 'Numbered link', 'Wrapped over a line', 'Last'].sort());
  }));

  r(test('a § name is the start of a heading or a lead-in, up to a word\'s end', () => {
    const names = sectionNames('## Plugin trim and why\n\n- **Two writers, one file.** Text\n');
    assert.ok(namesSection('Plugin trim', names));
    assert.ok(namesSection('plugin TRIM and why', names));
    assert.ok(namesSection('Two writers', names));
    assert.ok(!namesSection('Plug', names));
    assert.ok(!namesSection('trim', names));
    assert.ok(!namesSection('Gone', names));
    assert.ok(!namesSection('', names));
    const { dead } = deadRefs([{ file: 'x.ts', content: `// ${A} §Plug.\n// ${A} §Two writers.` }], docsOf({ [A]: '## Plugin trim\n**Two writers**' }), []);
    assert.deepStrictEqual(dead, [`x.ts:1 ${A} §Plug`]);
  }));

  r(test('an exception covers one missing path in one file, and fails once it covers nothing', () => {
    const made = { file: 'test/one.test.ts', path: A, why: 'made up' };
    const files = [{ file: 'test/one.test.ts', content: `'${A}'\n'${B}'` }, { file: 'test/two.test.ts', content: `'${A}'` }];
    assert.deepStrictEqual(deadRefs(files, docsOf({}), [made]), { read: 3, dead: [`test/one.test.ts:2 ${B}`, `test/two.test.ts:1 ${A}`], unused: [] });
    assert.deepStrictEqual(deadRefs(files, docsOf({ [A]: '', [B]: '' }), [made]), { read: 3, dead: [], unused: [made] });
  }));

  r(test('the root\'s config files and .github/ are read, the machine\'s own .env and secrets/ never', () => {
    assert.deepStrictEqual(['.env', '.env.local', '.env.example', '.env.example.bak', '.gitignore', 'Dockerfile', 'README.md', 'docker-compose.yml', 'docker-compose.dev.yml',
      'package.json', 'pnpm-lock.yaml', 'secrets', 'vite.config.ts'].filter(name => ROOT_FILE.test(name)),
    ['.env.example', '.gitignore', 'Dockerfile', 'docker-compose.yml', 'docker-compose.dev.yml', 'package.json', 'vite.config.ts']);
    const naming = scannedFiles(findRepoRoot(path.dirname(fileURLToPath(import.meta.url)))).filter(({ content }) => docRefs(content).length > 0).map(({ file }) => file);
    assert.ok(naming.includes('.env.example'), 'no doc path was read in .env.example');
    assert.ok(naming.some(file => file.startsWith('.github/')), 'no doc path was read under .github/');
  }));

  r(test('every doc path in the code names a doc, and every section after one is in it', () => {
    const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
    const { read, dead, unused } = deadRefs(scannedFiles(root), rel => {
      const file = path.join(root, ...rel.split('/'));
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    }, EXCEPTIONS);
    assert.ok(read > 50, `only ${read} doc paths were read — the scan is broken`);
    assert.deepStrictEqual(dead, [], `${dead.length} dead reference(s) to a doc or a section of one:\n      ${dead.join('\n      ')}`);
    assert.deepStrictEqual(unused, [], 'an exception that covers nothing any more: delete it');
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
