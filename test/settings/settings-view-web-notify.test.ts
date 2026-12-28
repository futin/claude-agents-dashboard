/** Settings › Local › Notify this browser in a browser with `Notification` stubbed: the warning under the switch after each way the prompt can end, and none
 * while it is still open. */
import assert from 'node:assert';

import { act, createElement } from 'react';

import { click, installDom, json, render, settle, test, type Dom } from '../client-dom.js';

const NEVER = 'This browser has not been allowed to show notifications';
const BLOCKED = 'Notifications are blocked for this site';

/** Stands in for the engine's `Notification`: `requestPermission()` stays open until the case answers it. */
class FakeNotification {
  static permission: NotificationPermission = 'default';
  static answer: ((p: NotificationPermission) => void) | null = null;
  static requestPermission(): Promise<NotificationPermission> {
    return new Promise(r => { FakeNotification.answer = p => { FakeNotification.permission = p; r(p); }; });
  }
}

export async function run(): Promise<number> {
  console.log('\n=== settings view: notify this browser ===\n');
  const dom: Dom = installDom();
  const g = globalThis as Record<string, unknown>;
  const saved = Object.getOwnPropertyDescriptor(g, 'Notification');
  g.Notification = FakeNotification;
  const { SettingsProvider } = await import('../../client/src/hooks/useSettings.js');
  const { default: SettingsView } = await import('../../client/src/components/settings/SettingsView.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  dom.onFetch(() => json({}, 404));

  const mount = (on: boolean, permission: NotificationPermission) => {
    FakeNotification.permission = permission;
    FakeNotification.answer = null;
    localStorage.setItem('dashboard.settings', JSON.stringify({ settingsTab: 'local', notifyBrowser: on }));
    return render(createElement(SettingsProvider, null, createElement(SettingsView)));
  };
  const seg = (root: ParentNode, label: string) => {
    const row = [...root.querySelectorAll('.set-row')].find(r => r.querySelector('.set-name')?.textContent === 'Notify this browser');
    const hit = [...(row?.querySelectorAll<HTMLButtonElement>('.set-seg button') ?? [])].find(b => b.textContent === label);
    if (!hit) throw new Error(`no ${label} button`);
    return hit;
  };
  const warns = (root: ParentNode) => [...root.querySelectorAll('.set-warn')].map(w => w.textContent ?? '').filter(t => t.includes(NEVER) || t.includes(BLOCKED));
  const answer = async (permission: NotificationPermission) => {
    assert.ok(FakeNotification.answer, 'the prompt was asked for');
    await act(async () => { FakeNotification.answer!(permission); });
    await settle();
  };

  try {
    tally(await test('switched on: nothing while the prompt is open; closed without an answer, the switch stays On over one warning that says so', async () => {
      const m = await mount(false, 'default');
      assert.deepStrictEqual(warns(m.container), [], 'off');
      await click(seg(m.container, 'On'));
      assert.deepStrictEqual(warns(m.container), [], 'the prompt is open');
      await answer('default');
      assert.strictEqual(warns(m.container).length, 1);
      assert.ok(warns(m.container)[0]!.includes(NEVER));
      assert.ok(seg(m.container, 'On').classList.contains('on'), 'the beep still works, so the switch stays On');
      await click(seg(m.container, 'Off'));
      assert.deepStrictEqual(warns(m.container), [], 'switched off');
      await m.unmount();
    }));

    tally(await test('switched on: denied draws the blocked warning, granted draws none', async () => {
      for (const [permission, want] of [['denied', BLOCKED], ['granted', null]] as const) {
        const m = await mount(false, 'default');
        await click(seg(m.container, 'On'));
        await answer(permission);
        const got = warns(m.container);
        assert.ok(want === null ? got.length === 0 : got.length === 1 && got[0]!.includes(want), `${permission}: ${JSON.stringify(got)}`);
        await m.unmount();
      }
    }));

    tally(await test('Settings left and opened again while the prompt is open: still nothing, then the warning its answer calls for', async () => {
      for (const [permission, want] of [['granted', null], ['default', NEVER], ['denied', BLOCKED]] as const) {
        const first = await mount(false, 'default');
        await click(seg(first.container, 'On'));
        await first.unmount();
        const again = await render(createElement(SettingsProvider, null, createElement(SettingsView)));
        assert.ok(seg(again.container, 'On').classList.contains('on'), 'the switch was stored On');
        assert.deepStrictEqual(warns(again.container), [], `the prompt is still open, ${permission} to come`);
        await answer(permission);
        const got = warns(again.container);
        assert.ok(want === null ? got.length === 0 : got.length === 1 && got[0]!.includes(want), `${permission}: ${JSON.stringify(got)}`);
        await again.unmount();
      }
    }));

    tally(await test('a page opened with the switch already on and the browser never allowed says so at once', async () => {
      const m = await mount(true, 'default');
      assert.strictEqual(warns(m.container).length, 1);
      assert.ok(warns(m.container)[0]!.includes(NEVER));
      await m.unmount();
    }));

    // Last on purpose: a prompt left open by a break here would be followed by every page mounted after it.
    tally(await test('a prompt the browser rejects stops the asking: nothing while it is open, then the blocked warning alone', async () => {
      const request = FakeNotification.requestPermission;
      const unhandled: unknown[] = [];
      const onUnhandled = (e: unknown) => { unhandled.push(e); };
      let reject: ((e: Error) => void) | null = null;
      FakeNotification.requestPermission = () => new Promise((_, r) => { reject = r; });
      process.on('unhandledRejection', onUnhandled);
      try {
        const m = await mount(false, 'default');
        await click(seg(m.container, 'On'));
        assert.ok(reject, 'the prompt was asked for');
        assert.deepStrictEqual(warns(m.container), [], 'the prompt is open');
        await act(async () => { reject!(new Error('no prompt here')); });
        await settle();
        const got = warns(m.container);
        await m.unmount();
        assert.deepStrictEqual(unhandled, [], 'no unhandled rejection');
        assert.ok(got.length === 1 && got[0]!.includes(BLOCKED), JSON.stringify(got));
      } finally {
        process.off('unhandledRejection', onUnhandled);
        FakeNotification.requestPermission = request;
      }
    }));
  } finally {
    if (saved) Object.defineProperty(g, 'Notification', saved);
    else delete g.Notification;
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
