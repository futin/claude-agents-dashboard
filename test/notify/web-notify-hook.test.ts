/**
 * `useWebNotify` mounted in a browser under `SettingsProvider`, one `rerender` per poll, with `Notification` and `AudioContext` stubbed so every banner
 * built and every beep played is counted: the first snapshot only seeds, one beep per batch, the permission and a throwing constructor never cost the
 * beep, the switch cannot replay a backlog, the #596 ledger survives a missing payload, and the theme-painted icon and the audio unlock.
 */
import assert from 'node:assert';

import { act, createElement as h, type ReactNode } from 'react';

import { installDom, renderHook, settle, test, type Dom } from '../client-dom.js';
import type { Session } from '../../shared/types.js';

/** Minimal Session; only the id, the label, the surface and the hold flags carry meaning here. */
function sess(id: string, p: Partial<Session> = {}): Session {
  return {
    id, project: 'proj', projectPath: null, repo: null, sessionName: p.sessionName ?? `name-${id}`, gitBranch: null, model: 'claude-opus-4-8',
    effort: null, tokens: 0, contextWindow: 200_000, contextPct: 0, status: 'idle', surface: p.surface ?? 'dashboard',
    remoteQuestion: p.remoteQuestion ?? false, remotePlan: p.remotePlan ?? false, remoteReply: p.remoteReply ?? false, permissionWait: false,
    activity: null, lastTimestamp: null, updatedMs: 1_700_000_000_000, version: null, kaizenLesson: null, tasks: null, taskPlan: null
  };
}
const asked = (id: string, p: Partial<Session> = {}) => sess(id, { remoteQuestion: true, ...p });

interface Banner { title: string; options: NotificationOptions }

/** Stands in for the engine's `Notification`: records each banner, or throws as some engines do outside a service worker. */
class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static throwOnBuild = false;
  static built: Banner[] = [];
  constructor(title: string, options: NotificationOptions) {
    if (FakeNotification.throwOnBuild) throw new Error('no service worker');
    FakeNotification.built.push({ title, options });
  }
}

/** Stands in for `AudioContext`; the hook keeps one for the module's lifetime, so the suite keeps the one it gets and counts oscillator starts. */
class FakeAudioContext {
  static instance: FakeAudioContext | null = null;
  static starts = 0;
  state: AudioContextState = 'running';
  resumeRejects = false;
  /** Held: `resume()` stays pending, as it does without user activation, until `release()` opens the audio and settles every one of them. */
  held: (() => void)[] | null = null;
  currentTime = 0;
  destination = {};
  constructor() { FakeAudioContext.instance = this; }
  createOscillator() {
    return { frequency: { value: 0 }, type: 'sine', connect: (n: unknown) => n, start: () => { FakeAudioContext.starts++; }, stop: () => {} };
  }
  createGain() {
    return { gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} }, connect: (n: unknown) => n };
  }
  async resume(): Promise<void> {
    if (this.resumeRejects) throw new Error('no activation');
    if (this.held) { await new Promise<void>(r => { this.held!.push(r); }); return; }
    this.state = 'running';
  }
  release(): void {
    const waiting = this.held ?? [];
    this.held = null;
    this.state = 'running';
    for (const settleOne of waiting) settleOne();
  }
}

