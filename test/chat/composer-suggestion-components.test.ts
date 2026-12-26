/** `ComposerSuggestion` mounted in a browser: the shared composer keydown (Enter sends under the send guard, Tab takes the suggestion), the suggestion
 * chip, and the next-step box's rows, Recommended chip, picked state, and the typed text a tap sets aside. */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { $, click, installDom, render, test, type Dom } from '../client-dom.js';
import type { WrapUpNextStep } from '../../shared/types.js';

export async function run(): Promise<number> {
  console.log('\n=== composer suggestion components ===\n');
  const dom: Dom = installDom();
  const { composerKeyDown, SuggestionChip, NextStepChoices, OWN_REPLY_PLACEHOLDER } = await import('../../client/src/components/ComposerSuggestion.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  /** Dispatch a keydown with modifiers on `el`, resolving whether the handler prevented its default. */
  async function press(el: Element, key: string, mods: KeyboardEventInit = {}): Promise<boolean> {
    let prevented = false;
    await act(async () => {
      const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods });
      el.dispatchEvent(e);
      prevented = e.defaultPrevented;
    });
    return prevented;
  }

  /** A textarea wired to `composerKeyDown`, recording what it sent and accepted. */
  async function composer(opts: { text: string; suggestion: string | null; canSend: boolean }) {
    const log: string[] = [];
    const m = await render(h('textarea', {
      className: 'box',
      onKeyDown: composerKeyDown({ ...opts, onSend: () => log.push('send'), onAccept: t => log.push('accept:' + t) })
    }));
    return { m, log, box: $(m.container, 'textarea.box') };
  }

  try {
    tally(await test('composerKeyDown: Enter sends when canSend and prevents the newline; Shift+Enter is left to the browser', async () => {
      const { m, log, box } = await composer({ text: 'hi', suggestion: null, canSend: true });
      assert.strictEqual(await press(box, 'Enter'), true);
      assert.strictEqual(await press(box, 'Enter', { shiftKey: true }), false);
      assert.deepStrictEqual(log, ['send']);
      await m.unmount();
    }));

    tally(await test('composerKeyDown: Enter with canSend false is swallowed — no send, no newline', async () => {
      const { m, log, box } = await composer({ text: '', suggestion: null, canSend: false });
      assert.strictEqual(await press(box, 'Enter'), true);
      assert.deepStrictEqual(log, []);
      await m.unmount();
    }));

    tally(await test('composerKeyDown: Tab in an empty box takes the suggestion; with text typed Tab is left alone', async () => {
      const empty = await composer({ text: '', suggestion: 'yes please', canSend: false });
      assert.strictEqual(await press(empty.box, 'Tab'), true);
      assert.deepStrictEqual(empty.log, ['accept:yes please']);
      await empty.m.unmount();
      const typed = await composer({ text: 'x', suggestion: 'yes please', canSend: true });
      assert.strictEqual(await press(typed.box, 'Tab'), false);
      assert.deepStrictEqual(typed.log, []);
      await typed.m.unmount();
    }));

    tally(await test('composerKeyDown: an IME composition Enter (keyCode 229) never sends', async () => {
      const { m, log, box } = await composer({ text: 'hi', suggestion: null, canSend: true });
      assert.strictEqual(await press(box, 'Enter', { keyCode: 229 } as KeyboardEventInit), false);
      assert.deepStrictEqual(log, []);
      await m.unmount();
    }));

    tally(await test('composerKeyDown: on a touch screen Enter is a newline, not a send', async () => {
      const saved = window.matchMedia;
      (window as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: true });
      try {
        const { m, log, box } = await composer({ text: 'hi', suggestion: null, canSend: true });
        assert.strictEqual(await press(box, 'Enter'), false);
        assert.deepStrictEqual(log, []);
        await m.unmount();
      } finally {
        (window as unknown as { matchMedia: unknown }).matchMedia = saved;
      }
    }));

    tally(await test('SuggestionChip: shows the Tab hint and the suggestion; a tap hands the suggestion over; disabled is honoured', async () => {
      const got: string[] = [];
      const m = await render(h(SuggestionChip, { suggestion: 'run the tests', onAccept: t => got.push(t) }));
      const chip = $<HTMLButtonElement>(m.container, 'button.qp-suggest');
      assert.strictEqual($(chip, 'kbd').textContent, 'Tab');
      assert.strictEqual($(chip, '.qp-suggest-text').textContent, 'run the tests');
      assert.strictEqual(chip.disabled, false);
      await click(chip);
      assert.deepStrictEqual(got, ['run the tests']);
      await m.rerender(h(SuggestionChip, { suggestion: 'run the tests', disabled: true, onAccept: t => got.push(t) }));
      assert.strictEqual($<HTMLButtonElement>(m.container, 'button.qp-suggest').disabled, true);
      await m.unmount();
    }));

    tally(await test('NextStepChoices: the question, one row per choice, Recommended on the first only when recommended, a description only when it differs', async () => {
      const nextStep = {
        ask: 'What next?', recommended: true,
        choices: [{ label: 'Ship it', reply: 'Open the PR' }, { label: 'Stop', reply: 'Stop' }]
      };
      const m = await render(h(NextStepChoices, { nextStep, text: '', onPick: () => {}, onAside: () => {} }));
      assert.strictEqual($(m.container, '.qp-q .qp-qtext').textContent, 'What next?');
      const rows = [...m.container.querySelectorAll('button.qp-opt')];
      assert.strictEqual(rows.length, 2);
      assert.deepStrictEqual(rows.map(r => r.querySelector('.qp-chip')?.textContent ?? null), ['Recommended', null]);
      assert.deepStrictEqual(rows.map(r => r.querySelector('.qp-desc')?.textContent ?? null), ['Open the PR', null]);
      assert.deepStrictEqual(rows.map(r => r.getAttribute('aria-pressed')), ['false', 'false']);
      await m.unmount();
    }));

    tally(await test('NextStepChoices: a tap picks that reply; the row whose reply the composer holds reads picked; disabled rows', async () => {
      const picked: string[] = [];
      const nextStep = { ask: null, recommended: false, choices: [{ label: 'A', reply: 'reply a' }, { label: 'B', reply: 'reply b' }] };
      const m = await render(h(NextStepChoices, { nextStep, text: 'reply b', onPick: r => picked.push(r), onAside: () => {} }));
      assert.ok(m.container.querySelector('.qp-qtext') === null, 'unexpected .qp-qtext');
      assert.ok(m.container.querySelector('.qp-chip') === null, 'unexpected .qp-chip');
      const rows = [...m.container.querySelectorAll<HTMLButtonElement>('button.qp-opt')];
      assert.deepStrictEqual(rows.map(r => r.className), ['qp-opt', 'qp-opt on']);
      assert.deepStrictEqual(rows.map(r => r.getAttribute('aria-pressed')), ['false', 'true']);
      await click(rows[0]);
      assert.deepStrictEqual(picked, ['reply a']);
      await m.rerender(h(NextStepChoices, { nextStep, text: '', disabled: true, onPick: r => picked.push(r), onAside: () => {} }));
      assert.ok([...m.container.querySelectorAll<HTMLButtonElement>('button.qp-opt')].every(b => b.disabled));
      await m.unmount();
    }));

    tally(await test('NextStepChoices: a tap over typed text sets that text aside first; blank text and another row\'s reply are not typed text', async () => {
      const nextStep: WrapUpNextStep = { ask: 'Next?', recommended: false, choices: [{ label: 'A', reply: 'reply a' }, { label: 'B', reply: 'reply b' }] };
      const tapped = async (text: string) => {
        const calls: string[] = [];
        const m = await render(h(NextStepChoices, { nextStep, text, onPick: r => calls.push(`pick ${r}`), onAside: t => calls.push(`aside ${t}`) }));
        await click(m.container.querySelectorAll('.qp-opt')[0]);
        await m.unmount();
        return calls;
      };
      assert.deepStrictEqual(await tapped('half a reply'), ['aside half a reply', 'pick reply a']);
      assert.deepStrictEqual(await tapped('reply b, but later'), ['aside reply b, but later', 'pick reply a']);
      for (const text of ['', ' \n', 'reply a', 'reply b']) assert.deepStrictEqual(await tapped(text), ['pick reply a'], JSON.stringify(text));
    }));

    tally(await test('NextStepChoices: no choices draws no row list, only the question', async () => {
      const m = await render(h(NextStepChoices, { nextStep: { ask: 'Anything else?', recommended: true, choices: [] }, text: '', onPick: () => {}, onAside: () => {} }));
      assert.ok(m.container.querySelector('.qp-opts') === null, 'unexpected .qp-opts');
      assert.strictEqual($(m.container, '.qp-qtext').textContent, 'Anything else?');
      assert.strictEqual(OWN_REPLY_PLACEHOLDER, 'Or write your own reply');
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
