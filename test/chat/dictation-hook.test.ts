/** `useDictation` mounted in a browser with a stub microphone, a stub `MediaRecorder` and `/api/transcribe` answered by the fetch stub: what each 200
 * reply hands back (a non-string text, an empty one, a transcript), and the take stopping itself at the 120s cap and not a second before. */
import assert from 'node:assert';

import { act } from 'react';

import { installDom, renderHook, test, type Dom } from '../client-dom.js';

/** The fake recorder: `stop()` flushes one chunk and fires `onstop`, as a real one does on its way out. */
class FakeRecorder {
  static made: FakeRecorder[] = [];
  static isTypeSupported(): boolean { return false; }
  mimeType = '';
  stops = 0;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor() { FakeRecorder.made.push(this); }
  start(): void {}
  stop(): void {
    this.stops++;
    this.ondataavailable?.({ data: new Blob(['audio']) });
    this.onstop?.();
  }
}

export async function run(): Promise<number> {
  console.log('\n=== dictation hook ===\n');
  const dom: Dom = installDom();
  const g = globalThis as Record<string, unknown>;
  const savedRecorder = Object.getOwnPropertyDescriptor(g, 'MediaRecorder');
  g.MediaRecorder = FakeRecorder;
  const stream = { getTracks: () => [{ stop() {} }] };
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => stream } });
  const realNow = Date.now;
  const { useDictation } = await import('../../client/src/hooks/useDictation.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  /** Mount, record, stop with the tap, and let the upload's reply land. */
  async function take(reply: unknown): Promise<{ texts: string[]; error: string }> {
    const texts: string[] = [];
    dom.onFetch(() => reply);
    const h = await renderHook(() => useDictation(t => { texts.push(t); }), undefined);
    await act(async () => { h.result.current.toggle(); });
    assert.strictEqual(h.result.current.phase, 'recording');
    await act(async () => { h.result.current.toggle(); });
    await dom.tick();
    assert.strictEqual(dom.calls.at(-1)?.url, '/api/transcribe');
    const out = { texts, error: h.result.current.error };
    assert.strictEqual(h.result.current.phase, 'idle');
    await h.unmount();
    return out;
  }

  try {
    tally(await test('useDictation: a reply whose text is not a string is "transcription failed", an empty one "nothing heard", a transcript goes to onText', async () => {
      assert.deepStrictEqual(await take({ text: 5 }), { texts: [], error: 'transcription failed' });
      assert.deepStrictEqual(await take({}), { texts: [], error: 'transcription failed' });
      assert.deepStrictEqual(await take({ text: '' }), { texts: [], error: 'nothing heard' });
      assert.deepStrictEqual(await take({ text: 'hello there' }), { texts: ['hello there'], error: '' });
    }));

    tally(await test('useDictation: a take runs through 119s and stops itself at 120s, uploading what it heard', async () => {
      let now = 1_000_000;
      Date.now = () => now;
      dom.onFetch(() => ({ text: 'long one' }));
      const texts: string[] = [];
      const h = await renderHook(() => useDictation(t => { texts.push(t); }), undefined);
      await act(async () => { h.result.current.toggle(); });
      const rec = FakeRecorder.made.at(-1)!;

      now += 119_000;
      await dom.tick();
      assert.strictEqual(h.result.current.elapsed, 119);
      assert.strictEqual(h.result.current.phase, 'recording');
      assert.strictEqual(rec.stops, 0);

      now += 1_000;
      await dom.tick();
      assert.strictEqual(rec.stops, 1, 'the cap stopped the recorder');
      await dom.tick();
      assert.deepStrictEqual(texts, ['long one']);
      assert.strictEqual(h.result.current.phase, 'idle');
      assert.strictEqual(dom.intervals(), 0, 'the elapsed tick is gone with the take');
      await h.unmount();
    }));
    // #862: the server frees its one transcription slot when the client goes away, which an unmount inside the app did not do.
    tally(await test('useDictation: an unmount during the upload aborts the request, and a reply that comes all the same goes nowhere', async () => {
      let answer: (reply: unknown) => void = () => {};
      dom.onFetch(() => new Promise(resolve => { answer = resolve; }));
      const texts: string[] = [];
      const h = await renderHook(() => useDictation(t => { texts.push(t); }), undefined);
      await act(async () => { h.result.current.toggle(); });
      await act(async () => { h.result.current.toggle(); });
      assert.strictEqual(h.result.current.phase, 'transcribing');
      const signal = dom.calls.at(-1)?.init?.signal;
      assert.strictEqual(signal?.aborted, false);
      await h.unmount();
      assert.strictEqual(signal?.aborted, true, 'the upload still runs');
      answer({ text: 'too late' });
      await dom.tick();
      assert.deepStrictEqual(texts, []);
    }));

    tally(await test('useDictation: an upload that throws before it is sent gives the mic button back', async () => {
      const timeout = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout')!;
      const unheard: unknown[] = [];
      const hear = (e: unknown): void => { unheard.push(e); };
      process.on('unhandledRejection', hear);
      Object.defineProperty(AbortSignal, 'timeout', { configurable: true, value: undefined });
      try {
        const h = await renderHook(() => useDictation(() => {}), undefined);
        await act(async () => { h.result.current.toggle(); });
        await act(async () => { h.result.current.toggle(); });
        await new Promise(resolve => setImmediate(resolve));
        assert.strictEqual(unheard.length, 1, 'the upload did not throw');
        assert.strictEqual(h.result.current.phase, 'idle');
        await h.unmount();
      } finally {
        Object.defineProperty(AbortSignal, 'timeout', timeout);
        process.off('unhandledRejection', hear);
      }
    }));
  } finally {
    Date.now = realNow;
    if (savedRecorder) Object.defineProperty(g, 'MediaRecorder', savedRecorder);
    else delete g.MediaRecorder;
  }

  await dom.restore();
  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
