/** `PinPicker` mounted: the filtered rows with `~` paths and ages, Pin and Enter handing over a dirName, a refusal under its own row, and the busy lock. */
import assert from 'node:assert';

import { createElement as h } from 'react';

import { $, click, installDom, keyDown, render, test, typeInto, type Dom } from '../client-dom.js';

import type { ProjectRef } from '../../shared/types.js';

// Asserting on the node itself would hang a failing case: assert inspects DOM nodes forever.
const none = (root: ParentNode, sel: string): void => assert.ok(root.querySelector(sel) === null, `unexpected ${sel}`);

const HOME = '/Users/me';

export async function run(): Promise<number> {
  console.log('\n=== pin picker component ===\n');
  const dom: Dom = installDom();
  const { default: PinPicker } = await import('../../client/src/components/PinPicker.js');
  const { formatAgo } = await import('../../client/src/lib/format.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  const AGO = Date.now() - 5 * 60_000;
  // The component also draws a row whose path or age is unknown, which ProjectRef's types do not admit; the casts build those rows.
  const projects: ProjectRef[] = [
    { dirName: '-Users-me-code-alpha', name: 'alpha', path: `${HOME}/code/alpha`, lastActiveMs: AGO } as ProjectRef,
    { dirName: '-srv-beta', name: 'beta', path: '/srv/beta', lastActiveMs: null } as unknown as ProjectRef,
    { dirName: 'gamma-dir', name: 'gamma', path: null, lastActiveMs: AGO } as unknown as ProjectRef
  ];
  const mount = (props: { onPin: (d: string) => Promise<string | null>; busy?: string | null; projects?: ProjectRef[] }) =>
    render(h(PinPicker, { projects: props.projects ?? projects, home: HOME, busy: props.busy ?? null, onPin: props.onPin }));
  const rows = (root: HTMLElement) => [...root.querySelectorAll('.pin-row')];
  const names = (root: HTMLElement) => rows(root).map(r => $(r, '.pin-path b').textContent);
  const input = (root: HTMLElement) => $<HTMLInputElement>(root, 'input.qp-other');

  try {
    tally(await test('each row draws its ~ path as dim parents plus a bright basename, the age, and a Pin', async () => {
      const m = await mount({ onPin: async () => null });
      const [a, b, c] = rows(m.container);
      assert.deepStrictEqual([...a.querySelectorAll('.pin-seg')].map(s => s.textContent), ['~/', 'code/']);
      assert.strictEqual($(a, '.pin-age').textContent, `${formatAgo(AGO)} ago`);
      assert.strictEqual($(a, 'button.qp-term').textContent, 'Pin');
      assert.deepStrictEqual([...b.querySelectorAll('.pin-seg')].map(s => s.textContent), ['/', 'srv/']);
      assert.strictEqual($(b, '.pin-age').textContent, '');
      assert.deepStrictEqual([c.querySelectorAll('.pin-seg').length, $(c, 'b').textContent], [0, 'gamma']);
      none(m.container, '.sp-note');
      await m.unmount();
    }));

    tally(await test('the filter narrows by name or path; nothing left says so', async () => {
      const m = await mount({ onPin: async () => null });
      await typeInto(input(m.container), 'SRV');
      assert.deepStrictEqual(names(m.container), ['beta']);
      await typeInto(input(m.container), 'zzz');
      none(m.container, '.pin-list');
      assert.strictEqual($(m.container, '.sp-note').textContent, 'No project matches.');
      await m.unmount();
    }));

    tally(await test('with no projects on offer there is neither a list nor the no-match note', async () => {
      const m = await mount({ onPin: async () => null, projects: [] });
      none(m.container, '.pin-list'); none(m.container, '.sp-note');
      await m.unmount();
    }));

    tally(await test('Pin hands over that row\'s dirName and, on success, clears the filter', async () => {
      const pinned: string[] = [];
      const m = await mount({ onPin: async d => { pinned.push(d); return null; } });
      await typeInto(input(m.container), 'beta');
      await click($(rows(m.container)[0], 'button.qp-term'));
      assert.deepStrictEqual(pinned, ['-srv-beta']);
      assert.strictEqual(input(m.container).value, '');
      assert.strictEqual(rows(m.container).length, 3);
      await m.unmount();
    }));

    tally(await test('a refusal shows under its own row only, keeps the filter, and the next try clears it', async () => {
      let answer: string | null = 'Not a git repo';
      const m = await mount({ onPin: async () => answer });
      await typeInto(input(m.container), 'a');
      await click($(rows(m.container)[1], 'button.qp-term'));
      assert.deepStrictEqual(rows(m.container).map(r => r.querySelector('.pin-sub.err')?.textContent ?? null), [null, 'Not a git repo', null]);
      assert.strictEqual(input(m.container).value, 'a');
      answer = null;
      await click($(rows(m.container)[0], 'button.qp-term'));
      none(m.container, '.pin-sub.err');
      await m.unmount();
    }));

    tally(await test('Enter pins the first match; Enter with no match and any other key do nothing', async () => {
      const pinned: string[] = [];
      const m = await mount({ onPin: async d => { pinned.push(d); return null; } });
      await typeInto(input(m.container), 'gam');
      await keyDown(input(m.container), 'a');
      assert.deepStrictEqual(pinned, []);
      await keyDown(input(m.container), 'Enter');
      assert.deepStrictEqual(pinned, ['gamma-dir']);
      await typeInto(input(m.container), 'nothing-here');
      await keyDown(input(m.container), 'Enter');
      assert.deepStrictEqual(pinned, ['gamma-dir']);
      await m.unmount();
    }));

    tally(await test('while a pin is in flight its button reads Pinning…, every button is disabled, and Enter sends nothing', async () => {
      const pinned: string[] = [];
      const m = await mount({ onPin: async d => { pinned.push(d); return null; }, busy: '-srv-beta' });
      const buttons = rows(m.container).map(r => $<HTMLButtonElement>(r, 'button.qp-term'));
      assert.deepStrictEqual(buttons.map(b => b.textContent), ['Pin', 'Pinning…', 'Pin']);
      assert.deepStrictEqual(buttons.map(b => b.disabled), [true, true, true]);
      await keyDown(input(m.container), 'Enter');
      assert.deepStrictEqual(pinned, []);
      await m.unmount();
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
