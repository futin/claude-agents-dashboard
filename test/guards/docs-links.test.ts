/**
 * Resolves every relative markdown link under `docs/`, in `README.md` and in `.claude/CLAUDE.md` against the real tree — moving a
 * `docs/subsystems/*.md` file breaks the README's links as surely as any doc's. A link with an `#anchor` into a markdown file, its own file included, must
 * also name a heading there, by GitHub's anchor rule (`headingAnchors`); an anchor into any other file is not checked (#982).
 * An anchored link is read with its paragraph, so its text may wrap over a line break. `extractLinks`, behind the path case, reads one line at a time: a
 * wrapped link without an anchor, or with one into a file that is not markdown, is not seen. Reference links (`[text][ref]`) are not read at all.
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

/** One link in a text: its `[`, its `](`, the index after its `)`, and its raw target. */
interface LinkSpan { start: number; close: number; end: number; raw: string }

/** Every link in a text of one paragraph or less whose code is already blanked. The link's text may run over a line break. */
function linksIn(text: string): LinkSpan[] {
  const re = /\[[^\]]*\]\(\s*/g;
  const found: LinkSpan[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const link = targetAt(text, re.lastIndex);
    re.lastIndex = link ? link.end : m.index + 1;
    if (link) found.push({ start: m.index, close: text.indexOf('](', m.index), end: link.end, raw: link.raw });
  }
  return found;
}

/** A link's `path` as written (`''` for the file it is in) and the `anchor` it names there. */
export interface AnchorLink extends MdLink { path: string; anchor: string }

/**
 * The links that name an anchor, `#anchor`-only ones included; `target` is the whole target as written. URLs and links without an anchor are skipped. Read a
 * paragraph at a time, which a blank line or a fence ends, so a link whose text wraps is found too; `line` is where its `](` stands.
 */
export function extractAnchorLinks(content: string): AnchorLink[] {
  const lines = stripCode(content).split('\n');
  const found: AnchorLink[] = [];
  for (let first = 0, next = 0; first < lines.length; first = next + 1) {
    for (next = first; next < lines.length && lines[next].trim() !== '';) next++;
    const paragraph = lines.slice(first, next).join('\n');
    for (const { close, raw } of linksIn(paragraph)) {
      const hash = raw.indexOf('#');
      if (hash === -1 || hash === raw.length - 1 || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) continue;
      const line = first + paragraph.slice(0, close).split('\n').length;
      found.push({ line, target: raw, path: raw.slice(0, hash), anchor: raw.slice(hash + 1) });
    }
  }
  return found;
}

/** The repo-relative path that `target`, a link's path without its anchor, names from the file `rel`; `''` is `rel` itself. */
export function resolveLink(rel: string, target: string): string {
  return target === '' ? rel : path.posix.normalize(path.posix.join(path.posix.dirname(rel), decodeURIComponent(target)));
}

