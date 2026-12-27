/**
 * `PlanPanel` mounted in a browser: the gone / sent banners, nothing without a plan, the plan block titled by its own first heading and folded until
 * the fold button, a click or Enter / Space on the box opens it (a link or a text selection inside wins), the feedback composer's send-back and
 * hand-off, the line and labels of a plan the server cut, the busy lock, refusal notes, minimise, `onDraft`, a revised plan resetting the panel, and the
 * note that keeps feedback which was never sent. `splitPlan` is pinned directly for its edge cases.
 */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { $, click, installDom, keyDown, render, settle, test, typeInto, type Dom } from '../client-dom.js';
import type { PendingPlan } from '../../shared/types.js';
import type { PendingPlanState } from '../../client/src/hooks/usePendingPlan.js';

interface Log { rejected: string[]; dismissed: number; tokens: string[] }

function makeState(over: Partial<PendingPlanState> = {}): { state: PendingPlanState; log: Log } {
  const log: Log = { rejected: [], dismissed: 0, tokens: [] };
  const state: PendingPlanState = {
    pending: null, phase: 'idle', needsToken: false, readOnly: false, refused: null,
    reject: async t => { log.rejected.push(t); },
    dismiss: async () => { log.dismissed++; },
    setToken: t => { log.tokens.push(t); },
    ...over
  };
  return { state, log };
}

const PLAN = '# Redesign the **board**\n\nStep one, see [docs](https://example.com/d).\n\n- two';
const plan = (id: string, md = PLAN): PendingPlan => ({ planId: id, askedAt: '2026-12-14T10:00:00Z', plan: md });

