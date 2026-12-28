import assert from 'node:assert';

import { SUGGESTION_CAP, echoSuggestion, extractMarker } from '../../server/lib/suggest.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const ECHO: Array<[string, string | null]> = [
  ['Do you want me to run option A?', 'Run option A'],
  ['Do you want to run tests, create PR and setup auto merge, auto fix?', 'Run tests, create PR and setup auto merge, auto fix'],
  ["Should I push and open the PR (I'd recommend it), or will you look at the branch first?", "Push and open the PR (I'd recommend it)"],
  ['Should I fix it now on a worktree branch and open a PR, or log it with `/backlog-capture` for later?', 'Fix it now on a worktree branch and open a PR'],
  ['Should I post this as-is, or would you like changes first?', 'Post this as-is'],
  ['Should I turn on auto-merge for #638 (it merges once its checks pass) or leave it for you to merge?', 'Turn on auto-merge for #638 (it merges once its checks pass)'],
  ['Should I run `/autopilot` (recommended), `/doc-review` only, or skip the review?', 'Run `/autopilot` (recommended)'],
  ['Separately, should I commit the report and open a `docs:` PR?', 'Commit the report and open a `docs:` PR'],
  ['Next step is pushing the branch and opening the MR — want me to?', 'Yes'],
  ['Should I go ahead?', 'Go ahead'],
  ['**Should I go ahead with these defaults?**', 'Go ahead with these defaults'],
  ['Want me to send you the report?', 'Send me the report'],
  ['Should I commit your changes to my branch?', 'Commit my changes to your branch'],
  ['Should I rebase (or merge, your call) and push, or wait?', 'Rebase (or merge, my call) and push'],
  ['Shall I open the PR?', 'Open the PR'],
  ['Would you like me to rerun the suite?', 'Rerun the suite'],
  ['Would you like to merge it now?', 'Merge it now'],
  ['I can show the whole diff first — want me to?', 'Yes'],
  ['Should I rename ``you or me`` to `us`?', 'Rename ``you or me`` to `us`'],
  ['Should I rename `you or me` to `us`?', 'Rename `you or me` to `us`'],
  ['Should I drop ``a?b`` now?', 'Drop ``a?b`` now'],
  ['Should I drop `a?b` now?', 'Drop `a?b` now'],
  ['Should I keep ``a` or b`` for you, or drop it?', 'Keep ``a` or b`` for me'],
  ['Should I rename `my file` to `your file`?', 'Rename `my file` to `your file`'],
  ['Should I run `grep "why?"` now?', 'Run `grep "why?"` now'],
  ['Should I run `echo a. b` for you?', 'Run `echo a. b` for me'],
  ['Should I run `a or b`, or skip it?', 'Run `a or b`'],
  ['Should I run `a, b` first or stop?', 'Run `a, b` first'],
  ['Which branch should I push?', null],
  ['Which one do you want me to run?', null],
  ['Should I run either?', null],
  ['What should I do next?', null],
  ['Hi! What can I help you with?', null],
  ['Ok. What next?', null],
  ['Should I commit, edit it, or cancel? And should I push the branch after?', null],
  ['Pushed the branch.', null],
  ['Intro paragraph.\n\nWant me to delete it?\n\nMore detail here.\n\nShould I go ahead?\n', 'Go ahead']
];