/** A heading's text as it reads on the page: each link is its text, a code span its content. A link inside a code span is no link, so it stays. */
function headingText(source: string): string {
  let out = '', done = 0;
  for (const { start, close, end } of linksIn(maskCodeSpans(source, ' '))) {
    // The mask keeps the length, so the text is cut from the source, where its code spans are whole.
    out += source.slice(done, start) + source.slice(start + 1, close);
    done = end;
  }
  return (out + source.slice(done)).replace(/`/g, '');
}

/** The anchors GitHub gives the `#` headings of a markdown source, in order. A `#` line inside a fence is a sample and gets none. */
export function headingAnchors(content: string): string[] {
  const scan = fenceScan();
  const taken = new Set<string>();
  for (const line of content.split('\n')) {
    const heading = scan(line) === 'text' ? /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*\r?$/.exec(line) : null;
    if (!heading) continue;
    const base = headingText(heading[1]).trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '').replace(/ /g, '-');
    let anchor = base;
    for (let n = 1; taken.has(anchor); n++) anchor = `${base}-${n}`;
    taken.add(anchor);
  }
  return [...taken];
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
      for (const { line, target } of extractLinks(fs.readFileSync(abs, 'utf8'))) {
        const resolved = resolveLink(rel, target);
        if (!fs.existsSync(path.join(root, ...resolved.split('/')))) {
          dead.push(`${rel}:${line} -> ${target} (resolves to ${resolved})`);
        }
      }
    }
    assert.deepStrictEqual(dead, [], `${dead.length} dead link(s):\n      ${dead.join('\n      ')}`);
  })) p++; else f++;

  if (test('a heading\'s anchor follows GitHub\'s rule: link and code marks dropped, punctuation out, a hyphen per space, a repeat numbered', () => {
    assert.deepStrictEqual(headingAnchors('# A `code` & B'), ['a-code--b']);
    assert.deepStrictEqual(headingAnchors('## Two [x](y.md) links'), ['two-x-links']);
    assert.deepStrictEqual(headingAnchors('## Dup\n\ntext\n\n## Dup'), ['dup', 'dup-1']);
    assert.deepStrictEqual(headingAnchors('## snake_case — dash'), ['snake_case--dash']);
    assert.deepStrictEqual(headingAnchors('## `runRoutine()` (x, y)'), ['runroutine-x-y']);
    assert.deepStrictEqual(headingAnchors('## [`a.ts`](a.ts) and [b](c(1).md) ##'), ['ats-and-b']);
    assert.deepStrictEqual(headingAnchors('## `[x](y)`'), ['xy']);
    assert.deepStrictEqual(headingAnchors('## [`a](b)` c](d.md)'), ['ab-c']);
  })) p++; else f++;

  if (test('a # line inside a fence offers no anchor, and neither does a # without a space', () => {
    assert.deepStrictEqual(headingAnchors('```sh\n# no\n```\n#982 is an issue\n# yes'), ['yes']);
  })) p++; else f++;

  if (test('the anchor lister returns links with an anchor, anchor-only ones included, and neither a plain path nor a URL', () => {
    const src = '[a](#section) [b](../real.md#frag) [c](real.md)\n[d](https://x.dev#y) `[e](#code)` [f](other.md#a-b)';
    assert.deepStrictEqual(extractAnchorLinks(src).map(l => [l.line, l.target]), [[1, '#section'], [1, '../real.md#frag'], [2, 'other.md#a-b']]);
    assert.deepStrictEqual(extractAnchorLinks(src)[1], { line: 1, target: '../real.md#frag', path: '../real.md', anchor: 'frag' });
  })) p++; else f++;

  if (test('a link whose text wraps over a line break is listed at the line of its target; a blank line or a fence in between makes it no link', () => {
    const at = (src: string) => extractAnchorLinks(src).map(l => [l.line, l.target]);
    assert.deepStrictEqual(at('see [accepted\nlimits](#x) for [more](y.md#z)\n\n[last](#w)'), [[2, '#x'], [2, 'y.md#z'], [4, '#w']]);
    assert.deepStrictEqual(at('see [accepted\n\nlimits](#x)'), []);
    assert.deepStrictEqual(at('see [accepted\n```\nsample\n```\nlimits](#x)'), []);
    assert.deepStrictEqual(at('a range [0, n\nand [real](#x)'), [[2, '#x']]);
  })) p++; else f++;

  if (test('a link resolves from its file\'s folder, a leading slash included, and an empty path is the file itself', () => {
    assert.strictEqual(resolveLink('docs/a/b.md', '../c%20d.md'), 'docs/c d.md');
    assert.strictEqual(resolveLink('README.md', '/docs/overview.md'), 'docs/overview.md');
    assert.strictEqual(resolveLink('docs/a.md', ''), 'docs/a.md');
  })) p++; else f++;

  if (test('every link to an anchor of a markdown file, under docs/, in README.md and in .claude/CLAUDE.md, names a heading of that file', () => {
    const anchorsOf = new Map<string, Set<string>>();
    const dead: string[] = [];
    let checked = 0;
    for (const abs of [...markdownFiles(docsDir), ...ROOT_DOCS.map(rel => path.join(root, ...rel.split('/')))]) {
      const rel = path.relative(root, abs).split(path.sep).join('/');
      for (const link of extractAnchorLinks(fs.readFileSync(abs, 'utf8'))) {
        const resolved = resolveLink(rel, link.path);
        if (!/\.mdx?$/i.test(resolved)) continue;
        const file = path.join(root, ...resolved.split('/'));
        // Reported here as well as by the path case, which does not see a wrapped link: a skip would leave that one to nobody.
        if (!fs.existsSync(file)) {
          dead.push(`${rel}:${link.line} -> ${link.target} (no file ${resolved})`);
          continue;
        }
        let anchors = anchorsOf.get(file);
        if (!anchors) anchorsOf.set(file, anchors = new Set(headingAnchors(fs.readFileSync(file, 'utf8'))));
        checked++;
        if (!anchors.has(decodeURIComponent(link.anchor))) dead.push(`${rel}:${link.line} -> ${link.target}`);
      }
    }
    assert.ok(checked > 200, `only ${checked} links to a heading were checked — the scan is broken`);
    assert.deepStrictEqual(dead, [], `${dead.length} link(s) to a heading that is not there:\n      ${dead.join('\n      ')}`);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
