/** `MicButton` mounted in a browser with a stub microphone and `MediaRecorder`: hidden without an engine, a labelled dead button off a secure context,
 * and the idle → recording → transcribing → idle round trip with its labels, disabled states and error note. */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { $, click, installDom, render, settle, test, type Dom } from '../client-dom.js';
import type { DictationState } from '../../client/src/hooks/useDictation.js';

/** The fake recorder: `stop()` flushes one chunk and fires `onstop`, as a real one does on its way out. */
class FakeRecorder {
  static isTypeSupported(): boolean { return false; }
  mimeType = '';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start(): void {}
  stop(): void {
    this.ondataavailable?.({ data: new Blob(['audio']) });
    this.onstop?.();
  }
}

export async function run(): Promise<number> {
  console.log('\n=== mic button component ===\n');
  const dom: Dom = installDom();
  const g = globalThis as Record<string, unknown>;
  const savedRecorder = Object.getOwnPropertyDescriptor(g, 'MediaRecorder');
  g.MediaRecorder = FakeRecorder;
  const stream = { getTracks: () => [{ stop() {} }] };
  let getUserMedia: () => Promise<unknown> = async () => stream;
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => getUserMedia() } });
  const setSecure = (v: boolean) => Object.defineProperty(window, 'isSecureContext', { configurable: true, value: v });
  const { default: Button } = await import('../../client/src/components/MicButton.js');
  const { useDictation } = await import('../../client/src/hooks/useDictation.js');
  /** What the take reported on each render. */
  const lives: boolean[] = [];
  /** Holds the take, as the owner of the text does. */
  function MicButton({ onText, disabled }: { onText: (text: string) => void; disabled?: boolean }) {
    const dictation = useDictation(onText);
    lives.push(dictation.live);
    return h(Button, { dictation, disabled });
  }
  const { resetTranscribeCache } = await import('../../client/src/hooks/useTranscribeAvailable.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  /** Answer `/api/health` with `transcribe`, and `/api/transcribe` from `transcribe`. */
  function serve(transcribe: boolean, onTranscribe: () => unknown = () => ({ text: 'hello' })) {
    resetTranscribeCache();
    dom.onFetch(url => (url === '/api/health' ? { transcribe } : onTranscribe()));
  }

  try {
    tally(await test('no engine installed: renders nothing at all', async () => {
      setSecure(true);
      serve(false);
      const m = await render(h(MicButton, { onText: () => {} }));
      assert.strictEqual(m.container.innerHTML, '');
      assert.deepStrictEqual(dom.calls.map(c => c.url), ['/api/health']);
      await m.unmount();
    }));

    tally(await test('engine installed but no secure context: a disabled, labelled "https only" button', async () => {
      setSecure(false);
      serve(true);
      const m = await render(h(MicButton, { onText: () => {} }));
      const b = $<HTMLButtonElement>(m.container, 'button.qp-mic');
      assert.deepStrictEqual([b.disabled, b.textContent, b.title], [true, '🎙 https only', 'needs HTTPS — run `pnpm tunnel`']);
      await m.unmount();
    }));

    tally(await test('idle: the mic glyph, unpressed, labelled to record; the disabled prop disables it', async () => {
      setSecure(true);
      serve(true);
      const m = await render(h(MicButton, { onText: () => {} }));
      const b = $<HTMLButtonElement>(m.container, 'button.qp-mic');
      assert.deepStrictEqual([b.className, b.textContent, b.getAttribute('aria-pressed'), b.getAttribute('aria-label'), b.disabled],
        ['qp-mic', '🎙', 'false', 'record a spoken reply', false]);
      assert.ok(m.container.querySelector('.qp-note') === null, 'unexpected .qp-note');
      await m.rerender(h(MicButton, { onText: () => {}, disabled: true }));
      assert.strictEqual($<HTMLButtonElement>(m.container, 'button.qp-mic').disabled, true);
      await m.unmount();
    }));

    tally(await test('a tap records (elapsed clock, .rec, pressed, "stop recording"); a second tap transcribes ("…", disabled) and hands the text over', async () => {
      setSecure(true);
      let answer!: (v: unknown) => void;
      serve(true, () => new Promise(r => { answer = r; }));
      const texts: string[] = [];
      const m = await render(h(MicButton, { onText: t => { texts.push(t); } }));
      await click($(m.container, 'button.qp-mic'));
      let b = $<HTMLButtonElement>(m.container, 'button.qp-mic');
      assert.deepStrictEqual([b.className, b.textContent, b.getAttribute('aria-pressed'), b.getAttribute('aria-label'), b.disabled],
        ['qp-mic rec', '0:00', 'true', 'stop recording', false]);
      await click(b);
      b = $<HTMLButtonElement>(m.container, 'button.qp-mic');
      assert.deepStrictEqual([b.className, b.textContent, b.disabled], ['qp-mic', '…', true]);
      answer({ text: 'spoken words' });
      await settle();
      b = $<HTMLButtonElement>(m.container, 'button.qp-mic');
      assert.deepStrictEqual([b.textContent, b.disabled], ['🎙', false]);
      assert.deepStrictEqual(texts, ['spoken words']);
      await m.unmount();
    }));

    tally(await test('while the mic permission is pending the button is disabled', async () => {
      setSecure(true);
      serve(true);
      let grant!: (v: unknown) => void;
      getUserMedia = () => new Promise(r => { grant = r; });
      try {
        const m = await render(h(MicButton, { onText: () => {} }));
        await click($(m.container, 'button.qp-mic'));
        const b = $<HTMLButtonElement>(m.container, 'button.qp-mic');
        assert.deepStrictEqual([b.textContent, b.disabled], ['🎙', true]);
        grant(stream);
        await settle();
        assert.strictEqual($(m.container, 'button.qp-mic').className, 'qp-mic rec');
        await m.unmount();
      } finally {
        getUserMedia = async () => stream;
      }
    }));

    tally(await test('live: off through the permission prompt, on from recording until the transcript is in, with no gap between', async () => {
      setSecure(true);
      let answer!: (v: unknown) => void;
      serve(true, () => new Promise(r => { answer = r; }));
      let grant!: (v: unknown) => void;
      getUserMedia = () => new Promise(r => { grant = r; });
      try {
        lives.length = 0;
        const m = await render(h(MicButton, { onText: () => {} }));
        await click($(m.container, 'button.qp-mic'));
        assert.ok(!lives.includes(true), 'the prompt is up');
        grant(stream);
        await settle();
        assert.strictEqual(lives.at(-1), true, 'recording');
        const from = lives.length;
        await click($(m.container, 'button.qp-mic'));
        assert.ok(lives.length > from && !lives.slice(from).includes(false), 'no gap between recording and transcribing');
        answer({ text: 'spoken words' });
        await settle();
        assert.strictEqual(lives.at(-1), false, 'the text is in');
        await m.unmount();
      } finally {
        getUserMedia = async () => stream;
      }
    }));

    tally(await test('a take that is on shows its stop button before the button has its own answer about the engine; an idle one waits for it', async () => {
      setSecure(true);
      resetTranscribeCache();
      dom.onFetch(() => new Promise(() => {}));
      const take = (over: Partial<DictationState>): DictationState =>
        ({ phase: 'idle', live: false, elapsed: 0, error: '', toggle: () => {}, clearError: () => {}, ...over });
      const m = await render(h(Button, { dictation: take({ phase: 'recording', live: true, elapsed: 7 }) }));
      assert.deepStrictEqual([$(m.container, 'button.qp-mic').className, $(m.container, 'button.qp-mic').textContent], ['qp-mic rec', '0:07']);
      await m.rerender(h(Button, { dictation: take({}) }));
      assert.strictEqual(m.container.innerHTML, '');
      await m.unmount();
    }));

    tally(await test('a refused microphone shows the error note beside the button', async () => {
      setSecure(true);
      serve(true);
      getUserMedia = async () => { throw Object.assign(new Error('denied'), { name: 'NotAllowedError' }); };
      try {
        const m = await render(h(MicButton, { onText: () => {} }));
        await click($(m.container, 'button.qp-mic'));
        assert.strictEqual($(m.container, '.qp-note').textContent, 'mic blocked — allow it in browser + OS settings');
        assert.strictEqual($<HTMLButtonElement>(m.container, 'button.qp-mic').disabled, false);
        await m.unmount();
      } finally {
        getUserMedia = async () => stream;
      }
    }));
  } finally {
    resetTranscribeCache();
    if (savedRecorder) Object.defineProperty(g, 'MediaRecorder', savedRecorder);
    else delete g.MediaRecorder;
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
