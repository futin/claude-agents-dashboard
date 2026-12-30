/** `HeaderAccount` mounted in a browser: when the chip draws at all, the profile chip and its meters, the signed-out / expired chip and its remedy, the
 * popover's identity, gauges, time strip and footer jumps, and the two ways it dismisses. */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { $, click, installDom, render, test, type Dom } from '../client-dom.js';
import type { AccountProfile, AccountResponse, RateLimit } from '../../shared/types.js';
import type { Section } from '../../client/src/lib/sections.js';

const PROFILE: AccountProfile = { name: 'ann lee', email: 'ann@example.com', organization: 'Acme', plan: 'Max 5×', seat: 'Team tier 1', extraUsage: true };
const BARE: AccountProfile = { name: '', email: '', organization: '', plan: '', seat: '', extraUsage: false };
const rl = (utilization: number | null, extra: Partial<RateLimit> = {}): RateLimit => ({ utilization, resetsAt: null, ...extra });
const NOW = Date.parse('2026-12-14T10:00:00Z');
const iso = (fromNowMs: number) => new Date(NOW + fromNowMs).toISOString();
const H = 3_600_000;

// Elements are compared as booleans, never handed to `strictEqual`: inspecting a happy-dom node on a failing assert hangs the case.
export async function run(): Promise<number> {
  console.log('\n=== header account component ===\n');
  const dom: Dom = installDom();
  const { HeaderAccount } = await import('../../client/src/components/HeaderAccount.js');
  // A frozen clock: a strip's reset, walls and now tick are placed relative to each other, so one millisecond between two clock reads moves a tick.
  const realNow = Date.now;
  Date.now = () => NOW;
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const mount = (account: AccountResponse | null, went: Section[] = []) => render(h(HeaderAccount, { account, onGo: s => went.push(s) }));
  const texts = (root: ParentNode, sel: string) => [...root.querySelectorAll(sel)].map(e => e.textContent);

  try {
    tally(await test('draws nothing on a cold poll, nor for `unavailable` with no profile and no readings', async () => {
      const cold = await mount(null);
      assert.strictEqual(cold.container.innerHTML, '');
      await cold.unmount();
      const empty = await mount({ profile: null, usageStatus: 'unavailable', usage: { fiveHour: rl(null), sevenDay: rl(null) } });
      assert.strictEqual(empty.container.innerHTML, '');
      await empty.unmount();
    }));

    tally(await test('profile chip: the initial, the name, no meters without readings; the label names the account', async () => {
      const m = await mount({ profile: PROFILE, usageStatus: 'unavailable' });
      const chip = $(m.container, 'button.acct');
      assert.deepStrictEqual([chip.className, chip.getAttribute('aria-label'), chip.getAttribute('aria-expanded'), chip.getAttribute('aria-haspopup')],
        ['acct', 'Account, ann lee', 'false', 'dialog']);
      assert.strictEqual($(chip, '.av').textContent, 'A');
      assert.strictEqual($(chip, '.nm').textContent, 'ann lee');
      assert.ok(chip.querySelector('.meters') === null && chip.querySelector('.ring') === null);
      assert.ok(chip.querySelector('svg.cv') !== null, 'the caret');
      await m.unmount();
    }));

    tally(await test('the initial falls back to the email, then to a dot; a nameless chip is just "Account"', async () => {
      const byMail = await mount({ profile: { ...BARE, email: 'zed@x.io' } });
      assert.strictEqual($(byMail.container, '.acct .av').textContent, 'Z');
      assert.strictEqual($(byMail.container, '.acct').getAttribute('aria-label'), 'Account');
      assert.ok(byMail.container.querySelector('.acct .nm') === null);
      await byMail.unmount();
      const none = await mount({ profile: BARE });
      assert.strictEqual($(none.container, '.acct .av').textContent, '•');
      await none.unmount();
    }));

    tally(await test('meters: one per reading, rounded and held to 0–100, coloured by level; a null reading draws no meter', async () => {
      const m = await mount({ profile: null, usageStatus: 'ok', usage: { fiveHour: rl(150), sevenDay: rl(64.6) } });
      assert.deepStrictEqual(texts(m.container, '.meters .mtop'), ['5H100%', 'WK65%']);
      const fills = [...m.container.querySelectorAll<HTMLElement>('.meters .mini i')];
      assert.deepStrictEqual(fills.map(i => [i.className, i.style.width]), [['high', '100%'], ['mid', '65%']]);
      assert.strictEqual($(m.container, '.acct .av').textContent, '•', 'no profile: the dot');
      await m.unmount();
      const one = await mount({ profile: null, usageStatus: 'ok', usage: { fiveHour: rl(-4), sevenDay: rl(null) } });
      assert.deepStrictEqual(texts(one.container, '.meters .mtop'), ['5H0%']);
      assert.strictEqual($(one.container, '.meters .mini i').className, '');
      await one.unmount();
    }));

    tally(await test('the popover: identity with every tier tag, the gauges, and the footer jumps that close it', async () => {
      const went: Section[] = [];
      const m = await mount({ profile: PROFILE, usageStatus: 'ok', usage: { fiveHour: rl(20), sevenDay: rl(95) } }, went);
      const chip = $(m.container, 'button.acct');
      assert.ok(m.container.querySelector('.acct-pop') === null);
      await click(chip);
      assert.strictEqual(chip.getAttribute('aria-expanded'), 'true');
      const pop = $(m.container, '.acct-pop');
      assert.deepStrictEqual([pop.getAttribute('role'), pop.getAttribute('aria-label')], ['dialog', 'Account']);
      assert.strictEqual($(pop, '.acct-id .av').textContent, 'A');
      assert.deepStrictEqual([$(pop, '.who3 .n').textContent, $(pop, '.who3 .e').textContent], ['ann lee', 'ann@example.com']);
      assert.deepStrictEqual(texts(pop, '.acct-tags span'), ['Max 5×', 'Acme', 'Team tier 1', 'Extra usage']);
      assert.strictEqual($(pop, '.acct-tags .on').textContent, 'Max 5×');
      assert.deepStrictEqual(texts(pop, '.u-name'), ['5h:20%', 'Week:95%']);
      assert.deepStrictEqual([...pop.querySelectorAll('.u-pct')].map(e => e.className), ['u-pct', 'u-pct high']);
      assert.deepStrictEqual([...pop.querySelectorAll<HTMLElement>('.u-fill')].map(e => [e.className, e.style.width]), [['u-fill', '20%'], ['u-fill high', '95%']]);
      assert.ok(pop.querySelector('.u-reset') === null && pop.querySelector('.u-time') === null, 'no reset time: no reset line, no strip');
      const [usage, settings] = [...pop.querySelectorAll<HTMLElement>('.acct-foot button')];
      assert.deepStrictEqual([usage.textContent, settings.textContent], ['Usage detail', 'Settings']);
      await click(usage);
      assert.deepStrictEqual(went, ['usage']);
      assert.ok(m.container.querySelector('.acct-pop') === null);
      await click(chip);
      await click($(m.container, '.acct-foot button:last-child'));
      assert.deepStrictEqual(went, ['usage', 'settings']);
      assert.ok(m.container.querySelector('.acct-pop') === null);
      await m.unmount();
    }));

    tally(await test('a profile with only a name shows no email and no tags; no profile and no readings shows only the footer', async () => {
      const m = await mount({ profile: { ...BARE, name: 'Bo' } });
      await click($(m.container, 'button.acct'));
      assert.ok(m.container.querySelector('.who3 .e') === null);
      assert.deepStrictEqual(texts(m.container, '.acct-tags span'), []);
      assert.ok(m.container.querySelector('.usage') === null);
      await m.unmount();
      const mailOnly = await mount({ profile: { ...BARE, email: 'e@x.io' } });
      await click($(mailOnly.container, 'button.acct'));
      assert.ok(mailOnly.container.querySelector('.who3 .n') === null);
      await mailOnly.unmount();
      const anon = await mount({ profile: null, usageStatus: 'ok', usage: { fiveHour: rl(5), sevenDay: rl(null) } });
      await click($(anon.container, 'button.acct'));
      assert.ok(anon.container.querySelector('.acct-id') === null);
      assert.strictEqual(anon.container.querySelectorAll('.u').length, 1);
      await anon.unmount();
    }));

    tally(await test('the chip toggles the popover; Escape and a press outside dismiss it, a press inside does not', async () => {
      const m = await mount({ profile: PROFILE });
      const chip = $(m.container, 'button.acct');
      await click(chip);
      await click(chip);
      assert.ok(m.container.querySelector('.acct-pop') === null, 'second click shuts it');
      await click(chip);
      await act(async () => { $(m.container, '.acct-pop').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); });
      assert.ok(m.container.querySelector('.acct-pop') !== null, 'inside press keeps it');
      await act(async () => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); });
      assert.ok(m.container.querySelector('.acct-pop') === null, 'outside press closes it');
      await click(chip);
      await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' })); });
      assert.ok(m.container.querySelector('.acct-pop') !== null);
      await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
      assert.ok(m.container.querySelector('.acct-pop') === null);
      assert.strictEqual(chip.getAttribute('aria-expanded'), 'false');
      await m.unmount();
    }));

    tally(await test('signed out: the ring chip with its warning dot, and a popover naming the state, with the way to Settings', async () => {
      const went: Section[] = [];
      const m = await mount({ profile: PROFILE, usageStatus: 'signed-out', usage: { fiveHour: rl(50), sevenDay: rl(50) } }, went);
      const chip = $(m.container, 'button.acct');
      assert.deepStrictEqual([chip.className, chip.getAttribute('aria-label')], ['acct out', 'Signed out']);
      assert.strictEqual($(chip, '.ring').className, 'ring');
      assert.strictEqual($(chip, '.nm').textContent, 'Signed out');
      assert.ok(chip.querySelector('.dotwarn') !== null && chip.querySelector('.meters') === null && chip.querySelector('.av') === null);
      await click(chip);
      const pop = $(m.container, '.acct-pop');
      assert.strictEqual($(pop, '.out-head .ring').className, 'ring lg');
      assert.strictEqual($(pop, '.out-head .n').textContent, 'Not signed in');
      assert.ok($(pop, '.out-body').textContent!.length > 0);
      assert.strictEqual($(pop, '.out-note').textContent, 'Sign in again under Settings › Shared › Accounts.');
      assert.ok(pop.querySelector('.acct-id') === null);
      const buttons = [...pop.querySelectorAll<HTMLElement>('.acct-foot button')];
      assert.deepStrictEqual(buttons.map(b => b.textContent), ['Settings']);
      await click(buttons[0]);
      assert.deepStrictEqual(went, ['settings']);
      assert.ok(m.container.querySelector('.acct-pop') === null, 'closed by the jump');
      await m.unmount();
    }));

    tally(await test('token expired draws even with no profile, and has no command', async () => {
      const m = await mount({ profile: null, usageStatus: 'token-expired' });
      assert.strictEqual($(m.container, '.acct.out .nm').textContent, 'Token expired');
      await click($(m.container, 'button.acct'));
      assert.strictEqual($(m.container, '.out-head .n').textContent, 'Token expired');
      assert.ok(m.container.querySelector('.cmd') === null);
      await m.unmount();
    }));

    tally(await test('time strip, no pace yet: reset line without a rate, the now tick, no wall and no verdict', async () => {
      const m = await mount({ profile: null, usageStatus: 'ok', usage: { fiveHour: rl(30, { resetsAt: iso(2.5 * H) }), sevenDay: rl(null) } });
      await click($(m.container, 'button.acct'));
      assert.ok(/^resets \S/.test($(m.container, '.u-reset').textContent!), $(m.container, '.u-reset').textContent!);
      assert.strictEqual($<HTMLElement>(m.container, '.u-tick.now').style.left, '50%');
      assert.strictEqual($<HTMLElement>(m.container, '.u-time-fill').style.width, '50%');
      assert.ok(m.container.querySelector('.u-tick.wall') === null && m.container.querySelector('.u-tick.wall-pessimistic') === null);
      assert.ok(m.container.querySelector('.u-band') === null && m.container.querySelector('.u-verdict') === null);
      assert.strictEqual(m.container.querySelectorAll('.u-time-labels span').length, 1, 'only the window start');
      await m.unmount();
    }));

    tally(await test('time strip, a wall before reset: rate in the reset line, both ticks, the band while confidence is thin, the wall verdict', async () => {
      const usage = {
        fiveHour: rl(70, { resetsAt: iso(2.5 * H), ratePerHour: 12, projectedExhaustAt: iso(1 * H), pessimisticExhaustAt: iso(0.5 * H), forecastConfidence: 'thin' as const }),
        sevenDay: rl(null)
      };
      const m = await mount({ profile: null, usageStatus: 'ok', usage });
      await click($(m.container, 'button.acct'));
      assert.ok($(m.container, '.u-reset').textContent!.startsWith('12%/h · resets '));
      assert.strictEqual($<HTMLElement>(m.container, '.u-tick.wall').style.left, '70%');
      assert.strictEqual($<HTMLElement>(m.container, '.u-tick.wall-pessimistic').style.left, '60%');
      const band = $<HTMLElement>(m.container, '.u-band');
      assert.deepStrictEqual([band.style.left, band.style.width], ['60%', '10%']);
      assert.ok(/^wall .+ ▮ reset .+/.test($(m.container, '.u-verdict.wall').textContent!));
      await m.unmount();

      const sure = await mount({ profile: null, usageStatus: 'ok', usage: { ...usage, fiveHour: { ...usage.fiveHour, forecastConfidence: 'ok' } } });
      await click($(sure.container, 'button.acct'));
      assert.ok(sure.container.querySelector('.u-band') === null, 'no band once confidence is ok');
      assert.ok(sure.container.querySelector('.u-tick.wall') !== null && sure.container.querySelector('.u-tick.wall-pessimistic') !== null);
      await sure.unmount();
    }));

    tally(await test('time strip, lasting to the reset: the lasts verdict, and a per-day rate on the weekly window', async () => {
      const usage = { fiveHour: rl(null), sevenDay: rl(40, { resetsAt: iso(3 * 24 * H), ratePerHour: 0.5, dutyCycle: 0.5, projectedExhaustAt: null }) };
      const m = await mount({ profile: null, usageStatus: 'ok', usage });
      await click($(m.container, 'button.acct'));
      assert.ok($(m.container, '.u-reset').textContent!.startsWith('6%/day · resets '));
      assert.ok($(m.container, '.u-verdict.lasts').textContent!.startsWith('lasts → '));
      assert.ok(m.container.querySelector('.u-tick.wall') === null && m.container.querySelector('.u-verdict.wall') === null);
      await m.unmount();
    }));

    tally(await test('time strip, capped at 100%: the capped verdict in the wall colour, never lasts', async () => {
      const usage = { fiveHour: rl(100, { resetsAt: iso(2.5 * H), ratePerHour: 0, projectedExhaustAt: null }), sevenDay: rl(null) };
      const m = await mount({ profile: null, usageStatus: 'ok', usage });
      await click($(m.container, 'button.acct'));
      assert.ok(/^capped ▮ reset \S/.test($(m.container, '.u-verdict.wall').textContent!), $(m.container, '.u-verdict').textContent!);
      assert.ok(m.container.querySelector('.u-verdict.lasts') === null);
      assert.ok(m.container.querySelector('.u-tick.wall') === null);
      await m.unmount();
    }));
  } finally {
    Date.now = realNow;
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