export async function run(): Promise<number> {
  console.log('\n=== plan panel component ===\n');
  const dom: Dom = installDom();
  const { default: PlanPanel, splitPlan } = await import('../../client/src/components/PlanPanel.js');
  const { READ_ONLY_TEXT } = await import('../../client/src/lib/writeRefusal.js');
  const isOpen = (root: ParentNode) => {
    const box = $(root, '.qp-plan');
    return [box.className, box.getAttribute('aria-expanded'), $(root, '.qp-fold').getAttribute('aria-expanded')].join('|');
  };
  /** The unsent text the note shows, null without one. */
  const note = (root: ParentNode) => root.querySelector('.qpanel.gone .qp-unsent')?.textContent ?? null;
  const OPEN = 'qp-plan|true|true', SHUT = 'qp-plan clip|false|false';
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  try {
    tally(await test('gone and sent each draw only their banner, even with a plan pending', async () => {
      const gone = await render(h(PlanPanel, { state: makeState({ phase: 'gone', pending: plan('p1') }).state }));
      assert.strictEqual($(gone.container, '.qpanel.gone .qp-note').textContent, 'That plan was decided in the terminal, or it expired.');
      await gone.unmount();
      const sent = await render(h(PlanPanel, { state: makeState({ phase: 'sent', pending: plan('p1') }).state }));
      assert.strictEqual($(sent.container, '.qpanel.sent .qp-note').textContent, '✓ Sent back for revision · the session is re-planning');
      assert.ok(sent.container.querySelector('textarea') === null);
      await sent.unmount();
    }));

    tally(await test('no plan: renders nothing', async () => {
      const m = await render(h(PlanPanel, { state: makeState().state }));
      assert.strictEqual(m.container.innerHTML, '');
      await m.unmount();
    }));

    tally(await test('the title is the first heading with its markup spent, and the body renders without that heading, folded', async () => {
      const m = await render(h(PlanPanel, { state: makeState({ pending: plan('p1') }).state }));
      assert.strictEqual($(m.container, '.qpanel.plan .qp-badge').textContent, 'plan proposed');
      const title = $(m.container, '.qp-plantitle');
      assert.deepStrictEqual([title.textContent, title.getAttribute('title')], ['Redesign the board', 'Redesign the board']);
      const body = $(m.container, '.qp-plan .cmsg-text');
      assert.ok(!body.textContent?.includes('Redesign'), 'heading not printed twice');
      assert.ok(body.textContent?.includes('Step one'));
      assert.strictEqual(isOpen(m.container), SHUT);
      assert.strictEqual($(m.container, '.qp-plan').getAttribute('aria-controls'), null);
      assert.strictEqual($(m.container, '.qp-fold').getAttribute('aria-controls'), $(m.container, '.qp-plan').id);
      assert.strictEqual($(m.container, '.qp-fold').textContent, 'read all');
      assert.strictEqual($(m.container, '.qp-plan').getAttribute('aria-label'), 'Read the whole plan');
      await m.unmount();
    }));

    tally(await test('the fold button and a click on the box each toggle it; the labels follow', async () => {
      const m = await render(h(PlanPanel, { state: makeState({ pending: plan('p1') }).state }));
      await click($(m.container, '.qp-fold'));
      assert.strictEqual(isOpen(m.container), OPEN);
      assert.strictEqual($(m.container, '.qp-fold').textContent, 'collapse');
      assert.strictEqual($(m.container, '.qp-plan').getAttribute('aria-label'), 'Collapse the plan');
      await click($(m.container, '.qp-plan .cmsg-text'));
      assert.strictEqual(isOpen(m.container), SHUT);
      await click($(m.container, '.qp-plan'));
      assert.strictEqual(isOpen(m.container), OPEN);
      await m.unmount();
    }));

    tally(await test('a cut plan says so under the box, folded and open, and offers to read more, not all', async () => {
      const CUT = 'This plan is cut at 20,000 characters. The rest is on the plan card in the terminal.';
      const m = await render(h(PlanPanel, { state: makeState({ pending: { ...plan('p1'), truncated: true } }).state }));
      const note = () => $(m.container, '.qp-planblock > .qp-plan + .qp-note').textContent;
      assert.strictEqual(isOpen(m.container), SHUT);
      assert.strictEqual(note(), CUT);
      assert.strictEqual($(m.container, '.qp-fold').textContent, 'read more');
      assert.strictEqual($(m.container, '.qp-plan').getAttribute('aria-label'), 'Read the plan');
      await click($(m.container, '.qp-fold'));
      assert.strictEqual(isOpen(m.container), OPEN);
      assert.strictEqual(note(), CUT);
      assert.strictEqual($(m.container, '.qp-fold').textContent, 'collapse');
      await m.unmount();
    }));

    tally(await test('a whole plan has no such line, folded or open, and reads all', async () => {
      const m = await render(h(PlanPanel, { state: makeState({ pending: plan('p1') }).state }));
      assert.ok(!m.container.querySelector('.qp-planblock .qp-note'), 'no cut line');
      assert.strictEqual($(m.container, '.qp-fold').textContent, 'read all');
      await click($(m.container, '.qp-fold'));
      assert.ok(!m.container.querySelector('.qp-planblock .qp-note'), 'no cut line');
      await m.unmount();
    }));

    tally(await test('a click on a link inside the plan, or with text selected, leaves the fold alone', async () => {
      const m = await render(h(PlanPanel, { state: makeState({ pending: plan('p1') }).state }));
      const link = $(m.container, '.qp-plan a.md-link');
      // happy-dom would try to navigate on an anchor click; the guard under test runs in React's bubble listener before any default.
      link.addEventListener('click', e => e.preventDefault());
      await click(link);
      assert.strictEqual(isOpen(m.container), SHUT);
      const realSel = window.getSelection;
      (window as unknown as { getSelection: () => unknown }).getSelection = () => ({ toString: () => 'picked words' });
      try {
        await click($(m.container, '.qp-plan'));
        assert.strictEqual(isOpen(m.container), SHUT);
      } finally {
        window.getSelection = realSel;
      }
      await click($(m.container, '.qp-plan'));
      assert.strictEqual(isOpen(m.container), OPEN, 'the guard does not stick');
      await m.unmount();
    }));

    tally(await test('Enter and Space on the box toggle it and are swallowed; other keys and Enter on a link do nothing', async () => {
      const m = await render(h(PlanPanel, { state: makeState({ pending: plan('p1') }).state }));
      const box = $(m.container, '.qp-plan');
      await keyDown(box, 'Enter');
      assert.strictEqual(isOpen(m.container), OPEN);
      // Dispatched by hand rather than through keyDown, to read defaultPrevented off the event afterwards.
      let ev: KeyboardEvent | null = null;
      await act(async () => {
        ev = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
        box.dispatchEvent(ev);
      });
      await settle();
      assert.strictEqual(isOpen(m.container), SHUT);
      assert.strictEqual((ev as unknown as KeyboardEvent).defaultPrevented, true);
      await keyDown(box, 'a');
      assert.strictEqual(isOpen(m.container), SHUT);
      await keyDown($(m.container, '.qp-plan a.md-link'), 'Enter');
      assert.strictEqual(isOpen(m.container), SHUT);
      await m.unmount();
    }));

    tally(await test('send back is disabled on blank feedback and sends it as typed; the hand-off dismisses', async () => {
      const { state, log } = makeState({ pending: plan('p1') });
      const m = await render(h(PlanPanel, { state }));
      const box = $<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback');
      const send = $<HTMLButtonElement>(m.container, '.qp-send');
      assert.deepStrictEqual([send.disabled, send.textContent], [true, 'send back for revision']);
      await typeInto(box, '  ');
      assert.strictEqual(send.disabled, true);
      await typeInto(box, 'drop step two');
      await click(send);
      assert.deepStrictEqual(log.rejected, ['drop step two']);
      await click($(m.container, '.qp-term'));
      assert.strictEqual(log.dismissed, 1);
      await m.unmount();
    }));

    tally(await test('submitting locks the composer and both buttons, and the send reads sending…', async () => {
      const m = await render(h(PlanPanel, { state: makeState({ pending: plan('p1'), phase: 'submitting' }).state }));
      assert.strictEqual($<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback').disabled, true);
      const send = $<HTMLButtonElement>(m.container, '.qp-send');
      assert.deepStrictEqual([send.disabled, send.textContent], [true, 'sending…']);
      assert.strictEqual($<HTMLButtonElement>(m.container, '.qp-term').disabled, true);
      await m.unmount();
    }));

    tally(await test('a request-guard refusal shows the guard text in its own note, with no token prompt', async () => {
      const { state } = makeState({ pending: plan('p1'), refused: 'cross-site request refused' });
      const m = await render(h(PlanPanel, { state }));
      assert.strictEqual($(m.container, '.qp-refused').textContent, 'cross-site request refused');
      assert.ok(!m.container.querySelector('.qp-token input.qp-other'), 'no token field');
      await m.unmount();
    }));

    tally(await test('a send that failed on the network shows the reason, and the typed text is still in the box', async () => {
      const { state } = makeState({ pending: plan('p1') });
      const m = await render(h(PlanPanel, { state }));
      const box = () => $<HTMLTextAreaElement>(m.container, 'textarea');
      await typeInto(box(), 'my words');
      const failed = { ...state, refused: 'Could not reach the server.' };
      await m.rerender(h(PlanPanel, { state: failed }));
      assert.strictEqual($(m.container, '.qp-refused').textContent, 'Could not reach the server.');
      assert.strictEqual(box().value, 'my words');
      await m.unmount();
    }));

    tally(await test('read-only shows its note; needs-token shows the token prompt, whose save goes to setToken', async () => {
      const { state, log } = makeState({ pending: plan('p1'), readOnly: true, needsToken: true });
      const m = await render(h(PlanPanel, { state }));
      assert.strictEqual($(m.container, '.qp-token .qp-note').textContent, READ_ONLY_TEXT);
      await typeInto($<HTMLInputElement>(m.container, '.qp-token input.qp-other'), ' tok ');
      await click($(m.container, '.qp-token button.qp-send'));
      assert.deepStrictEqual(log.tokens, ['tok']);
      await m.unmount();
    }));

    tally(await test('minimise shows the plan stub; expanding keeps the typed feedback', async () => {
      const m = await render(h(PlanPanel, { state: makeState({ pending: plan('p1') }).state }));
      await typeInto($<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback'), 'keep me');
      await click($(m.container, '.qp-min'));
      assert.strictEqual($(m.container, '.qpanel.min.plan .qp-hint').textContent, 'plan waiting · revise from here');
      await click($(m.container, '.qp-minrow'));
      assert.strictEqual($<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback').value, 'keep me');
      await m.unmount();
    }));

    tally(await test('onDraft follows typed feedback; a revised plan starts empty, folded and expanded, under a note with the old text', async () => {
      const drafts: boolean[] = [];
      const onDraft = (held: boolean) => { drafts.push(held); };
      const st = makeState({ pending: plan('p1') }).state;
      const m = await render(h(PlanPanel, { state: st, onDraft }));
      assert.deepStrictEqual(drafts, [false]);
      await typeInto($<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback'), 'change it');
      assert.strictEqual(drafts.at(-1), true);
      await click($(m.container, '.qp-fold'));
      await click($(m.container, '.qp-min'));
      await m.rerender(h(PlanPanel, { state: { ...st, pending: plan('p2', '# Second take\nbody') }, onDraft }));
      assert.strictEqual($<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback').value, '');
      assert.strictEqual(isOpen(m.container), SHUT);
      assert.strictEqual($(m.container, '.qp-plantitle').textContent, 'Second take');
      assert.strictEqual(note(m.container), 'change it');
      assert.ok(m.container.firstElementChild === $(m.container, '.qpanel.gone'), 'the note stands above the plan');
      assert.strictEqual(drafts.at(-1), true, 'the note holds the drawer open');
      await m.unmount();
      assert.strictEqual(drafts.at(-1), false);
    }));

    /** Mounts a plan with `text` typed in its box. `to` swaps the state; `drafts` is all `onDraft` heard. */
    const typed = async (text: string, over: Partial<PendingPlanState> = {}) => {
      const drafts: boolean[] = [];
      const onDraft = (held: boolean) => { drafts.push(held); };
      const st = makeState({ pending: plan('p1'), ...over }).state;
      const m = await render(h(PlanPanel, { state: st, onDraft }));
      await typeInto($<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback'), text);
      return { m, drafts, to: (next: Partial<PendingPlanState>) => m.rerender(h(PlanPanel, { state: { ...st, ...next }, onDraft })) };
    };

    tally(await test('a plan that goes away with feedback typed leaves the text in a note that holds the drawer open', async () => {
      const { m, drafts, to } = await typed('drop step two');
      await to({ pending: null });
      assert.strictEqual(note(m.container), 'drop step two');
      assert.strictEqual($(m.container, '.qpanel.gone .qp-note').textContent, 'This text was not sent.');
      assert.strictEqual(drafts.at(-1), true);
      await m.unmount();
    }));

    tally(await test('a second text left unsent goes below the first in the same note', async () => {
      const { m, to } = await typed('first');
      await to({ pending: plan('p2') });
      await typeInto($<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback'), 'second');
      await to({ pending: null });
      assert.strictEqual(note(m.container), 'first\n\nsecond');
      assert.strictEqual(m.container.querySelectorAll('.qpanel').length, 1);
      await m.unmount();
    }));

    tally(await test('an accepted send leaves no note, also when the poll drops the plan before the answer is in', async () => {
      let accept: () => void = () => {};
      const reject = async (_t: string, onOk?: () => void) => { accept = onOk!; };
      const { m, drafts, to } = await typed('drop step two', { reject });
      await click($(m.container, '.qp-send'));
      await act(async () => accept());
      await to({ reject, phase: 'sent' });
      await to({ reject, pending: null });
      assert.strictEqual(m.container.innerHTML, '');
      assert.strictEqual(drafts.at(-1), false);
      await m.unmount();

      const late = await typed('drop step two', { reject });
      await click($(late.m.container, '.qp-send'));
      await late.to({ reject, pending: null });
      assert.strictEqual(note(late.m.container), 'drop step two', 'not known to be accepted yet');
      await act(async () => accept());
      assert.strictEqual(late.m.container.innerHTML, '');
      await late.m.unmount();
    }));

    tally(await test('an accepted send leaves the note of an older plan alone, also when both read the same', async () => {
      let accept: () => void = () => {};
      const reject = async (_t: string, onOk?: () => void) => { accept = onOk!; };
      const { m, to } = await typed('smaller', { reject });
      await to({ reject, pending: plan('p2') });
      await typeInto($<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback'), 'smaller');
      await click($(m.container, '.qp-send'));
      await act(async () => accept());
      await to({ reject, pending: null });
      assert.strictEqual(note(m.container), 'smaller');
      await m.unmount();
    }));

    tally(await test('a late accept for one plan leaves the same words typed for the next plan in the box', async () => {
      let accept: () => void = () => {};
      const reject = async (_t: string, onOk?: () => void) => { accept = onOk!; };
      const { m, to } = await typed('smaller', { reject });
      await click($(m.container, '.qp-send'));
      await to({ reject, pending: plan('p2') });
      await typeInto($<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback'), 'smaller');
      await act(async () => accept());
      assert.strictEqual($<HTMLTextAreaElement>(m.container, 'textarea.qp-feedback').value, 'smaller');
      assert.strictEqual(note(m.container), null, 'the accepted text of the first plan is no longer kept');
      await m.unmount();
    }));

    tally(await test('a refused send (404, 409) moves the text to a note at once, and it is still there when the plan clears', async () => {
      const { m, drafts, to } = await typed('drop step two');
      await to({ phase: 'gone' });
      assert.strictEqual(note(m.container), 'drop step two');
      assert.strictEqual(drafts.at(-1), true);
      await to({ pending: null });
      assert.strictEqual(note(m.container), 'drop step two');
      await m.unmount();
    }));

    tally(await test('Discard drops the note and lets the drawer close; Copy puts the text on the clipboard and keeps it', async () => {
      const copied: string[] = [];
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => { copied.push(t); } } });
      const { m, drafts, to } = await typed('drop step two');
      await to({ pending: null });
      const button = (name: string) => [...m.container.querySelectorAll<HTMLButtonElement>('.qpanel.gone .qp-term')].find(b => b.textContent === name)!;
      await click(button('copy'));
      assert.deepStrictEqual(copied, ['drop step two']);
      assert.ok(button('copied'), 'the button says so');
      assert.strictEqual(note(m.container), 'drop step two');
      assert.strictEqual(drafts.at(-1), true);
      await click(button('discard'));
      assert.strictEqual(m.container.innerHTML, '');
      assert.strictEqual(drafts.at(-1), false);
      await m.unmount();
    }));

    tally(await test('only spaces typed: no note', async () => {
      const { m, to } = await typed('  \n ');
      await to({ pending: null });
      assert.strictEqual(m.container.innerHTML, '');
      await m.unmount();
    }));

    tally(await test('splitPlan: no heading falls back; fenced and markup-only headings are skipped; leading blank lines go; unrendered marks stay', () => {
      assert.deepStrictEqual(splitPlan('just text\nmore'), { title: 'proposed plan', body: 'just text\nmore' });
      assert.deepStrictEqual(splitPlan('```\n# not a title\n```\n## ****\n### Real `one`\nrest'), {
        title: 'Real one', body: '```\n# not a title\n```\n## ****\nrest'
      });
      assert.deepStrictEqual(splitPlan('# Top\n\n\nbody'), { title: 'Top', body: 'body' });
      assert.strictEqual(splitPlan('# fix __init__ and 2 * 3 * 4').title, 'fix __init__ and 2 * 3 * 4');
      assert.strictEqual(splitPlan('#\n# [Link](https://x.y) words').title, 'Link words');
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
