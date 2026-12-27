/**
 * `QuestionPanel` mounted in a browser: the gone / answered banners, nothing without a question, the minimised stub, pick-one and pick-any option rows
 * with their marks, the `Other` block and its field, send gated on every question answered and the answers it hands over, the busy lock, the refusal
 * notes, `onDraft` tracking a typed Other answer, a new question resetting the draft, and the note that keeps an Other answer which was never sent.
 * `questionDraftHeld` is pinned directly for its own guards.
 */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { $, click, installDom, render, test, typeInto, type Dom } from '../client-dom.js';
import type { PendingQuestion, PendingQuestionItem, QuestionAnswer } from '../../shared/types.js';
import type { PendingQuestionState } from '../../client/src/hooks/usePendingQuestion.js';

interface Log { submitted: QuestionAnswer[][]; dismissed: number; tokens: string[] }

function makeState(over: Partial<PendingQuestionState> = {}): { state: PendingQuestionState; log: Log } {
  const log: Log = { submitted: [], dismissed: 0, tokens: [] };
  const state: PendingQuestionState = {
    pending: null, phase: 'idle', sentLabels: [], needsToken: false, readOnly: false, refused: null,
    submit: async a => { log.submitted.push(a); },
    dismiss: async () => { log.dismissed++; },
    setToken: t => { log.tokens.push(t); },
    ...over
  };
  return { state, log };
}

const pickOne: PendingQuestionItem = {
  header: 'Scope', question: 'Which branch?', multiSelect: false,
  options: [{ label: 'main', description: 'the trunk' }, { label: 'dev' }]
};
const pickAny: PendingQuestionItem = { header: '', question: 'Which checks?', multiSelect: true, options: [{ label: 'lint' }, { label: 'test' }] };
const ask = (id: string, questions: PendingQuestionItem[]): PendingQuestion => ({ questionId: id, askedAt: '2026-12-14T10:00:00Z', questions });

