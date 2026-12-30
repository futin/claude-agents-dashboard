import assert from 'node:assert';

import { frontmatterFence, frontmatterKeyIndex, parseFrontmatter, unquote, writeFrontmatterLine } from '../../shared/frontmatter.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Reads `description: <value>` with a key after it, and proves that the key was still read: a value must end where the next key starts. */
function description(value: string, nl = '\n'): string | undefined {
  const { data, body } = parseFrontmatter(['---', `description:${value && value[0] !== '\n' ? ' ' : ''}${value}`, 'model: opus', '---', 'body'].join('\n').replace(/\n/g, nl));
  assert.strictEqual(data.model, 'opus');
  assert.strictEqual(body, 'body');
  return data.description;
}

export function run(): number {
  console.log('\n=== frontmatter.ts ===\n');
  let p = 0, f = 0;

  if (test('plain key: value pairs parsed, body separated', () => {
    const r = parseFrontmatter('---\nname: study\nmodel: haiku\n---\n# Body\ntext');
    assert.strictEqual(r.data.name, 'study');
    assert.strictEqual(r.data.model, 'haiku');
    assert.strictEqual(r.body, '# Body\ntext');
  })) p++; else f++;

  if (test('quoted values are unquoted', () => {
    const r = parseFrontmatter('---\nname: "my skill"\ndesc: \'single\'\n---\nbody');
    assert.strictEqual(r.data.name, 'my skill');
    assert.strictEqual(r.data.desc, 'single');
  })) p++; else f++;

  if (test('folded > scalar joins indented lines with spaces', () => {
    const r = parseFrontmatter(
      '---\nname: caveman\ndescription: >\n  Ultra-compressed communication mode.\n  Cuts token usage ~75%.\ntrigger: /caveman\n---\nbody'
    );
    assert.strictEqual(r.data.description, 'Ultra-compressed communication mode. Cuts token usage ~75%.');
    assert.strictEqual(r.data.trigger, '/caveman');
  })) p++; else f++;

  if (test('folded >- behaves like >', () => {
    const r = parseFrontmatter('---\ndescription: >-\n  one\n  two\n---\n');
    assert.strictEqual(r.data.description, 'one two');
  })) p++; else f++;

  if (test('literal | scalar joins indented lines with newlines', () => {
    const r = parseFrontmatter('---\nscript: |\n  line1\n  line2\n---\n');
    assert.strictEqual(r.data.script, 'line1\nline2');
  })) p++; else f++;

  if (test('no frontmatter → empty data, whole text as body', () => {
    const r = parseFrontmatter('# Just markdown\ncontent');
    assert.deepStrictEqual(r.data, {});
    assert.strictEqual(r.body, '# Just markdown\ncontent');
  })) p++; else f++;

  if (test('unclosed fence → fail-open, whole text as body', () => {
    const text = '---\nname: broken\nno closing fence';
    const r = parseFrontmatter(text);
    assert.deepStrictEqual(r.data, {});
    assert.strictEqual(r.body, text);
  })) p++; else f++;

  if (test('CRLF line endings handled', () => {
    const r = parseFrontmatter('---\r\nname: win\r\n---\r\nbody');
    assert.strictEqual(r.data.name, 'win');
  })) p++; else f++;

  if (test('nested keys (indented, non-scalar) are skipped silently', () => {
    const r = parseFrontmatter('---\nname: x\nmetadata:\n  type: user\n  extra: y\nafter: z\n---\n');
    assert.strictEqual(r.data.name, 'x');
    assert.strictEqual(r.data.after, 'z');
    assert.strictEqual(r.data.type, undefined);
  })) p++; else f++;

  if (test('empty file → empty data + empty body', () => {
    const r = parseFrontmatter('');
    assert.deepStrictEqual(r.data, {});
    assert.strictEqual(r.body, '');
  })) p++; else f++;

  if (test('BOM before fence tolerated', () => {
    const r = parseFrontmatter('﻿---\nname: bom\n---\nbody');
    assert.strictEqual(r.data.name, 'bom');
  })) p++; else f++;

  if (test('continued plain value: indented lines are joined by one space, blank ones dropped', () => {
    assert.strictEqual(description('Use when the user\n  asks for X'), 'Use when the user asks for X');
    assert.strictEqual(description('one\n\n    two  \n\tthree'), 'one two three');
    assert.strictEqual(description('fix #12\n  and #13 # not a comment'), 'fix #12 and #13 # not a comment');
    assert.strictEqual(description('[Read,\n  Bash]'), '[Read, Bash]');
  })) p++; else f++;

  if (test('continued value: one that starts on the line after its key is read like one beside it', () => {
    assert.strictEqual(description('\n  Long text on\n  the next line'), 'Long text on the next line');
    assert.strictEqual(description('\n\n  "say \\"hi\\"\n  twice"'), 'say "hi" twice');
    assert.strictEqual(description('\n  >-\n  a\n  b'), 'a b');
    assert.strictEqual(description('\n  # a note\n  Long text'), 'Long text');
  })) p++; else f++;

  if (test('an empty value over a nested map, a list or nothing leaves the key absent', () => {
    for (const below of ['\n  PreToolUse:', '\n  type: user', '\n  - Read', '\n  -\n    a: b', '\n  # a note\n  type: user', '\n  # only a note', '\n', '']) {
      assert.strictEqual(description(below), undefined, JSON.stringify(below));
    }
  })) p++; else f++;

  if (test('continued quoted value: read up to its closing quote on a later line', () => {
    assert.strictEqual(description('"first\n  second"'), 'first second');
    assert.strictEqual(description("'first\n\n  it''s second'"), "first it's second");
    assert.strictEqual(description('"a \\" b\n  c"'), 'a " b c');
    assert.strictEqual(description('"first\n  second"', '\r\n'), 'first second');
  })) p++; else f++;

  if (test('continued value: the last thing before the closing fence', () => {
    assert.strictEqual(parseFrontmatter('---\ndescription: one\n  two\n---\nbody').data.description, 'one two');
    assert.strictEqual(parseFrontmatter('---\ndescription: "one\n  two"\n---\nbody').data.description, 'one two');
    assert.strictEqual(parseFrontmatter('---\ndescription: one\n  two\n---\nbody').body, 'body');
  })) p++; else f++;

  if (test('quoted escapes: double quotes decode the known pairs and keep any other as written', () => {
    assert.strictEqual(description('"say \\"hi\\""'), 'say "hi"');
    assert.strictEqual(description('"a \\" b"'), 'a " b');
    assert.strictEqual(description('"a\\\\b"'), 'a\\b');
    assert.strictEqual(description('"ends in \\\\"'), 'ends in \\');
    assert.strictEqual(description('"a\\nb"'), 'a\nb');
    assert.strictEqual(description('"a\\tb\\rc\\/d"'), 'a\tb\rc/d');
    assert.strictEqual(description('"\\u00e9 \\xe9"'), 'é é');
    assert.strictEqual(description('"\\\\u00e9"'), '\\u00e9');
    assert.strictEqual(description('"C:\\dir \\xZZ \\u12"'), 'C:\\dir \\xZZ \\u12');
  })) p++; else f++;

  if (test("quoted escapes: single quotes decode only ''", () => {
    assert.strictEqual(description("'it''s'"), "it's");
    assert.strictEqual(description("'a\\nb \\\\'"), 'a\\nb \\\\');
  })) p++; else f++;

  if (test('quoted value: a comment after the closing quote is dropped', () => {
    assert.strictEqual(description('"a # b" # c'), 'a # b');
    assert.strictEqual(description("'a'  # it's \"c\""), 'a');
  })) p++; else f++;

  if (test('quoted value that is not valid: no closing quote, or text after it, reads as a plain one', () => {
    assert.strictEqual(description('"x" and "y"'), 'x" and "y');
    assert.strictEqual(description('"x" and "y"\n  and z'), 'x" and "y and z');
    assert.strictEqual(description('"x"#y'), '"x"#y');
    assert.strictEqual(description('"never closed'), '"never closed');
    assert.strictEqual(description('"never closed\n  either'), '"never closed either');
    assert.strictEqual(description('"'), '"');
  })) p++; else f++;

  if (test('block headers: an indent digit, a chomping sign and a comment, in either order', () => {
    for (const header of ['>', '>+', '>-', '>2', '>2-', '>-2', '> # note', '>+  # note']) assert.strictEqual(description(`${header}\n  a\n  b`), 'a b', header);
    for (const header of ['|', '|+', '|-', '|2', '|2+', '|+2', '| # note']) assert.strictEqual(description(`${header}\n  a\n  b`), 'a\nb', header);
  })) p++; else f++;

  if (test('block headers: a value that only starts like one is a plain value', () => {
    for (const value of ['>0', '>22', '>+-', '> 5 items', '>#x', '||']) assert.strictEqual(description(value), value);
  })) p++; else f++;

  if (test('unquote: strips the outer quotes and decodes nothing, as the routine files need', () => {
    assert.strictEqual(unquote('"a\\"b"'), 'a\\"b');
    assert.strictEqual(unquote("'it''s'"), "it''s");
  })) p++; else f++;

  if (test('writeFrontmatterLine: replaces the value, keeping spacing and the trailing comment', () => {
    const text = '---\nrun: claude\nenabled: true                 # absent = true\nmodel: opus\n---\nbody\n';
    assert.strictEqual(
      writeFrontmatterLine(text, 'enabled', 'false'),
      '---\nrun: claude\nenabled: false                 # absent = true\nmodel: opus\n---\nbody\n',
    );
  })) p++; else f++;

  if (test('writeFrontmatterLine: a quoted value containing " #" is the whole value, the comment after it survives', () => {
    const text = '---\ncron: "0 22 * * *"  # nightly\nrun: shell\n---\n';
    assert.strictEqual(writeFrontmatterLine(text, 'cron', '"5 4 * * *"'), '---\ncron: "5 4 * * *"  # nightly\nrun: shell\n---\n');
    const hashed = '---\nnote: "a #b"  # c\n---\n';
    assert.strictEqual(writeFrontmatterLine(hashed, 'note', 'x'), '---\nnote: x  # c\n---\n');
  })) p++; else f++;

  if (test('writeFrontmatterLine: absent key is inserted after afterKey, else before the closing fence', () => {
    const text = '---\ncron: "0 1 * * *"\nrun: claude\nmodel: opus\n---\nbody';
    assert.strictEqual(writeFrontmatterLine(text, 'enabled', 'false', 'run'), '---\ncron: "0 1 * * *"\nrun: claude\nenabled: false\nmodel: opus\n---\nbody');
    assert.strictEqual(writeFrontmatterLine(text, 'enabled', 'false'), '---\ncron: "0 1 * * *"\nrun: claude\nmodel: opus\nenabled: false\n---\nbody');
    assert.strictEqual(writeFrontmatterLine(text, 'enabled', 'false', 'nope'), '---\ncron: "0 1 * * *"\nrun: claude\nmodel: opus\nenabled: false\n---\nbody');
  })) p++; else f++;

  if (test('writeFrontmatterLine: an empty value (alone, with a comment, CRLF) gets the value without gluing to the comment', () => {
    assert.strictEqual(writeFrontmatterLine('---\nenabled:\n---\n', 'enabled', 'false'), '---\nenabled: false\n---\n');
    assert.strictEqual(writeFrontmatterLine('---\nenabled:   # x\n---\n', 'enabled', 'false'), '---\nenabled:   false # x\n---\n');
    assert.strictEqual(writeFrontmatterLine('---\r\nenabled:\r\n---\r\n', 'enabled', 'false'), '---\r\nenabled: false\r\n---\r\n');
  })) p++; else f++;

  if (test('writeFrontmatterLine: only top-level keys match; a body line or indented line of the same name is left alone', () => {
    const text = '---\nrun: claude\n  enabled: true\n---\nenabled: true\n';
    assert.strictEqual(writeFrontmatterLine(text, 'enabled', 'false'), '---\nrun: claude\n  enabled: true\nenabled: false\n---\nenabled: true\n');
  })) p++; else f++;

  if (test('writeFrontmatterLine: CRLF files keep CRLF on the edited and inserted lines', () => {
    const text = '---\r\nrun: claude\r\nenabled: true\r\n---\r\nbody';
    assert.strictEqual(writeFrontmatterLine(text, 'enabled', 'false'), '---\r\nrun: claude\r\nenabled: false\r\n---\r\nbody');
    const bare = '---\r\nrun: claude\r\n---\r\nbody';
    assert.strictEqual(writeFrontmatterLine(bare, 'enabled', 'false', 'run'), '---\r\nrun: claude\r\nenabled: false\r\n---\r\nbody');
  })) p++; else f++;

  if (test('writeFrontmatterLine: no frontmatter, or an unclosed one, is returned unchanged', () => {
    assert.strictEqual(writeFrontmatterLine('# md\nenabled: true\n', 'enabled', 'false'), '# md\nenabled: true\n');
    assert.strictEqual(writeFrontmatterLine('---\nenabled: true\n', 'enabled', 'false'), '---\nenabled: true\n');
    assert.strictEqual(writeFrontmatterLine('', 'enabled', 'false'), '');
  })) p++; else f++;

  if (test('frontmatterFence: LF block → closing index, LF, lines as split', () => {
    const f = frontmatterFence('---\nrun: shell\n---\nbody');
    assert.ok(f);
    assert.strictEqual(f.close, 2);
    assert.strictEqual(f.nl, '\n');
    assert.strictEqual(f.lines[1], 'run: shell');
  })) p++; else f++;

  if (test('frontmatterFence: BOM + CRLF → CRLF, each line keeps its \\r', () => {
    const f = frontmatterFence('﻿---\r\nrun: shell\r\n---\r\n');
    assert.ok(f);
    assert.strictEqual(f.close, 2);
    assert.strictEqual(f.nl, '\r\n');
    assert.strictEqual(f.lines[1], 'run: shell\r');
  })) p++; else f++;

  if (test('frontmatterFence: no opening fence → null', () => {
    assert.strictEqual(frontmatterFence('run: shell\n'), null);
    assert.strictEqual(frontmatterFence(''), null);
    assert.strictEqual(frontmatterFence(' ---\n---\n'), null);
  })) p++; else f++;

  if (test('frontmatterFence: an unclosed block is close -1; an empty one closes at 1', () => {
    assert.strictEqual(frontmatterFence('---\nrun: shell\n')?.close, -1);
    assert.strictEqual(frontmatterFence('---\n---\n')?.close, 1);
  })) p++; else f++;

  if (test('frontmatterKeyIndex: only a top-level `key:` line inside the fence matches, the first of two', () => {
    const at = (text: string, key = 'foreach'): number => {
      const fence = frontmatterFence(text);
      assert.ok(fence);
      return frontmatterKeyIndex(fence, key);
    };
    assert.strictEqual(at('---\nrun: claude\nforeach: pinned\n---\n'), 2);
    assert.strictEqual(at('---\nrun: claude\n  foreach: pinned\n---\n'), -1);
    assert.strictEqual(at('---\nrun: claude\nforeach : pinned\n---\n'), -1);
    assert.strictEqual(at('---\nrun: claude\nforeachx: 1\n---\n'), -1);
    assert.strictEqual(at('---\nrun: claude\n---\nforeach: pinned\n'), -1);
    assert.strictEqual(at('---\nforeach: pinned\n'), -1);
    assert.strictEqual(at('---\nrun: claude\n', 'run'), -1);
    assert.strictEqual(at('---\nforeach: [a]\nrun: claude\nforeach: pinned\n---\n'), 1);
  })) p++; else f++;

  console.log(`\nfrontmatter: ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
