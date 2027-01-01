/**
 * `MessagePanel` mounted in a browser: the gone / sent banners, nothing without a window, the countdown that ticks and minimises into a stub, the
 * composer's send / Enter / Tab-accept / suggestion chip / next-step choices, the busy lock, the refusal notes, and `onDraft` tracking unsent text.
 */
import assert from 'node:assert';

import { act, createElement as h, useState } from 'react';

import { $, click, installDom, json, keyDown, render, test, typeInto, type Dom } from '../client-dom.js';
import type { PendingMessage, WrapUpNextStep } from '../../shared/types.js';
import type { MessagePhase, PendingMessageState } from '../../client/src/hooks/usePendingMessage.js';

interface Log { sent: string[]; dismissed: number; tokens: string[] }

function makeState(over: Partial<PendingMessageState> = {}): { state: PendingMessageState; log: Log } {
  const log: Log = { sent: [], dismissed: 0, tokens: [] };
  const state: PendingMessageState = {
    pending: null, phase: 'idle' as MessagePhase, needsToken: false, readOnly: false, refused: null, answered: true, repliedTo: null,
    send: async t => { log.sent.push(t); },
    dismiss: async () => { log.dismissed++; },
    setToken: t => { log.tokens.push(t); },
    ...over
  };
  return { state, log };
}