export async function run(): Promise<number> {
  console.log('\n=== question panel component ===\n');
  const dom: Dom = installDom();
  const { default: QuestionPanel, questionDraftHeld, OTHER } = await import('../../client/src/components/QuestionPanel.js');
  const { READ_ONLY_TEXT } = await import('../../client/src/lib/writeRefusal.js');
  /** The unsent text the note shows, null without one. */
  const note = (root: ParentNode) => root.querySelector('.qpanel.gone .qp-unsent')?.textContent ?? null;
  const texts = (root: ParentNode, sel: string) => [...root.querySelectorAll(sel)].map(e => e.textContent ?? '');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  try {
    tally(await test('gone draws its banner; answered names the sent labels, or none; both even with a question pending', async () => {
      const gone = await render(h(QuestionPanel, { state: makeState({ phase: 'gone', pending: ask('q1', [pickOne]) }).state }));
      assert.strictEqual($(gone.container, '.qpanel.gone .qp-note').textContent, 'That question was answered in the terminal, or it expired.');
      await gone.unmount();
      const sent = await render(h(QuestionPanel, { state: makeState({ phase: 'submitted', pending: ask('q1', [pickOne]), sentLabels: ['main', 'lint'] }).state }));
      assert.strictEqual($(sent.container, '.qpanel.sent .qp-note').textContent, '✓ Answered — main · lint · sent to the session');
      assert.ok(sent.container.querySelector('.qp-opt') === null);
      await sent.unmount();
      const bare = await render(h(QuestionPanel, { state: makeState({ phase: 'submitted' }).state }));
      assert.strictEqual($(bare.container, '.qpanel.sent .qp-note').textContent, '✓ Answered · sent to the session');
      await bare.unmount();
    }));

    tally(await test('no question: renders nothing', async () => {
      const m = await render(h(QuestionPanel, { state: makeState().state }));
      assert.strictEqual(m.container.innerHTML, '');
      await m.unmount();
    }));

    tally(await test('draws each question: chip, text, pick-any tag, labelled rows with descriptions, number keys or check marks, and Other last', async () => {
      const m = await render(h(QuestionPanel, { state: makeState({ pending: ask('q1', [pickOne, pickAny]) }).state }));
      assert.strictEqual($(m.container, '.qp-head .qp-badge').textContent, 'waiting on you');
      const qs = m.container.querySelectorAll('.qp-q');
      assert.strictEqual(qs.length, 2);
      assert.strictEqual($(qs[0], '.qp-chip').textContent, 'Scope');
      assert.ok(qs[0].querySelector('.qp-multi') === null);
      assert.deepStrictEqual(texts(qs[0], '.qp-label'), ['main', 'dev', 'Other']);
      assert.deepStrictEqual(texts(qs[0], '.qp-desc'), ['the trunk']);
      assert.deepStrictEqual(texts(qs[0], '.qp-key'), ['1', '2', '3']);
      assert.ok(qs[1].querySelector('.qp-chip') === null, 'an empty header draws no chip');
      assert.strictEqual($(qs[1], '.qp-multi').textContent, 'pick any');
      assert.strictEqual(qs[1].querySelectorAll('.qp-check').length, 3);
      assert.ok(qs[1].querySelector('.qp-key') === null);
      await m.unmount();
    }));

    tally(await test('a session with no terminal is not told to answer there: the hint drops it and the button skips; otherwise both name the terminal', async () => {
      const labels = async (headless: boolean) => {
        const pending = { ...ask('q1', [pickOne]), ...(headless ? { headless: true as const } : {}) };
        const m = await render(h(QuestionPanel, { state: makeState({ pending }).state }));
        const out = [$(m.container, '.qp-head').textContent?.includes('or in the terminal'), $(m.container, '.qp-term').textContent];
        await m.unmount();
        return out;
      };
      assert.deepStrictEqual(await labels(true), [false, 'skip question']);
      assert.deepStrictEqual(await labels(false), [true, 'answer in the terminal']);
    }));

    tally(await test('pick-one: a tap picks, another row replaces it, a second tap on the picked row clears it', async () => {
      const m = await render(h(QuestionPanel, { state: makeState({ pending: ask('q1', [pickOne]) }).state }));
      const [main, dev] = [...m.container.querySelectorAll<HTMLButtonElement>('.qp-opt')];
      await click(main);
      assert.deepStrictEqual([main.className, main.getAttribute('aria-pressed')], ['qp-opt on', 'true']);
      await click(dev);
      assert.deepStrictEqual([main.className, dev.className], ['qp-opt', 'qp-opt on']);
      await click(dev);
      assert.strictEqual(dev.className, 'qp-opt');
      await m.unmount();
    }));

    tally(await test('send waits for every question; then hands over index-keyed answers, pick-any in tap order without the untapped', async () => {
      const { state, log } = makeState({ pending: ask('q1', [pickOne, pickAny]) });
      const m = await render(h(QuestionPanel, { state }));
      const send = $<HTMLButtonElement>(m.container, '.qp-send');
      const qs = m.container.querySelectorAll('.qp-q');
      assert.strictEqual(send.textContent, 'send answer');
      assert.strictEqual(send.disabled, true);
      await click(qs[0].querySelectorAll('.qp-opt')[1]);
      assert.strictEqual(send.disabled, true, 'one of two answered');
      const [lint, test_] = [...qs[1].querySelectorAll<HTMLButtonElement>('.qp-opt')];
      await click(test_);
      await click(lint);
      await click(test_);
      await click(test_);
      assert.strictEqual(send.disabled, false);
      await click(send);
      assert.deepStrictEqual(log.submitted, [[{ index: 0, selected: ['dev'] }, { index: 1, selected: ['lint', 'test'] }]]);
      await click($(m.container, '.qp-term'));
      assert.strictEqual(log.dismissed, 1);
      await m.unmount();
    }));

    tally(await test('Other opens its field inside the block; a blank answer leaves the question unanswered, a typed one is sent trimmed', async () => {
      const { state, log } = makeState({ pending: ask('q1', [pickOne]) });
      const m = await render(h(QuestionPanel, { state }));
      assert.ok(m.container.querySelector('input.qp-other') === null);
      await click($(m.container, '.qp-opt.other'));
      assert.strictEqual($(m.container, '.qp-otherbox').className, 'qp-otherbox on');
      const input = $<HTMLInputElement>(m.container, '.qp-otherbox input.qp-other');
      assert.strictEqual(input.placeholder, 'Type your own answer here');
      assert.strictEqual($<HTMLButtonElement>(m.container, '.qp-send').disabled, true, 'Other picked, nothing typed');
      await typeInto(input, '  feature/x  ');
      await click($(m.container, '.qp-send'));
      assert.deepStrictEqual(log.submitted, [[{ index: 0, selected: ['feature/x'] }]]);
      await click($(m.container, '.qp-opt.other'));
      assert.ok(m.container.querySelector('input.qp-other') === null, 'deselecting Other closes the field');
      await m.unmount();
    }));

    tally(await test('submitting locks every row, Other and both buttons, and the send reads sending…', async () => {
      const m = await render(h(QuestionPanel, { state: makeState({ pending: ask('q1', [pickOne]), phase: 'submitting' }).state }));
      const buttons = [...m.container.querySelectorAll<HTMLButtonElement>('.qp-opt, .qp-term, .qp-send')];
      assert.strictEqual(buttons.length, 5);
      assert.ok(buttons.every(b => b.disabled));
      assert.strictEqual($(m.container, '.qp-send').textContent, 'sending…');
      await m.unmount();
    }));

    tally(await test('a request-guard refusal shows the guard text in its own note, with no token prompt', async () => {
      const { state } = makeState({ pending: ask('q1', [pickOne]), refused: 'cross-site request refused' });
      const m = await render(h(QuestionPanel, { state }));
      assert.strictEqual($(m.container, '.qp-refused').textContent, 'cross-site request refused');
      assert.ok(!m.container.querySelector('.qp-token input.qp-other'), 'no token field');
      await m.unmount();
    }));

    tally(await test('a send that failed on the network shows the reason, and the typed text is still in the box', async () => {
      const { state } = makeState({ pending: ask('q1', [pickOne]) });
      const m = await render(h(QuestionPanel, { state }));
      await click([...m.container.querySelectorAll<HTMLElement>('.qp-opt')].at(-1)!);
      const box = () => $<HTMLInputElement>(m.container, '.qp-otherbox input');
      await typeInto(box(), 'my words');
      const failed = { ...state, refused: 'Could not reach the server.' };
      await m.rerender(h(QuestionPanel, { state: failed }));
      assert.strictEqual($(m.container, '.qp-refused').textContent, 'Could not reach the server.');
      assert.strictEqual(box().value, 'my words');
      await m.unmount();
    }));

    tally(await test('read-only shows its note; needs-token shows the token prompt, whose save goes to setToken', async () => {
      const { state, log } = makeState({ pending: ask('q1', [pickOne]), readOnly: true, needsToken: true });
      const m = await render(h(QuestionPanel, { state }));
      assert.strictEqual($(m.container, '.qp-token .qp-note').textContent, READ_ONLY_TEXT);
      await typeInto($<HTMLInputElement>(m.container, '.qp-token input.qp-other'), ' tok ');
      await click($(m.container, '.qp-token button.qp-send'));
      assert.deepStrictEqual(log.tokens, ['tok']);
      await m.unmount();
    }));

    tally(await test('minimise shows a stub counting the questions; expanding brings the draft back as it was', async () => {
      const m = await render(h(QuestionPanel, { state: makeState({ pending: ask('q1', [pickOne, pickAny]) }).state }));
      await click(m.container.querySelectorAll('.qp-opt')[0]);
      // `ask` is what hides the drawer's foot on a phone (styles.css), so only the expanded form may carry it.
      assert.ok(m.container.querySelector('.qpanel.ask') !== null);
      await click($(m.container, '.qp-min'));
      assert.strictEqual($(m.container, '.qpanel.min .qp-hint').textContent, '2 questions · tap to answer');
      assert.ok(m.container.querySelector('.qpanel.ask') === null);
      assert.ok(m.container.querySelector('.qp-opt') === null);
      await click($(m.container, '.qp-minrow'));
      assert.strictEqual(m.container.querySelectorAll('.qp-opt')[0].className, 'qp-opt on');
      await m.unmount();
    }));

    tally(await test('onDraft: true only while Other is picked with text in it; a new question starts unpicked and expanded under a note with the old text; unmount reports false', async () => {
      const drafts: boolean[] = [];
      const onDraft = (held: boolean) => { drafts.push(held); };
      const st = makeState({ pending: ask('q1', [pickOne]) }).state;
      const m = await render(h(QuestionPanel, { state: st, onDraft }));
      await click(m.container.querySelectorAll('.qp-opt')[0]);
      assert.deepStrictEqual(drafts, [false], 'a pick alone is not a draft');
      await click($(m.container, '.qp-opt.other'));
      await typeInto($<HTMLInputElement>(m.container, 'input.qp-other'), 'mine');
      assert.strictEqual(drafts.at(-1), true);
      await click($(m.container, '.qp-min'));
      await m.rerender(h(QuestionPanel, { state: { ...st, pending: ask('q2', [pickOne]) }, onDraft }));
      assert.strictEqual(note(m.container), 'mine');
      assert.ok(m.container.firstElementChild === $(m.container, '.qpanel.gone'), 'the note stands above the question');
      assert.strictEqual(drafts.at(-1), true, 'the note holds the drawer open');
      assert.ok(m.container.querySelector('.qpanel.min') === null, 'a fresh question is never hidden behind the stub');
      assert.ok(m.container.querySelectorAll('.qp-opt').length > 0, 'its options are drawn');
      assert.ok(m.container.querySelector('.qp-opt.on') === null, 'and none is picked');
      await click($(m.container, '.qp-opt.other'));
      assert.strictEqual($<HTMLInputElement>(m.container, 'input.qp-other').value, '', 'the new box is empty');
      await typeInto($<HTMLInputElement>(m.container, 'input.qp-other'), 'again');
      assert.strictEqual(drafts.at(-1), true);
      const before = drafts.length;
      await m.unmount();
      assert.deepStrictEqual(drafts.slice(before), [false], 'unmounting while a draft is held reports false (#519)');
    }));

    /** Mounts a question per entry of `texts`, each with Other picked and that text typed. `to` swaps the state; `drafts` is all `onDraft` heard. */
    const typed = async (texts: string[], over: Partial<PendingQuestionState> = {}) => {
      const drafts: boolean[] = [];
      const onDraft = (held: boolean) => { drafts.push(held); };
      const st = makeState({ pending: ask('q1', texts.map(() => pickOne)), ...over }).state;
      const m = await render(h(QuestionPanel, { state: st, onDraft }));
      for (const [i, text] of texts.entries()) {
        const q = m.container.querySelectorAll('.qp-q')[i];
        await click($(q, '.qp-opt.other'));
        await typeInto($<HTMLInputElement>(q, 'input.qp-other'), text);
      }
      return { m, drafts, to: (next: Partial<PendingQuestionState>) => m.rerender(h(QuestionPanel, { state: { ...st, ...next }, onDraft })) };
    };

    tally(await test('a question that goes away with Other answers typed leaves them in one note, a blank line between, that holds the drawer open', async () => {
      const { m, drafts, to } = await typed(['feature/x', 'only lint']);
      await to({ pending: null });
      assert.strictEqual(note(m.container), 'feature/x\n\nonly lint');
      assert.strictEqual(drafts.at(-1), true);
      await m.unmount();
    }));

    tally(await test('an accepted answer leaves no note, also when the poll drops the question before the answer is in', async () => {
      let accept: () => void = () => {};
      const submit = async (_a: QuestionAnswer[], onOk?: () => void) => { accept = onOk!; };
      const { m, drafts, to } = await typed(['feature/x'], { submit });
      await click($(m.container, '.qp-send'));
      await act(async () => accept());
      await to({ submit, phase: 'submitted' });
      await to({ submit, pending: null });
      assert.strictEqual(m.container.innerHTML, '');
      assert.strictEqual(drafts.at(-1), false);
      await m.unmount();

      const late = await typed(['feature/x'], { submit });
      await click($(late.m.container, '.qp-send'));
      await late.to({ submit, pending: null });
      assert.strictEqual(note(late.m.container), 'feature/x', 'not known to be accepted yet');
      await act(async () => accept());
      assert.strictEqual(late.m.container.innerHTML, '');
      await late.m.unmount();
    }));

    tally(await test('an accepted answer leaves the note of an older question alone, also when both read the same', async () => {
      let accept: () => void = () => {};
      const submit = async (_a: QuestionAnswer[], onOk?: () => void) => { accept = onOk!; };
      const { m, to } = await typed(['yes'], { submit });
      await to({ submit, pending: ask('q2', [pickOne]) });
      await click($(m.container, '.qp-opt.other'));
      await typeInto($<HTMLInputElement>(m.container, 'input.qp-other'), 'yes');
      await click($(m.container, '.qp-send'));
      await act(async () => accept());
      await to({ submit, pending: null });
      assert.strictEqual(note(m.container), 'yes');
      await m.unmount();
    }));

    tally(await test('a refused answer (404, 409) moves the text to a note at once, and it is still there when the question clears', async () => {
      const { m, drafts, to } = await typed(['feature/x']);
      await to({ phase: 'gone' });
      assert.strictEqual(note(m.container), 'feature/x');
      assert.strictEqual(drafts.at(-1), true);
      await to({ pending: null });
      assert.strictEqual(note(m.container), 'feature/x');
      await m.unmount();
    }));

    tally(await test('Discard drops the note and lets the drawer close; Copy puts the text on the clipboard and keeps it', async () => {
      const copied: string[] = [];
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => { copied.push(t); } } });
      const { m, drafts, to } = await typed(['feature/x']);
      await to({ pending: null });
      const button = (name: string) => [...m.container.querySelectorAll<HTMLButtonElement>('.qpanel.gone .qp-term')].find(b => b.textContent === name)!;
      await click(button('copy'));
      assert.deepStrictEqual(copied, ['feature/x']);
      assert.strictEqual(note(m.container), 'feature/x');
      await click(button('discard'));
      assert.strictEqual(m.container.innerHTML, '');
      assert.strictEqual(drafts.at(-1), false);
      await m.unmount();
    }));

    tally(await test('no note for only spaces, nor for text under an Other that is no longer picked', async () => {
      const spaces = await typed(['  ']);
      await spaces.to({ pending: null });
      assert.strictEqual(spaces.m.container.innerHTML, '');
      await spaces.m.unmount();
      const unpicked = await typed(['feature/x']);
      await click($(unpicked.m.container, '.qp-opt.other'));
      await unpicked.to({ pending: null });
      assert.strictEqual(unpicked.m.container.innerHTML, '');
      await unpicked.m.unmount();
    }));

    tally(await test('a question added under the same id starts unanswered, and tapping it picks it', async () => {
      const st = makeState({ pending: ask('q1', [pickOne]) }).state;
      const m = await render(h(QuestionPanel, { state: st }));
      await m.rerender(h(QuestionPanel, { state: { ...st, pending: ask('q1', [pickOne, pickAny]) } }));
      const send = $<HTMLButtonElement>(m.container, '.qp-send');
      await click(m.container.querySelectorAll('.qp-q')[0].querySelectorAll('.qp-opt')[0]);
      assert.strictEqual(send.disabled, true);
      const lint = m.container.querySelectorAll('.qp-q')[1].querySelectorAll('.qp-opt')[0];
      await click(lint);
      assert.strictEqual(lint.className, 'qp-opt on');
      assert.strictEqual(send.disabled, false);
      await m.unmount();
    }));

    tally(await test('questionDraftHeld: false with no question or once gone / submitted; counts only non-blank text behind a picked Other', () => {
      const q = ask('q1', [pickOne]);
      const typed = { 0: { picked: [OTHER], other: 'x' } };
      assert.strictEqual(questionDraftHeld(null, 'idle', typed), false);
      assert.strictEqual(questionDraftHeld(q, 'gone', typed), false);
      assert.strictEqual(questionDraftHeld(q, 'submitted', typed), false);
      assert.strictEqual(questionDraftHeld(q, 'submitting', typed), true);
      assert.strictEqual(questionDraftHeld(q, 'idle', { 0: { picked: [OTHER], other: '  ' } }), false);
      assert.strictEqual(questionDraftHeld(q, 'idle', { 0: { picked: ['main'], other: 'kept' } }), false);
    }));
  } finally {
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
