/**
 * Resolves every relative markdown link under `docs/`, in `README.md` and in `.claude/CLAUDE.md` against the real tree — moving a
 * `docs/subsystems/*.md` file breaks the README's links as surely as any doc's.
 *
 * The repo root is found by walking up for `package.json` — never a fixed
 * `../..` hop count from this file, so moving the test cannot silently
 * repoint what it checks (the same rule `docs/guides/*` tooling follows).
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { fenceScan, maskCodeSpans } from '../../shared/markdown-fence.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Nearest ancestor of `from` that holds a `package.json`. */
export function findRepoRoot(from: string): string {
  let dir = from;
  for (;;) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`no package.json above ${from}`);
    dir = parent;
  }
}

/** Markdown files outside `docs/` whose relative links are checked too, repo-relative. */
export const ROOT_DOCS = ['README.md', '.claude/CLAUDE.md'];

/** Markdown files under `dir`, recursively, as absolute paths. */
function markdownFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) markdownFiles(abs, out);
    else if (/\.mdx?$/i.test(entry.name)) out.push(abs);
  }
  return out;
}

/**
 * Blanks out fenced blocks and inline code spans, keeping newlines so line
 * numbers survive. A markdown link *shown as an example* inside backticks is
 * not a link, and a regex in a code fence can look like one.
 */
export function stripCode(content: string): string {
  const scan = fenceScan();
  return content.split('\n')
    .map(line => (scan(line) === 'text' ? maskCodeSpans(line, ' ') : ''))
    .join('\n');
}

export interface MdLink { line: number; target: string }

/** The link target written at `at`, just after `](`, and the index after the link's `)`: `<…>`, or a word with balanced parentheses, then maybe a `"title"`. */
function targetAt(line: string, at: number): { raw: string; end: number } | null {
  let end = at, raw: string;
  const angled = /<([^<>]*)>/y;
  angled.lastIndex = at;
  const m = angled.exec(line);
  if (m) {
    raw = m[1].trim();
    end = angled.lastIndex;
  } else {
    let depth = 0;
    for (; end < line.length && !/\s/.test(line[end]); end++) {
      if (line[end] === '(') depth++;
      else if (line[end] === ')' && depth-- === 0) break;
    }
    raw = line.slice(at, end);
  }
  const close = /(?:\s+"[^"]*")?\s*\)/y;
  close.lastIndex = end;
  return close.test(line) ? { raw, end: close.lastIndex } : null;
}

/** Relative link targets (anchor stripped), skipping URLs and anchor-only links. */
export function extractLinks(content: string): MdLink[] {
  const re = /\[[^\]]*\]\(\s*/g;
  const found: MdLink[] = [];
  stripCode(content).split('\n').forEach((line, i) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const link = targetAt(line, re.lastIndex);
      re.lastIndex = link ? link.end : m.index + 1;
      if (!link) continue;
      const { raw } = link;
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(raw)) continue;
      const target = raw.split('#')[0];
      if (target.length === 0) continue;
      found.push({ line: i + 1, target });
    }
  });
  return found;
}

export function run(): number {
  console.log('\n=== docs links ===\n');
  let p = 0, f = 0;

  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const docsDir = path.join(root, 'docs');

  if (test('repo root is found by walking up for package.json', () => {
    assert.ok(fs.existsSync(path.join(root, 'package.json')));
    assert.ok(fs.existsSync(docsDir), `expected ${docsDir} to exist`);
  })) p++; else f++;

  if (test('code fences and inline code are not scanned for links', () => {
    const src = [
      '```js',
      'const RE = /[a](b)/;',
      '```',
      'prose `[api.ts](server/api.ts)` shown as an example',
      '[real](./real.md)',
    ].join('\n');
    assert.deepStrictEqual(extractLinks(src), [{ line: 5, target: './real.md' }]);
  })) p++; else f++;

  if (test('a line that starts with a code span opens no fence, so the links after it are still checked', () => {
    assert.deepStrictEqual(extractLinks('```--force``` is the flag\n\n[real](real.md)'), [{ line: 3, target: 'real.md' }]);
  })) p++; else f++;

  if (test('URL, mailto and anchor-only links are skipped', () => {
    const src = '[a](https://x.dev) [b](mailto:x@y.z) [c](#section) [d](../real.md#frag)';
    assert.deepStrictEqual(extractLinks(src), [{ line: 1, target: '../real.md' }]);
  })) p++; else f++;

  if (test('a target keeps its balanced parentheses, its <…> and its "title"', () => {
    const target = (src: string) => extractLinks(src).map(l => l.target);
    assert.deepStrictEqual(target('[p](../app/(auth)/page.tsx)'), ['../app/(auth)/page.tsx']);
    assert.deepStrictEqual(target('([p](x.md)) and [q](<y.md>) and [r]( z(1).md "a title" )'), ['x.md', 'y.md', 'z(1).md']);
    assert.deepStrictEqual(target('[p](foo(bar)'), []);
  })) p++; else f++;

  if (test('a link inside a two-backtick span is not checked, and one after a lone run is', () => {
    assert.deepStrictEqual(extractLinks('``[x](gone.md)`` and [real](real.md)'), [{ line: 1, target: 'real.md' }]);
    assert.deepStrictEqual(extractLinks('use ``` or [real](real.md) or `'), [{ line: 1, target: 'real.md' }]);
  })) p++; else f++;

  if (test('README.md and .claude/CLAUDE.md exist and carry relative links to check', () => {
    for (const rel of ROOT_DOCS) {
      const abs = path.join(root, ...rel.split('/'));
      assert.ok(fs.existsSync(abs), rel);
      assert.ok(extractLinks(fs.readFileSync(abs, 'utf8')).length > 0, `${rel} has no relative links — a stale ROOT_DOCS entry checks nothing`);
    }
  })) p++; else f++;

  if (test('every relative link under docs/, in README.md and in .claude/CLAUDE.md resolves to a real path', () => {
    const dead: string[] = [];
    for (const abs of [...markdownFiles(docsDir), ...ROOT_DOCS.map(rel => path.join(root, ...rel.split('/')))]) {
      const rel = path.relative(root, abs).split(path.sep).join('/');
      const dir = path.posix.dirname(rel);
      for (const { line, target } of extractLinks(fs.readFileSync(abs, 'utf8'))) {
        const resolved = path.posix.normalize(path.posix.join(dir, decodeURIComponent(target)));
        if (!fs.existsSync(path.join(root, ...resolved.split('/')))) {
          dead.push(`${rel}:${line} -> ${target} (resolves to ${resolved})`);
        }
      }
    }
    assert.deepStrictEqual(dead, [], `${dead.length} dead link(s):\n      ${dead.join('\n      ')}`);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