export async function run(): Promise<number> {
  console.log('\n=== useWebNotify hook ===\n');
  const dom: Dom = installDom();
  const g = globalThis as Record<string, unknown>;
  const savedNotification = Object.getOwnPropertyDescriptor(g, 'Notification');
  g.Notification = FakeNotification;
  const w = dom.window as unknown as Record<string, unknown>;
  w.AudioContext = FakeAudioContext;
  localStorage.setItem('dashboard.settings', JSON.stringify({ notifyBrowser: true }));

  const { useWebNotify, notifyIcon, unlockAudio } = await import('../../client/src/hooks/useWebNotify.js');
  const { SettingsProvider, useSettings } = await import('../../client/src/hooks/useSettings.js');
  const { notifyBody } = await import('../../client/src/lib/webNotify.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  const reset = () => {
    FakeNotification.built.length = 0;
    FakeNotification.permission = 'granted';
    FakeNotification.throwOnBuild = false;
    FakeAudioContext.starts = 0;
  };
  const banners = () => FakeNotification.built.length;
  const beeps = () => FakeAudioContext.starts / 2;
  const counts = () => [banners(), beeps()];
  const mount = async (first: Session[] | null) => {
    reset();
    return renderHook((s: Session[] | null) => { useWebNotify(s); return useSettings(); }, first,
      (children: ReactNode) => h(SettingsProvider, { children }));
  };

  try {
    tally(await test('the first snapshot only seeds the baseline: a session already waiting builds no banner and plays no beep', async () => {
      const r = await mount([asked('n1-a')]);
      assert.deepStrictEqual(counts(), [0, 0]);
      await r.unmount();
    }));

    tally(await test('two new holds in one poll build two banners and play one beep; the same payload again adds nothing', async () => {
      const r = await mount([sess('n2-a'), sess('n2-b')]);
      await r.rerender([asked('n2-a'), sess('n2-b', { remoteReply: true })]);
      assert.deepStrictEqual(counts(), [2, 1]);
      const [a, b] = FakeNotification.built;
      assert.strictEqual(a!.title, 'Claude Sessions');
      assert.strictEqual(a!.options.tag, 'n2-a');
      assert.strictEqual(a!.options.silent, true);
      assert.strictEqual(a!.options.body, notifyBody({ id: 'n2-a', label: 'name-n2-a', kind: 'question' }));
      assert.strictEqual(b!.title, 'Claude Sessions');
      assert.strictEqual(b!.options.tag, 'n2-b');
      assert.strictEqual(b!.options.silent, true);
      assert.strictEqual(b!.options.body, notifyBody({ id: 'n2-b', label: 'name-n2-b', kind: 'reply' }));

      await r.rerender([asked('n2-a'), sess('n2-b', { remoteReply: true })]);
      assert.deepStrictEqual(counts(), [2, 1]);
      await r.unmount();
    }));

    tally(await test('permission default, then denied: a new hold builds no banner but still beeps once', async () => {
      for (const permission of ['default', 'denied'] as const) {
        const r = await mount([sess(`n3-${permission}`)]);
        FakeNotification.permission = permission;
        await r.rerender([asked(`n3-${permission}`)]);
        assert.deepStrictEqual(counts(), [0, 1], permission);
        await r.unmount();
      }
    }));

    tally(await test('a Notification constructor that throws still lets the beep play, and nothing escapes the hook', async () => {
      const r = await mount([sess('n4-a')]);
      FakeNotification.throwOnBuild = true;
      await r.rerender([asked('n4-a')]);
      assert.deepStrictEqual(counts(), [0, 1]);
      await r.unmount();
    }));

    tally(await test('an answer to another question (a picked account, a project filter) only seeds: its old holds are not news, the next new one is', async () => {
      reset();
      const r = await renderHook(({ s, asks }: { s: Session[]; asks: string }) => useWebNotify(s, asks), { s: [sess('q1-a')], asks: '?limit=5' },
        (children: ReactNode) => h(SettingsProvider, { children }));
      await r.rerender({ s: [asked('q1-b'), sess('q1-c', { remoteReply: true }), sess('q1-d')], asks: '?limit=5&account=acct-2' });
      assert.deepStrictEqual(counts(), [0, 0], 'the switch itself');
      await r.rerender({ s: [asked('q1-b'), sess('q1-c', { remoteReply: true }), asked('q1-d')], asks: '?limit=5&account=acct-2' });
      assert.deepStrictEqual(counts(), [1, 1], 'a hold that begins after it');
      assert.strictEqual(FakeNotification.built[0]!.options.tag, 'q1-d');
      await r.unmount();
    }));

    // The switch comes on more than the 60 s dedupe window after the poll that last saw the hold, so the ledger has let it go and only the baseline the
    // off polls kept advancing stands between that hold and a replay.
    tally(await test('a hold that appears while the switch is off is not replayed when it comes on; a later new hold is announced', async () => {
      const realNow = Date.now;
      let now = 1_000_000_000_000;
      Date.now = () => now;
      try {
        const r = await mount([sess('n5-a'), sess('n5-b')]);
        await act(async () => { r.result.current.update({ notifyBrowser: false }); });
        await r.rerender([asked('n5-a'), sess('n5-b')]);
        now += 61_000;
        await act(async () => { r.result.current.update({ notifyBrowser: true }); });
        await r.rerender([asked('n5-a'), sess('n5-b')]);
        assert.deepStrictEqual(counts(), [0, 0]);

        await r.rerender([asked('n5-a'), asked('n5-b')]);
        assert.deepStrictEqual(counts(), [1, 1]);
        assert.strictEqual(FakeNotification.built[0]!.options.tag, 'n5-b');
        await r.unmount();
      } finally {
        Date.now = realNow;
      }
    }));

    tally(await test('#596: a hold missing from one payload is not announced again on its return; leaving the hold and re-entering it is', async () => {
      const realNow = Date.now;
      let now = 1_000_000_000_000;
      Date.now = () => now;
      try {
        const r = await mount([sess('n6-a')]);
        await r.rerender([asked('n6-a')]);
        assert.deepStrictEqual(counts(), [1, 1], 'announced at t0');
        for (const at of [30, 60, 90]) {
          now = 1_000_000_000_000 + at * 1000;
          await r.rerender([asked('n6-a')]);
        }
        now = 1_000_000_093_000;
        await r.rerender([]);
        now = 1_000_000_096_000;
        await r.rerender([asked('n6-a')]);
        assert.deepStrictEqual(counts(), [1, 1], 'back after one missing payload: still the one announcement');

        now = 1_000_000_099_000;
        await r.rerender([sess('n6-a')]);
        now = 1_000_000_102_000;
        await r.rerender([asked('n6-a')]);
        assert.deepStrictEqual(counts(), [2, 2], 'present without the hold, then waiting again: news');
        await r.unmount();
      } finally {
        Date.now = realNow;
      }
    }));

    tally(await test('a session that is not on the dashboard surface builds no banner and plays no beep for its hold', async () => {
      const r = await mount([sess('n7-a', { surface: 'local' })]);
      await r.rerender([asked('n7-a', { surface: 'local' })]);
      assert.deepStrictEqual(counts(), [0, 0]);
      await r.unmount();
    }));

    tally(await test('notifyIcon: undefined without the theme tokens; paints --cyan with ▸ once per colour; a plan banner carries the URL', async () => {
      const root = document.documentElement;
      assert.strictEqual(notifyIcon('plan'), undefined);

      const proto = (dom.window as unknown as { HTMLCanvasElement: { prototype: Record<string, unknown> } }).HTMLCanvasElement.prototype;
      const savedGetContext = proto.getContext;
      const savedToDataURL = proto.toDataURL;
      const fills: string[] = [];
      const glyphs: string[] = [];
      const ctx = {
        set fillStyle(v: string) { fills.push(v); },
        get fillStyle() { return fills.at(-1) ?? ''; },
        font: '', textAlign: '', textBaseline: '',
        beginPath: () => {}, arc: () => {}, fill: () => {}, fillText: (text: string) => { glyphs.push(text); }
      };
      proto.getContext = () => ctx;
      proto.toDataURL = () => 'data:image/png;base64,ICON';
      try {
        root.style.setProperty('--cyan', 'rgb(1, 2, 3)');
        root.style.setProperty('--on-accent', 'rgb(250, 250, 250)');
        assert.strictEqual(notifyIcon('plan'), 'data:image/png;base64,ICON');
        assert.deepStrictEqual(fills, ['rgb(1, 2, 3)', 'rgb(250, 250, 250)']);
        assert.deepStrictEqual(glyphs, ['▸']);

        assert.strictEqual(notifyIcon('plan'), 'data:image/png;base64,ICON');
        assert.strictEqual(glyphs.length, 1, 'a repeat is served from the cache');

        root.style.setProperty('--cyan', 'rgb(4, 5, 6)');
        notifyIcon('plan');
        assert.strictEqual(glyphs.length, 2, 'a theme change repaints');
        assert.strictEqual(fills.at(-2), 'rgb(4, 5, 6)');

        const r = await mount([sess('n8-a')]);
        await r.rerender([sess('n8-a', { remotePlan: true })]);
        assert.strictEqual(banners(), 1);
        assert.strictEqual(FakeNotification.built[0]!.options.icon, 'data:image/png;base64,ICON');
        await r.unmount();
      } finally {
        proto.getContext = savedGetContext;
        proto.toDataURL = savedToDataURL;
        root.style.removeProperty('--cyan');
        root.style.removeProperty('--on-accent');
      }
    }));

    tally(await test('unlockAudio: running when the context runs or resumes, blocked when resume() rejects and the context stays suspended', async () => {
      assert.strictEqual(await unlockAudio(), 'running');
      const audio = FakeAudioContext.instance;
      assert.ok(audio, 'the module built its one context through the stub');
      try {
        audio.state = 'suspended';
        assert.strictEqual(await unlockAudio(), 'running');
        assert.strictEqual(audio.state, 'running');
        audio.state = 'suspended';
        audio.resumeRejects = true;
        assert.strictEqual(await unlockAudio(), 'blocked');
        assert.strictEqual(audio.state, 'suspended');
      } finally {
        audio.state = 'running';
        audio.resumeRejects = false;
      }
    }));

    /** Run `fn` with the module's one audio context suspended and `Date.now` in the test's hands; both are put back after. */
    const suspended = async (fn: (audio: FakeAudioContext, at: (ms: number) => void) => Promise<void>) => {
      await unlockAudio();
      const audio = FakeAudioContext.instance;
      assert.ok(audio, 'the module built its one context through the stub');
      const realNow = Date.now;
      let now = 1_000_000_000_000;
      Date.now = () => now;
      audio.state = 'suspended';
      audio.held = [];
      try { await fn(audio, ms => { now = 1_000_000_000_000 + ms; }); }
      finally { Date.now = realNow; audio.held = null; audio.state = 'running'; audio.resumeRejects = false; }
    };

    tally(await test('8 holds while the audio is suspended, the last 10 s before it opens: no tone plays for them, and the next hold beeps once', async () => {
      await suspended(async (audio, at) => {
        const ids = Array.from({ length: 9 }, (_, i) => `s1-${i}`);
        const r = await mount(ids.map(id => sess(id)));
        for (let n = 1; n <= 8; n++) {
          at(n * 60_000);
          await r.rerender(ids.map((id, i) => (i < n ? asked(id) : sess(id))));
        }
        assert.deepStrictEqual(counts(), [8, 0], 'eight banners, nothing audible yet');
        assert.strictEqual(audio.held?.length, 8, 'eight resumes are waiting');
        at(8 * 60_000 + 10_000);
        audio.release();
        await settle();
        assert.strictEqual(beeps(), 0, 'opening the audio plays none of them');
        await r.rerender(ids.map(id => asked(id)));
        assert.strictEqual(beeps(), 1);
        await r.unmount();
      });
    }));

    tally(await test('two holds 500 ms apart while the audio is suspended, opened right after the second: exactly one beep', async () => {
      await suspended(async (audio, at) => {
        const r = await mount([sess('s2-a'), sess('s2-b')]);
        await r.rerender([asked('s2-a'), sess('s2-b')]);
        at(500);
        await r.rerender([asked('s2-a'), asked('s2-b')]);
        audio.release();
        await settle();
        assert.strictEqual(beeps(), 1);
        await r.unmount();
      });
    }));

    tally(await test('a waiting beep plays when the audio opens 2 s after it and not a moment later', async () => {
      for (const [ms, want] of [[2_000, 1], [2_001, 0]] as const) {
        await suspended(async (audio, at) => {
          const r = await mount([sess(`s3-${ms}`)]);
          await r.rerender([asked(`s3-${ms}`)]);
          at(ms);
          audio.release();
          await settle();
          assert.strictEqual(beeps(), want, `${ms} ms`);
          await r.unmount();
        });
      }
    }));

    tally(await test('resume() rejecting on a hold plays no beep and nothing is thrown', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (e: unknown) => { unhandled.push(e); };
      process.on('unhandledRejection', onUnhandled);
      try {
        await suspended(async audio => {
          audio.resumeRejects = true;
          const r = await mount([sess('s4-a')]);
          await r.rerender([asked('s4-a')]);
          await settle();
          assert.deepStrictEqual(counts(), [1, 0]);
          await r.unmount();
        });
        assert.deepStrictEqual(unhandled, []);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    }));
  } finally {
    delete w.AudioContext;
    if (savedNotification) Object.defineProperty(g, 'Notification', savedNotification);
    else delete g.Notification;
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
