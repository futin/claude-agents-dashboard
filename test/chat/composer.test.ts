import assert from 'node:assert';

import { answeredBox, composerKey, composerKeyAction, imeComposing, latestNextStep, latestSuggestion, visibleSuggestion, type ComposerKeyEvent } from '../../client/src/lib/composer.js';
import type { ChatMessage, ChatToolCall } from '../../shared/types.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

function msg(uuid: string, role: 'user' | 'assistant', tools: ChatToolCall[] = [], extra: Partial<ChatMessage> = {}): ChatMessage {
  return { uuid, role, ts: null, text: uuid, textTruncated: false, tools, ...extra };
}
const sugg = { echo: 'Run option A', marker: 'go with A' };
const wrap = (suggestion?: string): ChatToolCall => ({ name: 'mcp__ccd_turn__wrap_up', detail: 'recap', ...(suggestion ? { suggestion } : {}) });

function key(k: string, mods: Partial<ComposerKeyEvent> = {}): ComposerKeyEvent {
  return { key: k, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false, ...mods };
}
const DESK = { touch: false, empty: false, suggestion: null };

export function run(): number {
  console.log('\n=== composer.ts ===\n');
  let p = 0, f = 0;

  /* ------------------------------------------------------ answeredBox */

  if (test('answeredBox: the newest box, written before the window a follow-up went to; a later or undated one is not', () => {
    const box = (ts: string | null): ChatMessage => ({
      uuid: String(ts), role: 'assistant', ts, text: '', textTruncated: false,
      tools: [{ name: 'mcp__ccd_turn__wrap_up', detail: '', nextStep: { ask: 'Ship?', choices: [], recommended: false } }]
    });
    const WINDOW = '2027-01-01T10:00:00.000Z', BEFORE = '2027-01-01T09:59:59.000Z', AFTER = '2027-01-01T10:05:00.000Z';
    assert.strictEqual(answeredBox([box(BEFORE)], WINDOW), true);
    assert.strictEqual(answeredBox([box(BEFORE)], null), false, 'nothing was sent');
    assert.strictEqual(answeredBox([box(BEFORE), box(AFTER)], WINDOW), false);
    assert.strictEqual(answeredBox([box(null)], WINDOW), false);
    assert.strictEqual(answeredBox([], WINDOW), false);
  })) p++; else f++;

  /* ------------------------------------------------------ latestNextStep */

  const step = (ask: string) => ({ ask, recommended: true, choices: [{ label: 'Yes', reply: 'Yes' }, { label: 'No', reply: 'No' }] });
  const wrapStep = (ask: string): ChatToolCall => ({ name: 'mcp__ccd_turn__wrap_up', detail: 'recap', nextStep: step(ask) });

  if (test('nextStep of the unanswered turn, read past its closing text message', () => {
    const page = [msg('u1', 'user'), msg('a1', 'assistant', [{ name: 'Bash', detail: '' }, wrapStep('Ship?')]), msg('a2', 'assistant')];
    assert.deepStrictEqual(latestNextStep(page), step('Ship?'));
  })) p++; else f++;

  if (test('nextStep: newest wrap_up of the turn wins; one without a nextStep is passed over', () => {
    const page = [msg('a1', 'assistant', [wrapStep('Old?')]), msg('a2', 'assistant', [wrapStep('New?'), wrap()])];
    assert.deepStrictEqual(latestNextStep(page), step('New?'));
  })) p++; else f++;

  if (test('nextStep: a user message after the wrap_up makes it stale', () => {
    assert.strictEqual(latestNextStep([msg('a1', 'assistant', [wrapStep('Ship?')]), msg('u1', 'user')]), null);
  })) p++; else f++;

  if (test('nextStep: no wrap_up, or an empty page → null', () => {
    assert.strictEqual(latestNextStep([msg('u1', 'user'), msg('a1', 'assistant', [], { suggestions: sugg })]), null);
    assert.strictEqual(latestNextStep([]), null);
  })) p++; else f++;

  /* ------------------------------------------------------ latestSuggestion */

  if (test('suggestion of the last turn, read past its closing text message', () => {
    const page = [msg('u1', 'user'), msg('a1', 'assistant', [{ name: 'Bash', detail: '' }, wrap('Open the PR.')]), msg('a2', 'assistant')];
    assert.strictEqual(latestSuggestion(page, 'echo'), 'Open the PR.');
  })) p++; else f++;

  if (test('a user message after the wrap_up makes it stale', () => {
    const page = [msg('a1', 'assistant', [wrap('Open the PR.')]), msg('u1', 'user'), msg('a2', 'assistant')];
    assert.strictEqual(latestSuggestion(page, 'echo'), null);
  })) p++; else f++;

  if (test('newest wrap_up of the turn wins; one without a suggestion is passed over', () => {
    assert.strictEqual(latestSuggestion([msg('a1', 'assistant', [wrap('old')]), msg('a2', 'assistant', [wrap('new')])], 'echo'), 'new');
    assert.strictEqual(latestSuggestion([msg('a1', 'assistant', [wrap('kept')]), msg('a2', 'assistant', [wrap()])], 'echo'), 'kept');
  })) p++; else f++;

  if (test('no wrap_up, or an empty page → null', () => {
    assert.strictEqual(latestSuggestion([], 'echo'), null);
    assert.strictEqual(latestSuggestion([msg('u1', 'user'), msg('a1', 'assistant', [{ name: 'Read', detail: '' }])], 'echo'), null);
  })) p++; else f++;

  if (test('wrap_up in the turn wins over a text suggestion in every mode, off included', () => {
    const page = [msg('u1', 'user'), msg('a1', 'assistant', [wrap('Open the PR.')]), msg('a2', 'assistant', [], { suggestions: sugg })];
    for (const src of ['off', 'echo', 'marker'] as const) assert.strictEqual(latestSuggestion(page, src), 'Open the PR.');
  })) p++; else f++;

  if (test('echo and marker read their own value off the same message; off yields null', () => {
    const page = [msg('u1', 'user'), msg('a1', 'assistant', [], { suggestions: sugg })];
    assert.strictEqual(latestSuggestion(page, 'echo'), 'Run option A');
    assert.strictEqual(latestSuggestion(page, 'marker'), 'go with A');
    assert.strictEqual(latestSuggestion(page, 'off'), null);
    assert.strictEqual(latestSuggestion([msg('a1', 'assistant', [], { suggestions: { echo: 'e' } })], 'marker'), null);
  })) p++; else f++;

  if (test('the newest text message without a suggestion hides an older one in the same turn', () => {
    const page = [msg('u1', 'user'), msg('a1', 'assistant', [], { suggestions: sugg }), msg('a2', 'assistant')];
    assert.strictEqual(latestSuggestion(page, 'echo'), null);
  })) p++; else f++;

  if (test('a tools-only message (empty text) after the closing text does not hide its suggestion', () => {
    const page = [msg('u1', 'user'), msg('a1', 'assistant', [], { suggestions: sugg }), msg('a2', 'assistant', [{ name: 'Read', detail: '' }], { text: '' })];
    assert.strictEqual(latestSuggestion(page, 'echo'), 'Run option A');
  })) p++; else f++;

  if (test('a user message after the suggestion makes it stale', () => {
    const page = [msg('a1', 'assistant', [], { suggestions: sugg }), msg('u1', 'user')];
    assert.strictEqual(latestSuggestion(page, 'echo'), null);
  })) p++; else f++;

  /* ----------------------------------------------------------- composerKey */

  if (test('Enter sends on a desktop keyboard, Ctrl/Cmd+Enter too', () => {
    assert.strictEqual(composerKey(key('Enter'), DESK), 'send');
    assert.strictEqual(composerKey(key('Enter', { metaKey: true }), DESK), 'send');
    assert.strictEqual(composerKey(key('Enter', { ctrlKey: true }), DESK), 'send');
  })) p++; else f++;

  if (test('Shift+Enter and Alt+Enter leave the newline to the browser', () => {
    assert.strictEqual(composerKey(key('Enter', { shiftKey: true }), DESK), null);
    assert.strictEqual(composerKey(key('Enter', { altKey: true }), DESK), null);
  })) p++; else f++;

  if (test('Enter on a touch device is a newline', () => {
    assert.strictEqual(composerKey(key('Enter'), { ...DESK, touch: true }), null);
  })) p++; else f++;

  if (test('IME composition swallows nothing — not Enter, not Tab', () => {
    assert.strictEqual(composerKey(key('Enter', { isComposing: true }), DESK), null);
    assert.strictEqual(composerKey(key('Tab', { isComposing: true }), { touch: false, empty: true, suggestion: 's' }), null);
  })) p++; else f++;

  if (test('Tab accepts only an offered suggestion into an empty box', () => {
    assert.strictEqual(composerKey(key('Tab'), { touch: false, empty: true, suggestion: 's' }), 'accept');
    assert.strictEqual(composerKey(key('Tab'), { touch: false, empty: false, suggestion: 's' }), null);
    assert.strictEqual(composerKey(key('Tab'), { touch: false, empty: true, suggestion: null }), null);
  })) p++; else f++;

  if (test('Shift+Tab (and modified Tab) keeps moving focus', () => {
    for (const mod of ['shiftKey', 'altKey', 'ctrlKey', 'metaKey'] as const) {
      assert.strictEqual(composerKey(key('Tab', { [mod]: true }), { touch: false, empty: true, suggestion: 's' }), null, mod);
    }
  })) p++; else f++;

  if (test('other keys do nothing', () => {
    assert.strictEqual(composerKey(key('a'), { touch: false, empty: true, suggestion: 's' }), null);
  })) p++; else f++;

  /* --------------------------------------------------- visibleSuggestion */

  if (test('visibleSuggestion: hidden only behind a choice list that recommends nothing', () => {
    const choices = [{ label: 'A', reply: 'a' }];
    assert.strictEqual(visibleSuggestion('x', null), 'x');
    assert.strictEqual(visibleSuggestion('x', { ask: 'q', recommended: false, choices }), null);
    assert.strictEqual(visibleSuggestion('x', { ask: 'q', recommended: true, choices }), 'x');
    assert.strictEqual(visibleSuggestion('x', { ask: 'q', recommended: false, choices: [] }), 'x');
    assert.strictEqual(visibleSuggestion(null, null), null);
  })) p++; else f++;

  if (test('imeComposing: isComposing or Safari\'s keyCode 229 counts as composing', () => {
    assert.strictEqual(imeComposing(false, 229), true);
    assert.strictEqual(imeComposing(true, 13), true);
    assert.strictEqual(imeComposing(false, 13), false);
    assert.strictEqual(imeComposing(false, 0), false);
  })) p++; else f++;

  if (test('composerKeyAction: null keeps the key; send needs canSend, accept needs a suggestion, otherwise the key is swallowed', () => {
    assert.strictEqual(composerKeyAction(null, { suggestion: 'x', canSend: true }), null);
    assert.strictEqual(composerKeyAction('send', { suggestion: null, canSend: true }), 'send');
    // Enter while the send button is disabled inserts no newline.
    assert.strictEqual(composerKeyAction('send', { suggestion: null, canSend: false }), 'swallow');
    assert.strictEqual(composerKeyAction('accept', { suggestion: 'yes', canSend: false }), 'accept');
    assert.strictEqual(composerKeyAction('accept', { suggestion: null, canSend: true }), 'swallow');
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
