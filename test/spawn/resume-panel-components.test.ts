/** `ResumePanel` mounted in a browser: the ended-session composer, the suggestion and next-step routes into it, `onDraft`, the resume POST from the button
 * and from Enter, the "resuming" note and its 15s reset, the token prompt and error lines a refused resume draws, and the minimised stub. */
import assert from 'node:assert';

import { act, createElement as h, useState } from 'react';

import { $, click, installDom, json, keyDown, render, settle, test, typeInto, type Dom, type Mounted } from '../client-dom.js';
import type { ContinueOffer } from '../../client/src/lib/continueOn.js';
import type { Session, WrapUpNextStep } from '../../shared/types.js';

/** The fake recorder the mic drives: `stop()` flushes one chunk and fires `onstop`, as a real one does. */
class FakeRecorder {
  static isTypeSupported(): boolean { return false; }
  mimeType = '';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start(): void {}
  stop(): void { this.ondataavailable?.({ data: new Blob(['audio']) }); this.onstop?.(); }
}

// The panel reads only the id.
const SESSION = { id: 'sess-1' } as Session;
const DEFAULT_PLACEHOLDER = 'Follow-up for this session (resumes it with this as your next message)';

export async function run(): Promise<number> {
  console.log('\n=== resume panel component ===\n');
  const dom: Dom = installDom();
  Object.defineProperty(dom.window, 'isSecureContext', { configurable: true, value: true });
  const g = globalThis as Record<string, unknown>;
  const savedRecorder = Object.getOwnPropertyDescriptor(g, 'MediaRecorder');
  g.MediaRecorder = FakeRecorder;
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } });
  const { default: Panel } = await import('../../client/src/components/ResumePanel.js');
  const { useDictation } = await import('../../client/src/hooks/useDictation.js');
  const { appendTranscript } = await import('../../client/src/lib/dictation.js');
  /** What the panel said about its composer being on screen. */
  const composer: boolean[] = [];
  const onComposer = (shown: boolean) => { composer.push(shown); };
  /** What the box holds, readable also while the resuming note stands in for it. */
  let held = '';
  /** Typed texts a next-step tap set aside, which `ChatDrawer` shows in a note. */
  const asides: string[] = [];
  /** Holds the box's text, as `ChatDrawer` does. */
  function ResumePanel(props: Omit<Parameters<typeof Panel>[0], 'text' | 'setText' | 'onAside' | 'dictation' | 'onComposer'>) {
    const [text, setText] = useState('');
    held = text;
    const dictation = useDictation(t => setText(cur => appendTranscript(cur, t, 4000)));
    return h(Panel, { ...props, text, setText, dictation, onComposer, onAside: t => asides.push(t) });
  }
  const { resetTranscribeCache } = await import('../../client/src/hooks/useTranscribeAvailable.js');
  const { OWN_REPLY_PLACEHOLDER } = await import('../../client/src/components/ComposerSuggestion.js');
  const { STILL_RUNNING_DETAIL } = await import('../../client/src/lib/resume.js');
  resetTranscribeCache();
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  function serve(spawn: (body: unknown) => unknown = () => ({ surface: 'dashboard', sessionId: 'sess-1' })): void {
    dom.onFetch((url, init) => {
      if (url === '/api/health') return { transcribe: true };
      if (url === '/api/spawn') return spawn(typeof init?.body === 'string' ? JSON.parse(init.body) : undefined);
      return json({}, 404);
    });
    dom.calls.length = 0;
  }
  type Props = Partial<Parameters<typeof ResumePanel>[0]>;
  const mount = (props: Props = {}) => render(h(ResumePanel, { session: SESSION, suggestion: null, ...props }));
  const box = (m: Mounted) => $<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback');
  const send = (m: Mounted) => $<HTMLButtonElement>(m.container, '.qp-actions .qp-send');
  const minimise = (m: Mounted) => $<HTMLButtonElement>(m.container, '[aria-label="Minimise this panel"]');
  const spawnBodies = () => dom.calls.filter(c => c.url === '/api/spawn').map(c => JSON.parse(String(c.init?.body)));

  try {
    tally(await test('draws the ended badge and an empty composer with the default placeholder; resume is off until something is typed', async () => {
      serve();
      const m = await mount();
      assert.strictEqual($(m.container, '.qpanel.resume .qp-badge').textContent, 'session ended');
      assert.strictEqual(box(m).placeholder, DEFAULT_PLACEHOLDER);
      assert.strictEqual(box(m).maxLength, 4000);
      assert.ok(m.container.querySelector('.qp-suggest') === null, 'no chip without a suggestion');
      assert.ok(m.container.querySelector('.qp-q') === null, 'no next-step box');
      assert.ok(m.container.querySelector('.qp-token') === null);
      assert.ok(m.container.querySelector('.qp-note') === null);
      assert.strictEqual(send(m).textContent, 'resume session');
      assert.strictEqual(send(m).disabled, true);
      await typeInto(box(m), '  ');
      assert.strictEqual(send(m).disabled, true, 'whitespace is nothing to send');
      await typeInto(box(m), 'more');
      assert.strictEqual(send(m).disabled, false);
      await m.unmount();
    }));

    tally(await test('a suggestion is the placeholder and a chip under the empty box; the chip fills and focuses the box, then hides', async () => {
      serve();
      const m = await mount({ suggestion: 'ship it' });
      assert.strictEqual(box(m).placeholder, 'ship it');
      assert.strictEqual($(m.container, '.qp-suggest-text').textContent, 'ship it');
      await click($(m.container, '.qp-suggest'));
      assert.strictEqual(box(m).value, 'ship it');
      assert.ok(document.activeElement === box(m), 'focused');
      assert.ok(m.container.querySelector('.qp-suggest') === null, 'chip gone once the box holds text');
      await m.unmount();
    }));

    tally(await test('Tab in the empty box takes the suggestion; Enter resumes with what the box holds', async () => {
      serve();
      const m = await mount({ suggestion: 'ship it' });
      await keyDown(box(m), 'Tab');
      assert.strictEqual(box(m).value, 'ship it');
      assert.strictEqual(composer.at(-1), true);
      await keyDown(box(m), 'Enter');
      assert.deepStrictEqual(spawnBodies(), [{ prompt: 'ship it', resume: 'sess-1' }]);
      assert.ok(m.container.querySelector('.qpanel.sent'), 'sent');
      assert.strictEqual(composer.at(-1), false, 'the note stands in for the composer');
      await m.unmount();
    }));

    tally(await test('a next-step box lists its choices over the composer, a pick fills the box, and its choices hide the suggestion chip', async () => {
      serve();
      const nextStep: WrapUpNextStep = {
        ask: 'What next?', recommended: true, choices: [{ label: 'Merge', reply: 'merge it' }, { label: 'Wait', reply: 'wait' }]
      };
      const m = await mount({ suggestion: 'ship it', nextStep });
      assert.strictEqual(box(m).placeholder, OWN_REPLY_PLACEHOLDER);
      assert.strictEqual($(m.container, '.qp-qtext').textContent, 'What next?');
      assert.ok(m.container.querySelector('.qp-suggest') === null, 'choices replace the chip');
      const opts = [...m.container.querySelectorAll<HTMLButtonElement>('.qp-opt')];
      assert.strictEqual(opts.length, 2);
      await click(opts[1]);
      assert.strictEqual(box(m).value, 'wait');
      assert.ok(document.activeElement === box(m));
      await m.unmount();

      const bare = await mount({ suggestion: 'ship it', nextStep: { ask: 'Anything?', recommended: false, choices: [] } });
      assert.ok(bare.container.querySelector('.qp-suggest'), 'a box with no choices leaves the chip');
      await bare.unmount();
    }));

    tally(await test('a next-step tap over typed text hands that text on before the reply replaces it', async () => {
      serve();
      const m = await mount({ nextStep: { ask: 'What next?', recommended: false, choices: [{ label: 'Merge', reply: 'merge it' }] } });
      await typeInto(box(m), 'half a reply');
      asides.length = 0;
      await click($(m.container, '.qp-opt'));
      assert.deepStrictEqual([asides, box(m).value], [['half a reply'], 'merge it']);
      await m.unmount();
    }));

    tally(await test('Tab takes the recommended reply, but leaves the box empty when the choices recommend none', async () => {
      serve();
      const choices = [{ label: 'Not now', reply: 'Not now' }];
      const off = await mount({ suggestion: 'run the tests', nextStep: { ask: 'Commit?', recommended: false, choices } });
      await keyDown(box(off), 'Tab');
      assert.strictEqual(box(off).value, '');
      await off.unmount();
      const on = await mount({ suggestion: 'Not now', nextStep: { ask: 'Wait?', recommended: true, choices } });
      await keyDown(box(on), 'Tab');
      assert.strictEqual(box(on).value, 'Not now');
      await on.unmount();
    }));

    tally(await test('onDraft hears false, then true while the box holds text, false when it empties and false on unmount', async () => {
      serve();
      const heard: boolean[] = [];
      const m = await mount({ onDraft: held => heard.push(held) });
      assert.deepStrictEqual(heard, [false]);
      await typeInto(box(m), 'x');
      await typeInto(box(m), 'xy');
      assert.deepStrictEqual(heard.slice(-1), [true]);
      await typeInto(box(m), ' ');
      assert.deepStrictEqual(heard.slice(-1), [false]);
      await typeInto(box(m), 'z');
      await m.unmount();
      assert.deepStrictEqual(heard.slice(-1), [false]);
    }));

    tally(await test('resume POSTs the prompt with the session id, locks while out, then shows the resuming note until the 15s reset', async () => {
      let answer: (v: unknown) => void = () => {};
      serve(() => new Promise(r => { answer = r; }));
      const realSetTimeout = globalThis.setTimeout;
      const resets: Array<() => void> = [];
      (globalThis as Record<string, unknown>).setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
        if (ms === 15_000) { resets.push(fn); return 0; }
        return realSetTimeout(fn, ms, ...rest);
      }) as typeof setTimeout;
      try {
        const m = await mount();
        await typeInto(box(m), 'carry on');
        await click(send(m));
        assert.strictEqual(send(m).textContent, 'resuming…');
        assert.strictEqual(send(m).disabled, true);
        assert.strictEqual(box(m).disabled, true);
        await act(async () => { answer({ surface: 'dashboard', sessionId: 'sess-1' }); });
        await settle();
        assert.deepStrictEqual(spawnBodies(), [{ prompt: 'carry on', resume: 'sess-1' }]);
        assert.strictEqual($(m.container, '.qpanel.sent .qp-note').textContent, '✓ Resuming · the session is picking your follow-up back up');
        assert.strictEqual(resets.length, 1);
        await act(async () => { resets[0](); });
        await settle();
        assert.ok(m.container.querySelector('.qpanel.resume'), 'the composer is back');
        assert.strictEqual(box(m).value, '', 'and empty');
        await m.unmount();
      } finally {
        (globalThis as Record<string, unknown>).setTimeout = realSetTimeout;
      }
    }));

    tally(await test('continuing on another account sends the typed text and empties the box once accepted; a refused start leaves it', async () => {
      let reply: unknown = json({ error: 'no room' }, 409);
      serve(() => reply);
      const other = { accountUuid: 'acc-2', name: 'Second' } as ContinueOffer['targets'][number];
      const m = await mount({ continueOn: { copy: false, targets: [other] } });
      await typeInto(box(m), 'carry on');
      await click($(m.container, '.cont-go'));
      assert.strictEqual(box(m).value, 'carry on');
      reply = { surface: 'dashboard', sessionId: 'sess-1' };
      await click($(m.container, '.cont-go'));
      assert.deepStrictEqual(spawnBodies().at(-1), { prompt: 'carry on', resume: 'sess-1', account: 'acc-2' });
      assert.ok(m.container.querySelector('.qpanel.sent'));
      assert.strictEqual(held, '');
      await m.unmount();
    }));

    tally(await test('a desktop answer is no resume: the composer stays with its text', async () => {
      serve(() => ({ surface: 'desktop' }));
      const m = await mount();
      await typeInto(box(m), 'carry on');
      await click(send(m));
      assert.ok(m.container.querySelector('.qpanel.sent') === null);
      assert.strictEqual(box(m).value, 'carry on');
      await m.unmount();
    }));

    tally(await test('the still-running 409 reads as the plain explanation, any other error passes through, a 403 draws the token prompt', async () => {
      let reply: unknown = json({ error: 'session is still running' }, 409);
      serve(() => reply);
      const m = await mount();
      await typeInto(box(m), 'carry on');
      await click(send(m));
      assert.strictEqual($(m.container, '.qp-note').textContent, STILL_RUNNING_DETAIL);
      reply = json({ error: 'unknown session' }, 404);
      await click(send(m));
      assert.strictEqual($(m.container, '.qp-note').textContent, 'unknown session');
      reply = json({ error: 'bad token' }, 403);
      await click(send(m));
      assert.ok(m.container.querySelector('.qp-token'), 'token prompt');
      await typeInto($<HTMLInputElement>(m.container, '.qp-token input.qp-other'), 'tok-r');
      await click($(m.container, '.qp-token button.qp-send'));
      reply = { surface: 'dashboard', sessionId: 'sess-1' };
      await click(send(m));
      const headers = dom.calls.filter(c => c.url === '/api/spawn').at(-1)?.init?.headers as Record<string, string>;
      assert.strictEqual(headers.Authorization, 'Bearer tok-r');
      await m.unmount();
      localStorage.clear();
    }));

    tally(await test('minimise leaves a one-line stub and takes the composer off; expanding brings the typed text back', async () => {
      serve();
      const m = await mount({ suggestion: 'ship it' });
      await typeInto(box(m), 'half a reply');
      await click(minimise(m));
      assert.ok(m.container.querySelector('textarea') === null, 'no composer in the stub');
      assert.strictEqual($(m.container, '.qpanel.min.resume .qp-badge').textContent, 'session ended');
      assert.strictEqual($(m.container, '.qpanel.min .qp-hint').textContent, 'tap to send a follow-up');
      assert.strictEqual(composer.at(-1), false);
      await click($(m.container, '.qp-minrow'));
      assert.strictEqual(box(m).value, 'half a reply');
      assert.strictEqual(composer.at(-1), true);
      await m.unmount();
    }));

    tally(await test('minimise is locked while a resume or a continue is out, so a refusal always has a panel to show in', async () => {
      let answer: (v: unknown) => void = () => {};
      serve(() => new Promise(r => { answer = r; }));
      const other = { accountUuid: 'acc-2', name: 'Second' } as ContinueOffer['targets'][number];
      const m = await mount({ continueOn: { copy: false, targets: [other] } });
      await typeInto(box(m), 'carry on');
      for (const [start, error] of [['.qp-actions .qp-send', '.qp-note'], ['.cont-go', '.cont-err']]) {
        assert.strictEqual(minimise(m).disabled, false, start);
        await click($(m.container, start));
        assert.strictEqual(minimise(m).disabled, true, `${start}: locked while out`);
        await act(async () => { answer(json({ error: 'no room' }, 409)); });
        await settle();
        assert.strictEqual(minimise(m).disabled, false, `${start}: free once answered`);
        assert.strictEqual($(m.container, error).textContent, 'no room');
      }
      await m.unmount();
    }));

    tally(await test('a dictated take is appended to the box', async () => {
      serve();
      const m = await mount();
      await typeInto(box(m), 'first');
      dom.onFetch(url => (url === '/api/transcribe' ? { text: 'second' } : json({}, 404)));
      const mic = $<HTMLButtonElement>(m.container, '.qp-actions .qp-mic');
      await click(mic);
      await click(mic);
      assert.strictEqual(box(m).value, 'first second');
      await m.unmount();
    }));
  } finally {
    if (savedRecorder) Object.defineProperty(g, 'MediaRecorder', savedRecorder);
    else delete g.MediaRecorder;
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit((await run()) > 0 ? 1 : 0);
