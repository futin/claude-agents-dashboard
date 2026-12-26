import assert from 'node:assert';

import { listTree, parseInline, parseMarkdown, type Block, type Inline, type ListNode } from '../../client/src/lib/markdown.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Flatten inline spans back to plain text — handy for asserting structure only. */
function flat(spans: Inline[]): string {
  return spans.map(s => (s.t === 'text' || s.t === 'code' ? s.v : flat(s.kids))).join('');
}

/** Emphasis runs that must stay literal (whitespace-flanked, or lone markers). */
const LITERAL = ['2 * 3 * 4', 'a ` b', 'a * b', '** not bold **'];

export function run(): number {
  console.log('\n=== markdown.ts ===\n');
  let p = 0, f = 0;

  /* ------------------------------------------------------------ inline */

  if (test('bold, italic, inline code', () => {
    assert.deepStrictEqual(parseInline('a **b** c'), [
      { t: 'text', v: 'a ' },
      { t: 'strong', kids: [{ t: 'text', v: 'b' }] },
      { t: 'text', v: ' c' }
    ]);
    assert.deepStrictEqual(parseInline('*it*'), [{ t: 'em', kids: [{ t: 'text', v: 'it' }] }]);
    assert.deepStrictEqual(parseInline('use `npm i`'), [
      { t: 'text', v: 'use ' },
      { t: 'code', v: 'npm i' }
    ]);
  })) p++; else f++;

  if (test('bold wins over italic; code wins over both', () => {
    assert.deepStrictEqual(parseInline('**yes, easy**'), [{ t: 'strong', kids: [{ t: 'text', v: 'yes, easy' }] }]);
    const spans = parseInline('`**not bold**`');
    assert.deepStrictEqual(spans, [{ t: 'code', v: '**not bold**' }]);
  })) p++; else f++;

  if (test('underscores left alone (snake_case, __init__)', () => {
    for (const src of ['snake_case_name', '__init__', 'a _b_ c']) {
      assert.deepStrictEqual(parseInline(src), [{ t: 'text', v: src }]);
    }
  })) p++; else f++;

  if (test('http/mailto/# become links; everything else is a hoverable path', () => {
    assert.deepStrictEqual(parseInline('[x](https://a.dev/b)')[0], {
      t: 'link', kids: [{ t: 'text', v: 'x' }], href: 'https://a.dev/b'
    });
    // repo-relative: nothing to navigate to, so label + target-on-hover
    assert.deepStrictEqual(parseInline('[api.ts](server/api.ts)'), [
      { t: 'path', kids: [{ t: 'text', v: 'api.ts' }], target: 'server/api.ts' }
    ]);
    // an unsafe scheme must never reach an href
    assert.deepStrictEqual(parseInline('[bad](javascript:evil)'), [
      { t: 'path', kids: [{ t: 'text', v: 'bad' }], target: 'javascript:evil' }
    ]);
    assert.ok(!parseInline('[bad](javascript:alert(1))').some(s => s.t === 'link'));
    assert.deepStrictEqual(parseInline('[](x)'), [{ t: 'text', v: '[](x)' }]);
  })) p++; else f++;

  if (test('whitespace-flanked markers stay literal', () => {
    for (const src of LITERAL) {
      assert.deepStrictEqual(parseInline(src), [{ t: 'text', v: src }], src);
    }
  })) p++; else f++;

  /* ------------------------------------------------------------ blocks */

  if (test('headings by level', () => {
    const bs = parseMarkdown('## Verification\n### Deep');
    assert.deepStrictEqual(bs.map(b => b.t), ['h', 'h']);
    assert.strictEqual((bs[0] as Extract<Block, { t: 'h' }>).level, 2);
    assert.strictEqual(flat((bs[0] as Extract<Block, { t: 'h' }>).spans), 'Verification');
    assert.strictEqual((bs[1] as Extract<Block, { t: 'h' }>).level, 3);
  })) p++; else f++;

  if (test('paragraphs split on blank lines, hard breaks kept', () => {
    const bs = parseMarkdown('one\ntwo\n\nthree');
    assert.deepStrictEqual(bs.map(b => b.t), ['p', 'p']);
    assert.strictEqual(flat((bs[0] as Extract<Block, { t: 'p' }>).spans), 'one\ntwo');
    assert.strictEqual(flat((bs[1] as Extract<Block, { t: 'p' }>).spans), 'three');
  })) p++; else f++;

  if (test('fenced code keeps content verbatim, incl. blank lines and markdown', () => {
    const bs = parseMarkdown('```bash\npnpm test\n\n# **not** a heading\n```\nafter');
    assert.deepStrictEqual(bs[0], { t: 'code', lang: 'bash', text: 'pnpm test\n\n# **not** a heading' });
    assert.strictEqual(bs[1].t, 'p');
  })) p++; else f++;

  if (test('unterminated fence swallows the rest', () => {
    const bs = parseMarkdown('```\nstill going');
    assert.deepStrictEqual(bs, [{ t: 'code', lang: '', text: 'still going' }]);
  })) p++; else f++;

  if (test('a four-backtick fence keeps an inner ``` pair as its own text', () => {
    const bs = parseMarkdown('````md\nouter\n```ts\nconst a = 1;\n```\nstill outer\n````\nafter');
    assert.deepStrictEqual(bs[0], { t: 'code', lang: 'md', text: 'outer\n```ts\nconst a = 1;\n```\nstill outer' });
    assert.deepStrictEqual(bs.map(b => b.t), ['code', 'p']);
  })) p++; else f++;

  if (test('```ts does not close a ``` fence — a closer carries nothing but whitespace', () => {
    const bs = parseMarkdown('```\na\n```ts\nb\n```  \nafter');
    assert.deepStrictEqual(bs[0], { t: 'code', lang: '', text: 'a\n```ts\nb' });
    assert.deepStrictEqual(bs.map(b => b.t), ['code', 'p']);
  })) p++; else f++;

  if (test('a line opening with a ```code``` span is a paragraph, not a fence opener', () => {
    const bs = parseMarkdown('```--force``` is the flag\nnext line');
    assert.deepStrictEqual(bs.map(b => b.t), ['p']);
    const spans = (bs[0] as Extract<Block, { t: 'p' }>).spans;
    assert.deepStrictEqual(spans[0], { t: 'code', v: '--force' });
    assert.deepStrictEqual(spans[1], { t: 'text', v: ' is the flag\nnext line' });
  })) p++; else f++;

  if (test('a ```ts fence still opens with its language', () => {
    assert.deepStrictEqual(parseMarkdown('```ts\nconst a = 1;\n```'), [{ t: 'code', lang: 'ts', text: 'const a = 1;' }]);
  })) p++; else f++;

  if (test('a ~~~ fence may carry a backtick in its info string', () => {
    const bs = parseMarkdown('~~~ a`b\nx\n~~~');
    assert.strictEqual(bs[0].t, 'code');
    assert.strictEqual((bs[0] as Extract<Block, { t: 'code' }>).text, 'x');
  })) p++; else f++;

  if (test('a ~~~ fence is not closed by ```', () => {
    const bs = parseMarkdown('~~~\na\n```\nb\n~~~\nafter');
    assert.deepStrictEqual(bs[0], { t: 'code', lang: '', text: 'a\n```\nb' });
  })) p++; else f++;

  if (test('a closer longer than the opener closes it; a shorter one does not', () => {
    const bs = parseMarkdown('````\na\n```\nb\n`````\nafter');
    assert.deepStrictEqual(bs[0], { t: 'code', lang: '', text: 'a\n```\nb' });
    assert.deepStrictEqual(bs.map(b => b.t), ['code', 'p']);
  })) p++; else f++;

  if (test('a fence indented under a nested list closes at its indented closer', () => {
    const bs = parseMarkdown('1. run it\n\n    ```bash\n    ls\n    ```\n\nafter text');
    assert.deepStrictEqual(bs.map(b => b.t), ['list', 'code', 'p']);
    assert.strictEqual(flat((bs[2] as Extract<Block, { t: 'p' }>).spans), 'after text');
  })) p++; else f++;

  if (test('table cells: an escaped \\| is a literal pipe, not a split', () => {
    const bs = parseMarkdown('| h1 | h2 |\n|---|---|\n| a \\| b | c |');
    const t = bs[0] as Extract<Block, { t: 'table' }>;
    assert.deepStrictEqual(t.rows[0].map(flat), ['a | b', 'c']);
  })) p++; else f++;

  if (test('table cells: a | inside a code span does not split', () => {
    const bs = parseMarkdown('| h1 | h2 |\n|---|---|\n| `x|y` | z |');
    const t = bs[0] as Extract<Block, { t: 'table' }>;
    assert.deepStrictEqual(t.rows[0].map(flat), ['x|y', 'z']);
    assert.deepStrictEqual(t.rows[0][0], [{ t: 'code', v: 'x|y' }]);
  })) p++; else f++;

  if (test('table cells: an unclosed backtick does not swallow the later splits', () => {
    const bs = parseMarkdown('| h1 | h2 | h3 |\n|---|---|---|\n| a ` b | c | d |');
    const t = bs[0] as Extract<Block, { t: 'table' }>;
    assert.deepStrictEqual(t.rows[0].map(flat), ['a ` b', 'c', 'd']);
  })) p++; else f++;

  if (test('GFM table with alignment', () => {
    const bs = parseMarkdown('| Check | Result |\n|---|---:|\n| `pnpm test` | ALL PASS |\n| build | ok |\n\nafter');
    const t = bs[0] as Extract<Block, { t: 'table' }>;
    assert.strictEqual(t.t, 'table');
    assert.deepStrictEqual(t.head.map(flat), ['Check', 'Result']);
    assert.deepStrictEqual(t.align, [null, 'r']);
    assert.strictEqual(t.rows.length, 2);
    assert.deepStrictEqual(t.rows[0].map(flat), ['pnpm test', 'ALL PASS']);
    assert.deepStrictEqual(t.rows[0][0][0], { t: 'code', v: 'pnpm test' });
    assert.strictEqual(bs[1].t, 'p'); // the table ended cleanly
  })) p++; else f++;

  // Taken for a row, the opener would leave this parser and every `fenceScan` reader disagreeing on which later lines are code (#865).
  if (test('a table ends at a fence opener, even one whose info string holds a pipe', () => {
    const bs = parseMarkdown('| a | b |\n|---|---|\n| 1 | 2 |\n~~~ | x\n# sample\n~~~\n## Real');
    assert.deepStrictEqual(bs.map(b => b.t), ['table', 'code', 'h']);
    assert.strictEqual((bs[0] as Extract<Block, { t: 'table' }>).rows.length, 1);
    assert.strictEqual((bs[1] as Extract<Block, { t: 'code' }>).text, '# sample');
  })) p++; else f++;

  if (test('a table row that starts with a code span is still a row', () => {
    const bs = parseMarkdown('a | b\n---|---\n```x``` | 2');
    assert.deepStrictEqual(bs.map(b => b.t), ['table']);
    assert.strictEqual((bs[0] as Extract<Block, { t: 'table' }>).rows.length, 1);
  })) p++; else f++;

  if (test('pipe line without a delimiter row stays a paragraph', () => {
    const bs = parseMarkdown('a | b | c');
    assert.deepStrictEqual(bs.map(b => b.t), ['p']);
  })) p++; else f++;

  if (test('bullet and numbered lists, with nesting depth', () => {
    const ul = parseMarkdown('- one\n- two\n  - nested')[0] as Extract<Block, { t: 'list' }>;
    assert.strictEqual(ul.ordered, false);
    assert.deepStrictEqual(ul.items.map(i => [i.depth, flat(i.spans), i.ordered, i.n]), [[0, 'one', false, null], [0, 'two', false, null], [1, 'nested', false, null]]);
    const ol = parseMarkdown('1. first\n2. second')[0] as Extract<Block, { t: 'list' }>;
    assert.strictEqual(ol.ordered, true);
    assert.deepStrictEqual(ol.items.map(i => [i.ordered, i.n]), [[true, 1], [true, 2]]);
  })) p++; else f++;

  // #519: numbered lists keep their numbers across blank lines and nest instead of renumbering.
  const listOf = (src: string, at = 0) => parseMarkdown(src)[at] as Extract<Block, { t: 'list' }>;
  const texts = (n: ListNode) => n.items.map(i => flat(i.spans));

  if (test('a blank line between numbered items keeps one list', () => {
    const bs = parseMarkdown('1. a\n\n2. b');
    assert.deepStrictEqual(bs.map(b => b.t), ['list']);
    assert.deepStrictEqual((bs[0] as Extract<Block, { t: 'list' }>).items.map(i => [i.ordered, i.n]), [[true, 1], [true, 2]]);
  })) p++; else f++;

  if (test('a numbered list broken by a paragraph resumes at its written number', () => {
    const bs = parseMarkdown('1. a\n\npara\n\n2. b');
    assert.deepStrictEqual(bs.map(b => b.t), ['list', 'p', 'list']);
    assert.strictEqual(listTree((bs[2] as Extract<Block, { t: 'list' }>).items).start, 2);
  })) p++; else f++;

  if (test('an ordered list starts at its first written number', () => {
    assert.strictEqual(listTree(listOf('3. a\n4. b').items).start, 3);
  })) p++; else f++;

  if (test('a bullet nested under a numbered item stays in the one list, as a child', () => {
    const bs = parseMarkdown('1. a\n   - x\n2. b');
    assert.deepStrictEqual(bs.map(b => b.t), ['list']);
    const tree = listTree((bs[0] as Extract<Block, { t: 'list' }>).items);
    assert.strictEqual(tree.ordered, true);
    assert.deepStrictEqual(texts(tree), ['a', 'b']);
    assert.strictEqual(tree.items[0].children.length, 1);
    assert.strictEqual(tree.items[0].children[0].ordered, false);
    assert.deepStrictEqual(texts(tree.items[0].children[0]), ['x']);
  })) p++; else f++;

  if (test('numbered items nested under a bullet form an ordered child list', () => {
    const bs = parseMarkdown('- a\n  1. x\n  2. y\n- b');
    assert.deepStrictEqual(bs.map(b => b.t), ['list']);
    const tree = listTree((bs[0] as Extract<Block, { t: 'list' }>).items);
    assert.strictEqual(tree.ordered, false);
    assert.deepStrictEqual(texts(tree), ['a', 'b']);
    const child = tree.items[0].children[0];
    assert.strictEqual(child.ordered, true);
    assert.strictEqual(child.start, 1);
    assert.deepStrictEqual(texts(child), ['x', 'y']);
  })) p++; else f++;

  if (test('a nested numbered list starts at its first written number', () => {
    const tree = listTree(listOf('- a\n  3. x\n  4. y').items);
    assert.strictEqual(tree.items[0].children.length, 1);
    assert.strictEqual(tree.items[0].children[0].start, 3);
    assert.deepStrictEqual(texts(tree.items[0].children[0]), ['x', 'y']);
  })) p++; else f++;

  if (test('nested numbered sub-items are not numbered as siblings of their parent', () => {
    const tree = listTree(listOf('1. a\n  1. x\n  2. y\n2. b').items);
    assert.deepStrictEqual(texts(tree), ['a', 'b']);
    assert.strictEqual(tree.items[0].children[0].ordered, true);
    assert.deepStrictEqual(texts(tree.items[0].children[0]), ['x', 'y']);
  })) p++; else f++;

  if (test('blank lines followed by a non-item still end the list', () => {
    assert.deepStrictEqual(parseMarkdown('- a\n\n\nnot an item').map(b => b.t), ['list', 'p']);
  })) p++; else f++;

  if (test('a rule after a list is a rule, not an item — after a blank line or straight after', () => {
    assert.deepStrictEqual(parseMarkdown('- a\n\n* * *').map(b => b.t), ['list', 'hr']);
    assert.deepStrictEqual(parseMarkdown('- a\n\n- - -\nfoo').map(b => b.t), ['list', 'hr', 'p']);
    assert.deepStrictEqual(parseMarkdown('- a\n* * *').map(b => b.t), ['list', 'hr']);
  })) p++; else f++;

  if (test('an item more than one level deeper attaches one level down, with no empty list between', () => {
    const tree = listTree(listOf('- a\n      - deep').items);
    assert.deepStrictEqual(texts(tree), ['a']);
    assert.strictEqual(tree.items[0].children.length, 1);
    assert.deepStrictEqual(texts(tree.items[0].children[0]), ['deep']);
  })) p++; else f++;

  // The whole tree in one comparable shape: each list's kind and start, each item's text and child lists.
  type Shape = { ordered: boolean; start: number | null; items: { text: string; children: Shape[] }[] };
  const shape = (n: ListNode): Shape =>
    ({ ordered: n.ordered, start: n.start, items: n.items.map(i => ({ text: flat(i.spans), children: i.children.map(shape) })) });
  const item = (text: string, ...children: Shape[]) => ({ text, children });
  const ul = (...items: Shape['items']): Shape => ({ ordered: false, start: null, items });
  const ol = (start: number, ...items: Shape['items']): Shape => ({ ordered: true, start, items });
  const treeOf = (src: string) => {
    assert.deepStrictEqual(parseMarkdown(src).map(b => b.t), ['list'], 'one list block');
    return shape(listTree(listOf(src).items));
  };

  if (test('a nested item of the other kind starts a second child list, beside the first', () => {
    assert.deepStrictEqual(treeOf('- a\n  - x\n  1. y'), ul(item('a', ul(item('x')), ol(1, item('y')))));
  })) p++; else f++;

  if (test('the items after a change of kind go to the new child list', () => {
    assert.deepStrictEqual(treeOf('- a\n  1. x\n  - y\n  - z'), ul(item('a', ol(1, item('x')), ul(item('y'), item('z')))));
  })) p++; else f++;

  if (test('a second child list starts at its own first number', () => {
    assert.deepStrictEqual(treeOf('- a\n  - x\n  3. y'), ul(item('a', ul(item('x')), ol(3, item('y')))));
  })) p++; else f++;

  if (test('a change of kind after a deeper list closes that list first, and the root goes on after it', () => {
    assert.deepStrictEqual(treeOf('- a\n  - x\n    - p\n  1. y\n- b'), ul(item('a', ul(item('x', ul(item('p')))), ol(1, item('y'))), item('b')));
  })) p++; else f++;

  if (test('an item indented less than an over-indented child joins it, in one child list', () => {
    assert.deepStrictEqual(treeOf('- a\n      - deep\n  - mid'), ul(item('a', ul(item('deep'), item('mid')))));
  })) p++; else f++;

  if (test('the root goes on after an over-indented child list', () => {
    assert.deepStrictEqual(treeOf('- a\n      - deep\n  - mid\n- b'), ul(item('a', ul(item('deep'), item('mid'))), item('b')));
  })) p++; else f++;

  if (test('a bullet list and a numbered list are separate blocks', () => {
    const bs = parseMarkdown('- a\n1. b');
    assert.deepStrictEqual(bs.map(b => b.t), ['list', 'list']);
    assert.strictEqual((bs[0] as Extract<Block, { t: 'list' }>).ordered, false);
    assert.strictEqual((bs[1] as Extract<Block, { t: 'list' }>).ordered, true);
  })) p++; else f++;

  if (test('blockquote and horizontal rule', () => {
    const bs = parseMarkdown('> quoted\n> more\n\n---\ntail');
    assert.deepStrictEqual(bs.map(b => b.t), ['quote', 'hr', 'p']);
    assert.strictEqual(flat((bs[0] as Extract<Block, { t: 'quote' }>).spans), 'quoted\nmore');
  })) p++; else f++;

  if (test('empty and whitespace-only input yield no blocks', () => {
    assert.deepStrictEqual(parseMarkdown(''), []);
    assert.deepStrictEqual(parseMarkdown('\n  \n'), []);
  })) p++; else f++;

  if (test('the verification table from a real message round-trips', () => {
    const src = [
      '## Verification',
      '',
      '| Check | Result |',
      '|---|---|',
      '| `pnpm typecheck` | clean |',
      '| Payloads | tail 10.4 KB vs 805 KB file; idle poll **110 bytes** |',
      '',
      'Docs: new [rules](.claude/rules/chat-tail.md).'
    ].join('\n');
    const bs = parseMarkdown(src);
    assert.deepStrictEqual(bs.map(b => b.t), ['h', 'table', 'p']);
    const t = bs[1] as Extract<Block, { t: 'table' }>;
    assert.strictEqual(t.rows.length, 2);
    assert.ok(t.rows[1][1].some(s => s.t === 'strong'), 'bold inside a cell');
    const para = bs[2] as Extract<Block, { t: 'p' }>;
    assert.ok(para.spans.some(s => s.t === 'path'), 'repo link in the trailing paragraph');
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
