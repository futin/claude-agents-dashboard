/** `TokenPrompt` mounted in a browser: the token-refusal note, a password box holding its own draft, and save handing the draft over trimmed. */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { $, click, installDom, render, test, typeInto, type Dom } from '../client-dom.js';

export async function run(): Promise<number> {
  console.log('\n=== token prompt component ===\n');
  const dom: Dom = installDom();
  const { default: TokenPrompt } = await import('../../client/src/components/TokenPrompt.js');
  const { NEEDS_TOKEN_TEXT } = await import('../../client/src/lib/answerToken.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  try {
    tally(await test('draws the needs-token note and an empty password box', async () => {
      const m = await render(h(TokenPrompt, { onSave: () => {} }));
      assert.strictEqual($(m.container, '.qp-token .qp-note').textContent, NEEDS_TOKEN_TEXT);
      const input = $<HTMLInputElement>(m.container, 'input.qp-other');
      assert.deepStrictEqual([input.type, input.placeholder, input.value], ['password', 'ANSWER_TOKEN', '']);
      await m.unmount();
    }));

    tally(await test('save hands over what was typed, trimmed; the box keeps the draft as typed', async () => {
      const saved: string[] = [];
      const m = await render(h(TokenPrompt, { onSave: t => saved.push(t) }));
      const input = $<HTMLInputElement>(m.container, 'input.qp-other');
      await typeInto(input, '  tok-123 ');
      assert.strictEqual(input.value, '  tok-123 ');
      await click($(m.container, 'button.qp-send'));
      assert.deepStrictEqual(saved, ['tok-123']);
      await m.unmount();
    }));

    tally(await test('save on an empty box hands over the empty string, leaving the refusal to the caller', async () => {
      const saved: string[] = [];
      const m = await render(h(TokenPrompt, { onSave: t => saved.push(t) }));
      await click($(m.container, 'button.qp-send'));
      assert.deepStrictEqual(saved, ['']);
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