export async function run(): Promise<number> {
  console.log('\n=== message panel component ===\n');
  const dom: Dom = installDom();
  const { default: Panel } = await import('../../client/src/components/MessagePanel.js');
  const { useDictation } = await import('../../client/src/hooks/useDictation.js');
  const { appendTranscript } = await import('../../client/src/lib/dictation.js');
  /** What the panel said about its composer being on screen. */
  const composer: boolean[] = [];
  const onComposer = (shown: boolean) => { composer.push(shown); };
  /** Typed texts a next-step tap set aside, which `ChatDrawer` shows in a note. */
  const asides: string[] = [];
  /** Holds the box's text, as `ChatDrawer` does. */
  function MessagePanel(props: Omit<Parameters<typeof Panel>[0], 'text' | 'setText' | 'onAside' | 'dictation' | 'onComposer'>) {
    const [text, setText] = useState('');
    const dictation = useDictation(t => setText(cur => appendTranscript(cur, t, 4000)));
    return h(Panel, { ...props, text, setText, dictation, onComposer, onAside: t => asides.push(t) });
  }
  const { READ_ONLY_TEXT } = await import('../../client/src/lib/writeRefusal.js');
  const { OWN_REPLY_PLACEHOLDER } = await import('../../client/src/components/ComposerSuggestion.js');
  // A frozen clock: the countdown is Date.now-based, and the harness's intervals fire only on dom.tick().
  const realNow = Date.now;
  let now = Date.parse('2026-12-14T10:00:00Z');
  Date.now = () => now;
  const win = (id: string, secs: number): PendingMessage => ({ messageId: id, askedAt: new Date(now).toISOString(), expiresAt: new Date(now + secs * 1000).toISOString(), remainingMs: secs * 1000 });
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  try {
    tally(await test('gone and sent each draw only their banner, even with a window pending', async () => {
      const gone = await render(h(MessagePanel, { state: makeState({ phase: 'gone', pending: win('m1', 60) }).state, suggestion: null }));
      assert.strictEqual($(gone.container, '.qpanel.gone .qp-note').textContent, 'That window closed — the session stopped, or another tab replied.');
      assert.ok(gone.container.querySelector('textarea') === null);
      await gone.unmount();
      const sent = await render(h(MessagePanel, { state: makeState({ phase: 'sent', pending: win('m1', 60) }).state, suggestion: null }));
      assert.strictEqual($(sent.container, '.qpanel.sent .qp-note').textContent, '✓ Sent · the session is continuing with your follow-up');
      await sent.unmount();
    }));

    tally(await test('no window: renders nothing', async () => {
      const m = await render(h(MessagePanel, { state: makeState().state, suggestion: null }));
      assert.strictEqual(m.container.innerHTML, '');
      await m.unmount();
    }));

    tally(await test('the countdown runs on the server\'s remainingMs, not expiresAt against a skewed browser clock', async () => {
      // The browser clock runs 60 s ahead of the server's: expiresAt is already behind it, yet the server says 90 s are left.
      const skewed: PendingMessage = { messageId: 'm1', askedAt: new Date(now - 90_000).toISOString(), expiresAt: new Date(now - 30_000).toISOString(), remainingMs: 90_000 };
      const m = await render(h(MessagePanel, { state: makeState({ pending: skewed }).state, suggestion: null }));
      assert.strictEqual($(m.container, '.qp-hint').textContent, 'reply to continue it · closes in 90s');
      now += 10_000;
      await dom.tick();
      assert.strictEqual($(m.container, '.qp-hint').textContent, 'reply to continue it · closes in 80s');
      await m.unmount();
    }));

    tally(await test('the head counts down each second, clamped at 0; the stub carries the same countdown and expands back', async () => {
      const m = await render(h(MessagePanel, { state: makeState({ pending: win('m1', 125) }).state, suggestion: null }));
      assert.strictEqual($(m.container, '.qpanel.msg .qp-badge').textContent, 'turn finished');
      assert.strictEqual($(m.container, '.qp-hint').textContent, 'reply to continue it · closes in 2m');
      now += 10_000;
      await dom.tick();
      assert.strictEqual($(m.container, '.qp-hint').textContent, 'reply to continue it · closes in 115s');
      now += 500_000;
      await dom.tick();
      assert.strictEqual($(m.container, '.qp-hint').textContent, 'reply to continue it · closes in 0s');
      await click($(m.container, '.qp-min'));
      assert.strictEqual($(m.container, '.qpanel.min.msg .qp-hint').textContent, 'closes in 0s');
      assert.ok(m.container.querySelector('textarea') === null);
      await click($(m.container, '.qp-minrow'));
      assert.ok(m.container.querySelector('textarea.qp-feedback'));
      await m.unmount();
      now -= 510_000;
      assert.strictEqual(dom.intervals(), 0, 'unmount clears the countdown');
    }));

    tally(await test('send is disabled on a blank box; typed text goes out by button and by Enter', async () => {
      const { state, log } = makeState({ pending: win('m1', 60) });
      const m = await render(h(MessagePanel, { state, suggestion: null }));
      const box = $<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback');
      const send = $<HTMLButtonElement>(m.container, '.qp-send');
      assert.strictEqual(box.placeholder, 'Follow-up for this session (sent to the model verbatim)');
      assert.strictEqual(send.disabled, true);
      await typeInto(box, '   ');
      assert.strictEqual(send.disabled, true, 'whitespace is blank');
      await keyDown(box, 'Enter');
      assert.deepStrictEqual(log.sent, [], 'Enter on a blank box sends nothing');
      await typeInto(box, 'carry on');
      assert.strictEqual(send.disabled, false);
      await click(send);
      await keyDown(box, 'Enter');
      assert.deepStrictEqual(log.sent, ['carry on', 'carry on']);
      await click($(m.container, '.qp-term'));
      assert.strictEqual(log.dismissed, 1);
      await m.unmount();
    }));

    tally(await test('a suggestion: placeholder, Tab in the empty box and the chip both take it; the chip hides once the box has text', async () => {
      const m = await render(h(MessagePanel, { state: makeState({ pending: win('m1', 60) }).state, suggestion: 'run the tests' }));
      const box = $<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback');
      assert.strictEqual(box.placeholder, 'run the tests');
      assert.strictEqual($(m.container, '.qp-suggest .qp-suggest-text').textContent, 'run the tests');
      await keyDown(box, 'Tab');
      assert.strictEqual(box.value, 'run the tests');
      assert.ok(m.container.querySelector('.qp-suggest') === null);
      await typeInto(box, '');
      await click($(m.container, '.qp-suggest'));
      assert.strictEqual(box.value, 'run the tests');
      await m.unmount();
    }));

    tally(await test('a next-step box: its choices fill the composer, the own-reply placeholder shows, and the suggestion chip stays away', async () => {
      const nextStep: WrapUpNextStep = { ask: 'What next?', recommended: true, choices: [{ label: 'Ship', reply: 'ship it' }, { label: 'Wait', reply: 'Wait' }] };
      const m = await render(h(MessagePanel, { state: makeState({ pending: win('m1', 60) }).state, suggestion: 'sugg', nextStep }));
      const box = $<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback');
      assert.strictEqual(box.placeholder, OWN_REPLY_PLACEHOLDER);
      assert.strictEqual($(m.container, '.qp-q .qp-qtext').textContent, 'What next?');
      assert.ok(m.container.querySelector('.qp-suggest') === null);
      const opts = m.container.querySelectorAll<HTMLButtonElement>('.qp-opt');
      assert.strictEqual(opts.length, 2);
      await click(opts[0]);
      assert.strictEqual(box.value, 'ship it');
      assert.strictEqual(opts[0].getAttribute('aria-pressed'), 'true');
      await m.unmount();
    }));

    tally(await test('a next-step tap over typed text hands that text on before the reply replaces it', async () => {
      const nextStep: WrapUpNextStep = { ask: 'What next?', recommended: false, choices: [{ label: 'Ship', reply: 'ship it' }] };
      const m = await render(h(MessagePanel, { state: makeState({ pending: win('m1', 60) }).state, suggestion: null, nextStep }));
      const box = $<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback');
      await typeInto(box, 'half a reply');
      asides.length = 0;
      await click($(m.container, '.qp-opt'));
      assert.deepStrictEqual([asides, box.value], [['half a reply'], 'ship it']);
      await m.unmount();
    }));

    tally(await test('Tab takes the recommended reply, but leaves the box empty when the choices recommend none: no text on screen names the suggestion', async () => {
      const choices = [{ label: 'Not now', reply: 'Not now' }];
      const tabbed = async (recommended: boolean, suggestion: string) => {
        const m = await render(h(MessagePanel, { state: makeState({ pending: win('m1', 60) }).state, suggestion, nextStep: { ask: 'Commit?', recommended, choices } }));
        const box = $<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback');
        await keyDown(box, 'Tab');
        const value = box.value;
        await m.unmount();
        return value;
      };
      assert.strictEqual(await tabbed(false, 'run the tests'), '');
      assert.strictEqual(await tabbed(true, 'Not now'), 'Not now');
    }));

    tally(await test('an empty next-step box still keeps the own-reply placeholder but lets the suggestion chip show', async () => {
      const nextStep: WrapUpNextStep = { ask: 'Anything else?', recommended: false, choices: [] };
      const m = await render(h(MessagePanel, { state: makeState({ pending: win('m1', 60) }).state, suggestion: 'sugg', nextStep }));
      assert.ok(m.container.querySelector('.qp-suggest'));
      await m.unmount();
    }));

    tally(await test('submitting locks the box, the chip and both buttons, and the send reads sending…', async () => {
      const m = await render(h(MessagePanel, { state: makeState({ pending: win('m1', 60), phase: 'submitting' }).state, suggestion: 'sugg' }));
      assert.strictEqual($<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback').disabled, true);
      assert.strictEqual($<HTMLButtonElement>(m.container, '.qp-suggest').disabled, true);
      const send = $<HTMLButtonElement>(m.container, '.qp-send');
      assert.deepStrictEqual([send.disabled, send.textContent], [true, 'sending…']);
      assert.strictEqual($<HTMLButtonElement>(m.container, '.qp-term').disabled, true);
      await m.unmount();
    }));

    tally(await test('a request-guard refusal shows the guard text in its own note, with no token prompt', async () => {
      const { state } = makeState({ pending: win('m1', 60), refused: 'cross-site request refused' });
      const m = await render(h(MessagePanel, { state, suggestion: null }));
      assert.strictEqual($(m.container, '.qp-refused').textContent, 'cross-site request refused');
      assert.ok(!m.container.querySelector('.qp-token input.qp-other'), 'no token field');
      await m.unmount();
    }));

    tally(await test('a send that failed on the network shows the reason, and the typed text is still in the box', async () => {
      const { state } = makeState({ pending: win('m1', 60) });
      const m = await render(h(MessagePanel, { state, suggestion: null }));
      const box = () => $<HTMLTextAreaElement>(m.container, 'textarea');
      await typeInto(box(), 'my words');
      const failed = { ...state, refused: 'Could not reach the server.' };
      await m.rerender(h(MessagePanel, { state: failed, suggestion: null }));
      assert.strictEqual($(m.container, '.qp-refused').textContent, 'Could not reach the server.');
      assert.strictEqual(box().value, 'my words');
      await m.unmount();
    }));

    tally(await test('read-only shows its note; needs-token shows the token prompt, whose save goes to setToken', async () => {
      const { state, log } = makeState({ pending: win('m1', 60), readOnly: true, needsToken: true });
      const m = await render(h(MessagePanel, { state, suggestion: null }));
      assert.strictEqual($(m.container, '.qp-token .qp-note').textContent, READ_ONLY_TEXT);
      await typeInto($<HTMLInputElement>(m.container, 'input.qp-other'), ' tok ');
      await click($(m.container, '.qp-token button.qp-send'));
      assert.deepStrictEqual(log.tokens, ['tok']);
      await m.unmount();
    }));

    tally(await test('onDraft follows unsent text, a new window keeps the box and re-expands, and unmount reports false', async () => {
      const drafts: boolean[] = [];
      const onDraft = (held: boolean) => { drafts.push(held); };
      const st = makeState({ pending: win('m1', 60) }).state;
      const m = await render(h(MessagePanel, { state: st, suggestion: null, onDraft }));
      assert.deepStrictEqual(drafts, [false]);
      await typeInto($<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback'), 'half a thought');
      assert.strictEqual(drafts.at(-1), true);
      await click($(m.container, '.qp-min'));
      await m.rerender(h(MessagePanel, { state: { ...st, pending: null }, suggestion: null, onDraft }));
      assert.strictEqual(drafts.at(-1), false, 'no box on screen holds the drawer open');
      await m.rerender(h(MessagePanel, { state: { ...st, pending: win('m2', 60) }, suggestion: null, onDraft }));
      assert.strictEqual($<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback').value, 'half a thought', 'expanded, with the text');
      assert.strictEqual(drafts.at(-1), true);
      await m.unmount();
      assert.strictEqual(drafts.at(-1), false);
    }));

    tally(await test('onComposer follows the composer: off when minimised, gone, sent, without a window and on unmount', async () => {
      composer.length = 0;
      const st = makeState({ pending: win('m1', 60) }).state;
      const m = await render(h(MessagePanel, { state: st, suggestion: null }));
      const now = () => composer.at(-1);
      assert.strictEqual(now(), true);
      await click($(m.container, '.qp-min'));
      assert.strictEqual(now(), false, 'minimised');
      await click($(m.container, '.qp-minrow'));
      assert.strictEqual(now(), true, 'expanded');
      for (const over of [{ phase: 'gone' }, { phase: 'sent' }, { pending: null }] as Partial<PendingMessageState>[]) {
        await m.rerender(h(MessagePanel, { state: { ...st, ...over }, suggestion: null }));
        assert.strictEqual(now(), false, JSON.stringify(over));
        await m.rerender(h(MessagePanel, { state: st, suggestion: null }));
        assert.strictEqual(now(), true, 'back');
      }
      await m.unmount();
      assert.strictEqual(now(), false, 'unmounted');
    }));

    tally(await test('an accepted send empties the box, but not of words typed since; a send that is not accepted leaves it', async () => {
      let accept: () => void = () => {};
      const st = makeState({ pending: win('m1', 60), send: async (_t, onOk) => { accept = onOk!; } }).state;
      const m = await render(h(MessagePanel, { state: st, suggestion: null }));
      const box = $<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback');
      await typeInto(box, 'carry on');
      await click($(m.container, '.qp-send'));
      assert.strictEqual(box.value, 'carry on', 'not accepted yet');
      await act(async () => accept());
      assert.strictEqual(box.value, '');
      await typeInto(box, 'one');
      await click($(m.container, '.qp-send'));
      await typeInto(box, 'one and more');
      await act(async () => accept());
      assert.strictEqual(box.value, 'one and more');
      await m.unmount();
    }));

    tally(await test('a dictated take is appended to what the box already holds', async () => {
      // A stub microphone and recorder, as dictation-hook.test.ts uses, plus the secure context and the health answer the mic needs to draw.
      class FakeRecorder {
        static isTypeSupported(): boolean { return false; }
        mimeType = '';
        ondataavailable: ((e: { data: Blob }) => void) | null = null;
        onstop: (() => void) | null = null;
        start(): void {}
        stop(): void { this.ondataavailable?.({ data: new Blob(['audio']) }); this.onstop?.(); }
      }
      const g = globalThis as Record<string, unknown>;
      g.MediaRecorder = FakeRecorder;
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } });
      Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
      dom.onFetch(url => (url.includes('/api/health') ? { transcribe: true } : url.includes('/api/transcribe') ? { text: 'spoken words' } : json({}, 404)));
      try {
        const m = await render(h(MessagePanel, { state: makeState({ pending: win('m1', 60) }).state, suggestion: null }));
        const box = $<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback');
        await typeInto(box, 'typed ');
        await click($(m.container, '.qp-mic'));
        await click($(m.container, '.qp-mic'));
        await dom.tick();
        assert.strictEqual(box.value, 'typed spoken words');
        await m.unmount();
      } finally {
        delete g.MediaRecorder;
        dom.onFetch(() => json({}, 404));
      }
    }));
  } finally {
    Date.now = realNow;
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
