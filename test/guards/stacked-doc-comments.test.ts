/**
 * No doc comment stands directly on another one (#984). Tools attach only the nearest block to a declaration, so two in a row mean that somebody inserted a
 * declaration between a comment and its owner, and the first comment now describes the wrong thing. Seven had piled up by 2026-12-27.
 *
 * A blank line between two blocks is legal: that is how a file header or a section note is written. A plain `/* … *\/` note above a doc comment is legal too.
 * Only a block that starts its line counts, because one after code on the same line belongs to that code. `plugin/lib/` is not read: its copies are generated,
 * with a banner set on top of the source's header.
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

const DIRS = ['client/src', 'server', 'shared', 'scripts', 'test'];

/** The 1-based line on which each doc block starts that is followed, one line break later, by another doc block. */
export function stackedDocComments(src: string): number[] {
  // The body stops at the first `*/`, or one match could run over the code between two blocks. The second block is only looked at, so a third is found too.
  const stacked = /^[ \t]*\/\*\*(?!\/)(?:(?!\*\/)[\s\S])*\*\/(?=[ \t]*\r?\n[ \t]*\/\*\*(?!\/))/gm;
  return [...src.matchAll(stacked)].map(m => src.slice(0, m.index).split('\n').length);
}

export function run(): number {
  console.log('\n=== stacked doc comments ===\n');
  let p = 0, f = 0;
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

  const cases: [string, string, number[]][] = [
    ['two blocks with one line break between are found', 'const a = 1;\n/** One. */\n/** Two. */\nfunction f() {}', [2]],
    ['indented blocks are found', 'class A {\n  /**\n   * One.\n   */\n  /**\n   * Two.\n   */\n  b = 1;\n}', [2]],
    ['CRLF line ends are found', '/** One. */\r\n/** Two. */\r\nlet a;', [1]],
    ['three in a row are two findings', '/** One. */\n/** Two. */\n/** Three. */\nlet a;', [1, 2]],
    ['a blank line between is legal', '/** File header. */\n\n/** Two. */\nlet a;', []],
    ['a plain comment before a doc block is legal', '/* Section. */\n/** Two. */\nlet a;', []],
    ['a doc block followed by code is legal', '/** One. */\nlet a;\n/** Two. */\nlet b;', []],
    ['a doc block, code, then a plain comment before a doc block is legal', '/** One. */\nlet a;\n/* Section. */\n/** Two. */\nlet b;', []],
  ];
  for (const [name, src, want] of cases) {
    if (test(`scanner: ${name}`, () => { assert.deepStrictEqual(stackedDocComments(src), want); })) p++; else f++;
  }

  if (test('no doc comment in the repository stands on another one', () => {
    const found: string[] = [];
    for (const dir of DIRS) {
      const files = (fs.readdirSync(path.join(root, dir), { recursive: true }) as string[]).filter(n => /\.tsx?$/.test(n));
      assert.ok(files.length > 0, `no sources under ${dir}`);
      for (const name of files) {
        const rel = path.join(dir, name).split(path.sep).join('/');
        for (const line of stackedDocComments(fs.readFileSync(path.join(root, rel), 'utf8'))) found.push(`${rel}:${line}`);
      }
    }
    assert.deepStrictEqual(found, [], `move the first comment to the declaration it describes: ${found.join(', ')}`);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
