/** The Settings building blocks in `settings/SettingsRow.tsx` mounted in a browser: what each draws, and the two that take input — the segmented picker's
 * press and the number box's commit on blur or Enter (rounded, clamped, nothing for an unchanged or blank box). */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { $, blur, click, installDom, keyDown, render, test, typeInto, type Dom } from '../client-dom.js';

// Elements are compared as booleans (`assert.ok(a === b)`), never handed to `strictEqual`: a failing assert inspects both values, and inspecting a
// happy-dom node walks the whole window — the case hangs instead of failing.
export async function run(): Promise<number> {
  console.log('\n=== settings row components ===\n');
  const dom: Dom = installDom();
  const { SettingsRow, SettingsGroup, SettingsBand, Segmented, Select, NumberField } = await import('../../client/src/components/settings/SettingsRow.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  try {
    tally(await test('SettingsRow: name, hint, below, lead and the control slot; a bare row draws no hint and no control', async () => {
      const seen: { el: HTMLDivElement | null } = { el: null };
      const full = await render(h(SettingsRow, {
        name: 'Density', hint: 'how tight', below: h('i', { className: 'sw' }), lead: h('b', { className: 'grip' }), className: 'pj-srw',
        rowRef: (el: HTMLDivElement | null) => { seen.el = el; }
      }, h('button', null, 'x')));
      const row = $(full.container, '.set-row');
      assert.strictEqual(row.className, 'set-row pj-srw');
      assert.ok(seen.el === row, 'rowRef gets the root');
      assert.strictEqual(row.firstElementChild?.className, 'grip', 'lead drawn before the label');
      assert.strictEqual($(row, '.set-name').textContent, 'Density');
      assert.strictEqual($(row, '.set-hint').textContent, 'how tight');
      assert.ok(row.querySelector('.set-label .sw'), 'below sits under the label');
      assert.strictEqual($(row, '.set-control').textContent, 'x');
      await full.unmount();

      const bare = await render(h(SettingsRow, { name: 'Bare' }));
      assert.strictEqual($(bare.container, '.set-row').className, 'set-row');
      assert.ok(bare.container.querySelector('.set-hint') === null, 'no .set-hint');
      assert.ok(bare.container.querySelector('.set-control') === null, 'no .set-control');
      await bare.unmount();
    }));

    tally(await test('SettingsGroup: title with its aside, the subtitle, the rows; className appended to set-group', async () => {
      const m = await render(h(SettingsGroup, { title: 'Pins', sub: 'what shows', aside: h('em', null, 'Saved'), className: 'pj-listcard', children: h('p', null, 'r') }));
      assert.strictEqual($(m.container, 'section').className, 'set-group pj-listcard');
      assert.strictEqual($(m.container, '.set-group-title').textContent, 'PinsSaved');
      assert.strictEqual($(m.container, '.set-group-sub').textContent, 'what shows');
      assert.strictEqual($(m.container, '.set-rows').textContent, 'r');
      await m.rerender(h(SettingsGroup, { title: 'Pins', sub: 's', children: null }));
      assert.strictEqual($(m.container, 'section').className, 'set-group');
      await m.unmount();
    }));

    tally(await test('SettingsBand: the title, the sub line and a scope pill saying where the scope lives', async () => {
      const m = await render(h(SettingsBand, { scope: 'local', title: 'Local', sub: 'this device only' }));
      assert.strictEqual($(m.container, '.set-band-sub').textContent, 'this device only');
      assert.strictEqual($(m.container, '.set-scope').className, 'set-scope');
      assert.strictEqual($(m.container, '.set-scope').textContent, 'this browser');
      await m.rerender(h(SettingsBand, { scope: 'shared', title: 'Shared', sub: 's' }));
      assert.strictEqual($(m.container, '.set-scope').className, 'set-scope shared');
      assert.strictEqual($(m.container, '.set-scope').textContent, 'every device');
      assert.match($(m.container, '.set-band-title').textContent ?? '', /^Shared/);
      await m.unmount();
    }));

    tally(await test('Segmented: one pressed button for the value, a press reports its option, disabled blocks every press', async () => {
      const picks: number[] = [];
      const options = [{ value: 1, label: 'one' }, { value: 2, label: 'two' }] as const;
      const m = await render(h(Segmented<number>, { value: 1, options, onChange: v => picks.push(v), className: 'wide' }));
      assert.strictEqual($(m.container, '[role="group"]').className, 'set-seg wide');
      const [a, b] = [...m.container.querySelectorAll('button')];
      assert.deepStrictEqual([a.className, a.getAttribute('aria-pressed'), b.className, b.getAttribute('aria-pressed')], ['on', 'true', '', 'false']);
      await click(b);
      assert.deepStrictEqual(picks, [2]);
      await m.rerender(h(Segmented<number>, { value: 2, options, onChange: v => picks.push(v), disabled: true }));
      assert.strictEqual($(m.container, '[role="group"]').className, 'set-seg');
      assert.strictEqual(b.getAttribute('aria-pressed'), 'true');
      await click(a);
      assert.deepStrictEqual(picks, [2], 'a disabled picker reports nothing');
      await m.unmount();
    }));

    tally(await test('Select: the native select inside the chevron wrapper, with its props and options', async () => {
      const m = await render(h(Select, { value: 'b', onChange: () => {}, 'aria-label': 'pick' }, h('option', { value: 'a' }, 'A'), h('option', { value: 'b' }, 'B')));
      const sel = $<HTMLSelectElement>(m.container, '.set-select > select');
      assert.strictEqual(sel.getAttribute('aria-label'), 'pick');
      assert.strictEqual(sel.value, 'b');
      assert.strictEqual(sel.options.length, 2);
      await m.unmount();
    }));

    tally(await test('NumberField: a draft shows while typing; blur commits it rounded and clamped, then the box shows the stored value again', async () => {
      const commits: number[] = [];
      let value = 10;
      const field = () => h(NumberField, { value, min: 1, max: 60, unit: 'min', onCommit: v => { commits.push(v); value = v; } });
      const m = await render(field());
      const input = $<HTMLInputElement>(m.container, 'input');
      assert.deepStrictEqual([input.value, input.min, input.max, $(m.container, '.set-unit').textContent], ['10', '1', '60', 'min']);
      await typeInto(input, '99.6');
      assert.strictEqual(input.value, '99.6', 'the draft, not yet clamped');
      await blur(input);
      assert.deepStrictEqual(commits, [60]);
      await m.rerender(field());
      assert.strictEqual(input.value, '60');
      await typeInto(input, '7.4');
      await blur(input);
      assert.deepStrictEqual(commits, [60, 7]);
      await m.unmount();
    }));

    tally(await test('NumberField: an unchanged number or a blank box commits nothing and the box shows the stored value; no unit draws no unit', async () => {
      const commits: number[] = [];
      const m = await render(h(NumberField, { value: 5, min: 0, max: 10, onCommit: v => commits.push(v) }));
      const input = $<HTMLInputElement>(m.container, 'input');
      assert.ok(m.container.querySelector('.set-unit') === null, 'no .set-unit');
      await typeInto(input, '5.2');
      await blur(input);
      await typeInto(input, '');
      await blur(input);
      assert.deepStrictEqual(commits, [], 'rounds to the stored 5, and a blank box is no number');
      assert.strictEqual(input.value, '5');
      await m.unmount();
    }));

    tally(await test('NumberField: Enter blurs the box, which commits the draft; another key does not', async () => {
      const commits: number[] = [];
      const m = await render(h(NumberField, { value: 5, min: 0, max: 10, onCommit: v => commits.push(v) }));
      const input = $<HTMLInputElement>(m.container, 'input');
      input.focus();
      await typeInto(input, '8');
      await keyDown(input, 'a');
      assert.deepStrictEqual(commits, []);
      await keyDown(input, 'Enter');
      assert.deepStrictEqual(commits, [8]);
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