export function run(): number {
  console.log('\n=== suggest.ts ===\n');
  let p = 0, f = 0;

  for (const [input, expected] of ECHO) {
    const label = input.includes('\n') ? 'multi-paragraph text, last line Should I go ahead?' : input;
    if (test(`echo: ${label} -> ${expected === null ? 'null' : expected}`, () => {
      assert.strictEqual(echoSuggestion(input), expected);
    })) p++; else f++;
  }

  if (test('echo: capped at SUGGESTION_CAP', () => {
    const out = echoSuggestion(`Should I ${'x'.repeat(1200)}?`);
    assert.strictEqual(out?.length, SUGGESTION_CAP);
  })) p++; else f++;

  if (test('marker: trailing comment stripped, content returned', () => {
    assert.deepStrictEqual(extractMarker('Done.\n<!-- suggest: Yes, open the PR -->'), { text: 'Done.', marker: 'Yes, open the PR' });
  })) p++; else f++;

  if (test('marker: no whitespace, mixed case', () => {
    assert.strictEqual(extractMarker('<!--suggest:x-->').marker, 'x');
    assert.strictEqual(extractMarker('a\n<!-- SUGGEST: y -->').marker, 'y');
  })) p++; else f++;

  if (test('marker: two markers -> last content, both stripped', () => {
    const r = extractMarker('A\n<!-- suggest: one -->\n\nB\n<!-- suggest: two -->');
    assert.strictEqual(r.marker, 'two');
    assert.ok(!r.text.includes('<!--'));
    assert.strictEqual(r.text, 'A\n\nB');
  })) p++; else f++;

  if (test('marker: empty content -> null marker, comment still stripped', () => {
    assert.deepStrictEqual(extractMarker('Hi\n<!-- suggest:   -->'), { text: 'Hi', marker: null });
  })) p++; else f++;

  if (test('marker: none -> text unchanged, null', () => {
    assert.deepStrictEqual(extractMarker('Plain text\n\nmore'), { text: 'Plain text\n\nmore', marker: null });
  })) p++; else f++;

  if (test('marker: a comment split across lines is not a marker, text untouched', () => {
    assert.deepStrictEqual(extractMarker('A\n<!--\nsuggest: x -->'), { text: 'A\n<!--\nsuggest: x -->', marker: null });
  })) p++; else f++;

  if (test('marker: no marker leaves every blank run alone; with one, an unrelated blank run survives', () => {
    assert.strictEqual(extractMarker('a\n\n\n\nb').text, 'a\n\n\n\nb');
    const r = extractMarker('a\n\n\n\nb\n<!-- suggest: Yes -->');
    assert.deepStrictEqual(r, { text: 'a\n\n\n\nb', marker: 'Yes' });
    assert.strictEqual(extractMarker('A\n   \n<!-- suggest: y -->\n  \nB').text, 'A\n   \n  \nB');
  })) p++; else f++;

  if (test('marker: 1200 chars capped to SUGGESTION_CAP', () => {
    assert.strictEqual(extractMarker(`x\n<!-- suggest: ${'a'.repeat(1200)} -->`).marker?.length, SUGGESTION_CAP);
  })) p++; else f++;

  if (test('marker: quoted in an inline code span is left as text and never counts', () => {
    const t = 'The marker is `<!-- suggest: Yes -->` and is stripped.';
    assert.deepStrictEqual(extractMarker(t), { text: t, marker: null });
  })) p++; else f++;

  if (test('marker: inside a fenced block (``` or ~~~, closed or not) is left as text', () => {
    for (const t of ['Syntax:\n```\n<!-- suggest: Yes -->\n```\nDone.', 'Syntax:\n~~~md\n<!-- suggest: Yes -->\n~~~', 'Syntax:\n```\n<!-- suggest: Yes -->']) {
      assert.deepStrictEqual(extractMarker(t), { text: t, marker: null }, t);
    }
  })) p++; else f++;

  if (test('marker: a line that starts with a code span opens no fence, so the real marker after it counts and its line goes', () => {
    const t = '```--force``` is the flag\n\nShall I?';
    assert.deepStrictEqual(extractMarker(`${t}\n<!-- suggest: Yes -->`), { text: t, marker: 'Yes' });
  })) p++; else f++;

  if (test('marker: in a fence indented four or more, as in a nested list, is left as text', () => {
    const t = '- a\n    - b\n\n        ```\n<!-- suggest: Yes -->\n        ```';
    assert.deepStrictEqual(extractMarker(t), { text: t, marker: null });
  })) p++; else f++;

  if (test('marker: a real one after a fenced quote wins; the quote stays, the real line goes', () => {
    const quote = 'Syntax:\n```\n<!-- suggest: Yes -->\n```';
    assert.deepStrictEqual(extractMarker(`${quote}\n<!-- suggest: Ship it -->`), { text: quote, marker: 'Ship it' });
  })) p++; else f++;

  console.log(`\n${p} passed, ${f} failed`);
  return f;
}
