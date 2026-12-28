/**
 * `shared/markdown-fence.ts` — the one rule for a fenced code block and for an inline code span. Every fence row here was read differently by at least one of the hand-written fence patterns
 * the module replaced, which is how a `#` inside a sample became a plan's title and a real `suggest` marker was left in the text (#865); the span
 * rows are #953's.
 */
import assert from 'node:assert';

import { closesFence, codeSpanEnd, fenceScan, maskCodeSpans, openFence, type FenceLine } from '../../shared/markdown-fence.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Each line's kind; `kept` is the line ending a caller left on its lines. */
const kinds = (text: string, kept = ''): FenceLine[] => {
  const scan = fenceScan();
  return text.split('\n').map(line => scan(line + kept));
};

export function run(): number {
  console.log('\n=== shared/markdown-fence.ts ===\n');
  let p = 0, f = 0;
  const t = (name: string, fn: () => void): void => { if (test(name, fn)) p++; else f++; };

  t('openFence: three or more backticks or tildes, at any indent, with the language word', () => {
    assert.deepStrictEqual(openFence('```'), { ch: '`', len: 3, lang: '' });
    assert.deepStrictEqual(openFence('````md'), { ch: '`', len: 4, lang: 'md' });
    assert.deepStrictEqual(openFence('~~~'), { ch: '~', len: 3, lang: '' });
    assert.deepStrictEqual(openFence('~~~~~ sh title="x"'), { ch: '~', len: 5, lang: 'sh' });
    assert.deepStrictEqual(openFence('      ```ts'), { ch: '`', len: 3, lang: 'ts' });
    assert.deepStrictEqual(openFence('\t```\r'), { ch: '`', len: 3, lang: '' });
  });

  t('openFence: two marks, a mixed run and marks after text open nothing', () => {
    for (const line of ['``', '~~', '``~', 'see ```', '- ```', '> ```', '']) assert.strictEqual(openFence(line), null, line);
  });

  t('openFence: a backtick later in a backtick opener makes the line a code span; in a tilde opener it does not', () => {
    assert.strictEqual(openFence('```--force``` is the flag'), null);
    assert.strictEqual(openFence('````x`'), null);
    assert.deepStrictEqual(openFence('~~~ `x`'), { ch: '~', len: 3, lang: '' });
  });

  t('closesFence: the opener\'s mark, at least its length, then only whitespace', () => {
    const four = { ch: '`' as const, len: 4 };
    for (const line of ['````', '`````', '    ````', '````  ', '````\r', '````\n']) assert.strictEqual(closesFence(line, four), true, JSON.stringify(line));
    for (const line of ['```', '~~~~', '````md', '```` x', 'x ````', '````~', '']) assert.strictEqual(closesFence(line, four), false, JSON.stringify(line));
  });

  t('fenceScan: a plain block, and the text around it', () => {
    assert.deepStrictEqual(kinds('a\n```sh\n# x\n\n```\nb'), ['text', 'open', 'body', 'body', 'close', 'text']);
  });

  t('fenceScan: a four-backtick fence holds a three-backtick block', () => {
    assert.deepStrictEqual(kinds('````md\n```sh\n# x\n```\n````\n# t'), ['open', 'body', 'body', 'body', 'close', 'text']);
  });

  t('fenceScan: a tilde fence holds a lone backtick line, and the reverse', () => {
    assert.deepStrictEqual(kinds('~~~\n```\n# x\n~~~\n# t'), ['open', 'body', 'body', 'close', 'text']);
    assert.deepStrictEqual(kinds('```\n~~~\n# x\n```\n# t'), ['open', 'body', 'body', 'close', 'text']);
  });

  t('fenceScan: a line that starts with a code span is text, and so is the one after it', () => {
    assert.deepStrictEqual(kinds('```--force``` is the flag\n# t'), ['text', 'text']);
  });

  t('fenceScan: a closer with a language word does not close', () => {
    assert.deepStrictEqual(kinds('```\n```js\n```\n# t'), ['open', 'body', 'close', 'text']);
  });

  t('fenceScan: an unclosed fence runs to the end of the text', () => {
    assert.deepStrictEqual(kinds('```\n# x\n# y'), ['open', 'body', 'body']);
  });

  t('fenceScan: lines that keep their \\r or \\n read the same', () => {
    const text = 'a\n~~~\n# x\n~~~\nb';
    for (const kept of ['\r', '\n', '\r\n']) assert.deepStrictEqual(kinds(text, kept), kinds(text), JSON.stringify(kept));
  });

  t('fenceScan: one scanner per text — a new one starts outside any fence', () => {
    const first = fenceScan();
    first('```');
    assert.strictEqual(first('# x'), 'body');
    assert.strictEqual(fenceScan()('# x'), 'text');
  });

  t('codeSpanEnd: the index after the next run of exactly the opener\'s length, or -1', () => {
    assert.strictEqual(codeSpanEnd('`a` b', 0), 3);
    assert.strictEqual(codeSpanEnd('x ``a`` b', 2), 7);
    assert.strictEqual(codeSpanEnd('`a``b`', 0), 6, 'a longer run is content');
    assert.strictEqual(codeSpanEnd('``a`b``', 0), 7, 'a shorter run is content');
    assert.strictEqual(codeSpanEnd('``a` b', 0), -1);
    assert.strictEqual(codeSpanEnd('`a`` b', 0), -1);
    assert.strictEqual(codeSpanEnd('``', 0), -1);
    assert.strictEqual(codeSpanEnd('`a\nb` c', 0), 5, 'a closer on the next line');
  });

  t('maskCodeSpans: every span filled, the rest and the length kept', () => {
    for (const [src, want] of [
      ['a `b` c', 'a ___ c'],
      ['``a`b`` `c`', '_______ ___'],
      ['use `` for `x`', 'use `` for ___'],
      ['``x` y', '``x` y'],
      ['`a\nb` c', '_____ c'],
      ['', '']
    ]) {
      assert.strictEqual(maskCodeSpans(src, '_'), want, src);
      assert.strictEqual(maskCodeSpans(src, '_').length, src.length, src);
    }
  });

  console.log(`\nmarkdown-fence: ${p} passed, ${f} failed`);
  return f;
}
