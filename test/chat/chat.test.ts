import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CHAT_MAX_WINDOW_BYTES, CHAT_WINDOW_BYTES, NO_CAPS, TEXT_CAP, TOOL_BODY_CAP,
  parseChatRecord, readChatAfter, readChatBefore, readChatTail
} from '../../server/lib/chat.js';
// The real producer of the remote-message wrapper, so the unwrap tests are a
// round trip through the same path a drawer follow-up takes.
import { composeReason } from '../../server/lib/messages.js';
import type { ChatMessage } from '../../shared/types.js';
import { bytesRead } from '../fs-bytes.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

function tmpFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cad-chat-'));
  return path.join(dir, 'x.jsonl');
}

function userRec(uuid: string, text: unknown, extra: Record<string, unknown> = {}) {
  return { uuid, type: 'user', timestamp: '2026-07-01T10:00:00Z', ...extra, message: { role: 'user', content: text } };
}
function asstRec(uuid: string, content: unknown[], extra: Record<string, unknown> = {}) {
  return { uuid, type: 'assistant', timestamp: '2026-07-01T10:00:01Z', ...extra, message: { role: 'assistant', content } };
}

/** Write records as JSONL and return the file path. */
function writeJsonl(records: unknown[], trailingNewline = true): string {
  const file = tmpFile();
  fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + (trailingNewline ? '\n' : ''));
  return file;
}

export function run(): number {
  console.log('\n=== chat.ts ===\n');
  let p = 0, f = 0;

  /* ---------------------------------------------- parseChatRecord: reply suggestions */

  if (test('assistant text ending in a marker: comment stripped from text, suggestions.marker set', () => {
    const m = parseChatRecord(asstRec('a1', [{ type: 'text', text: 'All done.\n\n<!-- suggest: Ship it -->' }]))!;
    assert.strictEqual(m.text, 'All done.');
    assert.strictEqual(m.suggestions?.marker, 'Ship it');
    assert.strictEqual(m.suggestions?.echo, undefined);
  })) p++; else f++;

  if (test('assistant text with an offer and a marker: both suggestion sources set, marker stripped from text', () => {
    const m = parseChatRecord(asstRec('a1', [{ type: 'text', text: 'Should I push?\n<!-- suggest: Yes, push -->' }]))!;
    assert.strictEqual(m.text, 'Should I push?');
    assert.deepStrictEqual(m.suggestions, { echo: 'Push', marker: 'Yes, push' });
  })) p++; else f++;

  if (test('assistant text ending in Should I go ahead? sets suggestions.echo', () => {
    const m = parseChatRecord(asstRec('a1', [{ type: 'text', text: 'Plan is ready.\n\nShould I go ahead?' }]))!;
    assert.strictEqual(m.suggestions?.echo, 'Go ahead');
    assert.strictEqual(m.text, 'Plan is ready.\n\nShould I go ahead?');
  })) p++; else f++;

  if (test('a closing question past caps.text still yields the echo suggestion', () => {
    const m = parseChatRecord(asstRec('a1', [{ type: 'text', text: 'x'.repeat(500) + '\n\nShould I go ahead?' }]), { text: 100, toolBody: 100 })!;
    assert.strictEqual(m.textTruncated, true);
    assert.strictEqual(m.text.length, 100);
    assert.strictEqual(m.suggestions?.echo, 'Go ahead');
  })) p++; else f++;

  if (test('a user record never gets suggestions, a record with neither has no suggestions key', () => {
    assert.ok(!('suggestions' in parseChatRecord(userRec('u1', 'Should I go ahead?'))!));
    assert.ok(!('suggestions' in parseChatRecord(asstRec('a1', [{ type: 'text', text: 'Pushed the branch.' }]))!));
  })) p++; else f++;

  if (test('an assistant record that is only a marker and has no tools is dropped', () => {
    assert.strictEqual(parseChatRecord(asstRec('a1', [{ type: 'text', text: '<!-- suggest: Yes -->' }])), null);
  })) p++; else f++;

  /* ---------------------------------------------- parseChatRecord (pure) */

  if (test('user record with string content', () => {
    const m = parseChatRecord(userRec('u1', 'hello there'))!;
    assert.strictEqual(m.role, 'user');
    assert.strictEqual(m.text, 'hello there');
    assert.strictEqual(m.uuid, 'u1');
    assert.strictEqual(m.ts, '2026-07-01T10:00:00Z');
    assert.deepStrictEqual(m.tools, []);
    assert.strictEqual(m.textTruncated, false);
  })) p++; else f++;

  if (test('user record with text blocks', () => {
    const m = parseChatRecord(userRec('u1', [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }]))!;
    assert.strictEqual(m.text, 'one\ntwo');
  })) p++; else f++;

  if (test('tool_result-only user record dropped', () => {
    const rec = userRec('u1', [{ type: 'tool_result', tool_use_id: 't1', content: 'a 40KB blob' }]);
    assert.strictEqual(parseChatRecord(rec), null);
  })) p++; else f++;

  if (test('assistant text + thinking + tool_use → text and tool list', () => {
    const m = parseChatRecord(asstRec('a1', [
      { type: 'thinking', thinking: 'internal musings' },
      { type: 'text', text: 'Reading the file.' },
      { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/tmp/a.ts' } },
      { type: 'tool_use', id: 't2', name: 'Task', input: { subagent_type: 'Explore', description: 'find X' } }
    ]))!;
    assert.strictEqual(m.text, 'Reading the file.'); // thinking is not text
    assert.deepStrictEqual(m.tools, [
      { name: 'Read', detail: '/tmp/a.ts' },
      { name: 'Task', detail: 'Explore: find X' }
    ]);
  })) p++; else f++;

  if (test('thinking-only assistant record dropped', () => {
    assert.strictEqual(parseChatRecord(asstRec('a1', [{ type: 'thinking', thinking: 'hmm' }])), null);
  })) p++; else f++;

  if (test('sidechain and meta records dropped', () => {
    assert.strictEqual(parseChatRecord(userRec('u1', 'sub', { isSidechain: true })), null);
    assert.strictEqual(parseChatRecord(userRec('u2', 'meta', { isMeta: true })), null);
  })) p++; else f++;

  if (test('remote follow-up unwrapped to plain user text', () => {
    const rec = userRec('u1', 'Stop hook feedback:\n' + composeReason('Hello from the browser'), { isMeta: true });
    const m = parseChatRecord(rec)!;
    assert.strictEqual(m.role, 'user');
    assert.strictEqual(m.text, 'Hello from the browser');
    assert.deepStrictEqual(m.tools, []);
  })) p++; else f++;

  if (test('remote follow-up keeps its own line breaks', () => {
    const typed = 'first line\n\nthird line';
    const rec = userRec('u1', 'Stop hook feedback:\n' + composeReason(typed), { isMeta: true });
    assert.strictEqual(parseChatRecord(rec)!.text, typed);
  })) p++; else f++;

  if (test('meta records that are not remote follow-ups stay dropped', () => {
    for (const content of [
      'Stop hook feedback:\nsome other hook blocked the stop',
      'The user is away from the terminal and sent this follow-up from the dashboard; treat it as their next message:\ntruncated',
      composeReason('trailing text was appended') + '\nextra'
    ]) {
      assert.strictEqual(parseChatRecord(userRec('u1', content, { isMeta: true })), null, content.slice(0, 40));
    }
  })) p++; else f++;

  if (test('non-conversational records dropped', () => {
    for (const rec of [
      { type: 'last-prompt', lastPrompt: 'x' },
      { type: 'custom-title', customTitle: 'My session' },
      { type: 'queue-operation', operation: 'add' },
      { type: 'attachment', attachment: {} },
      { type: 'system', subtype: 'hook', content: 'hook ran' },
      null, 'nope', 42
    ]) {
      assert.strictEqual(parseChatRecord(rec), null, JSON.stringify(rec));
    }
  })) p++; else f++;

  if (test('api-request-blob replays dropped, real records beside them kept', () => {
    // Claude Code 2.1.302 replays each API request's turns as `type: "api-request-blob"` records — same role and content, no uuid, no timestamp.
    const blobUser = { type: 'api-request-blob', sessionId: 's', hash: 'h1', message: { role: 'user', content: 'did you get double message?' } };
    const blobAsst = { type: 'api-request-blob', sessionId: 's', hash: 'h2', message: { role: 'assistant', content: [
      { type: 'text', text: 'earlier reply' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }
    ] } };
    assert.strictEqual(parseChatRecord(blobUser), null);
    assert.strictEqual(parseChatRecord(blobAsst), null);
    const file = writeJsonl([userRec('u1', 'did you get double message?'), blobUser, blobAsst, asstRec('a1', [{ type: 'text', text: 'No.' }])]);
    assert.deepStrictEqual(readChatTail(file)!.messages.map(m => m.uuid), ['u1', 'a1']);
  })) p++; else f++;

  if (test('system-reminder spans stripped; reminder-only record dropped', () => {
    const m = parseChatRecord(userRec('u1', 'real ask\n<system-reminder>\nnoise\n</system-reminder>'))!;
    assert.strictEqual(m.text, 'real ask');
    assert.strictEqual(parseChatRecord(userRec('u2', '<system-reminder>only noise</system-reminder>')), null);
  })) p++; else f++;

  if (test('over-cap text truncated with flag', () => {
    const m = parseChatRecord(userRec('u1', 'x'.repeat(TEXT_CAP + 500)))!;
    assert.strictEqual(m.text.length, TEXT_CAP);
    assert.strictEqual(m.textTruncated, true);
  })) p++; else f++;

  if (test('NO_CAPS keeps the whole message text', () => {
    const long = 'x'.repeat(TEXT_CAP + 500);
    const m = parseChatRecord(userRec('u1', long), NO_CAPS)!;
    assert.strictEqual(m.text, long);
    assert.strictEqual(m.textTruncated, false);
  })) p++; else f++;

  if (test('NO_CAPS keeps the whole tool body', () => {
    const plan = 'p'.repeat(TOOL_BODY_CAP + 5);
    const m = parseChatRecord(asstRec('a1', [
      { type: 'tool_use', id: 't1', name: 'ExitPlanMode', input: { plan } }
    ]), NO_CAPS)!;
    assert.strictEqual(m.tools[0].body, plan);
    assert.strictEqual('bodyTruncated' in m.tools[0], false);
  })) p++; else f++;

  if (test('tool-only assistant record kept (no text)', () => {
    const m = parseChatRecord(asstRec('a1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { description: 'run tests' } }]))!;
    assert.strictEqual(m.text, '');
    assert.deepStrictEqual(m.tools, [{ name: 'Bash', detail: 'run tests' }]);
  })) p++; else f++;

  if (test('ExitPlanMode carries the full plan as body', () => {
    const plan = '# Plan\n\n- step one\n- step two';
    const m = parseChatRecord(asstRec('a1', [{ type: 'tool_use', id: 't1', name: 'ExitPlanMode', input: { plan } }]))!;
    assert.deepStrictEqual(m.tools, [{ name: 'ExitPlanMode', detail: plan.slice(0, 80), body: plan }]);
  })) p++; else f++;

  /* wrap_up's first button → the composer's Tab suggestion */
  const wrapUp = (input: unknown) =>
    parseChatRecord(asstRec('a1', [{ type: 'tool_use', id: 't1', name: 'mcp__ccd_turn__wrap_up', input }]))!.tools[0];

  if (test('wrap_up: first reply button\'s message becomes the suggestion', () => {
    const t = wrapUp({ recap: 'Done.', ask: 'Ship?', actions: [
      { label: 'Yes, ship', message: '  Go ahead and open the PR.  ' }, { label: 'Not now' }
    ] });
    assert.strictEqual(t.suggestion, 'Go ahead and open the PR.');
  })) p++; else f++;

  if (test('wrap_up: a label-only first button suggests its label', () => {
    assert.strictEqual(wrapUp({ recap: 'r', actions: [{ label: 'Fix 2 instead' }] }).suggestion, 'Fix 2 instead');
    assert.strictEqual(wrapUp({ recap: 'r', actions: [{ label: 'Retry', message: '   ' }] }).suggestion, 'Retry');
  })) p++; else f++;

  if (test('wrap_up: an app action first suggests nothing — never the "Not now" behind it', () => {
    const t = wrapUp({ recap: 'r', actions: [{ action: 'commit' }, { label: 'Not now', message: 'Leave it uncommitted.' }] });
    assert.strictEqual('suggestion' in t, false);
  })) p++; else f++;

  if (test('wrap_up: no usable button → no suggestion field', () => {
    for (const input of [undefined, { recap: 'r' }, { actions: [] }, { actions: 'x' }, { actions: [null] }, { actions: [{ label: 42 }] }, { actions: [{ label: '  ' }] }]) {
      assert.strictEqual('suggestion' in wrapUp(input), false, JSON.stringify(input));
    }
  })) p++; else f++;

  /* wrap_up's whole box → nextStep (the drawer's choice list) and a markdown body (#794) */
  if (test('wrap_up: ask and every reply button become nextStep, in order', () => {
    const t = wrapUp({ recap: 'r', ask: '  Use fix round 2?  ', actions: [
      { label: 'Yes, fix them' }, { label: 'Important only', message: 'Fix only the Important.' }
    ] });
    assert.deepStrictEqual(t.nextStep, { ask: 'Use fix round 2?', recommended: true, choices: [
      { label: 'Yes, fix them', reply: 'Yes, fix them' }, { label: 'Important only', reply: 'Fix only the Important.' }
    ] });
  })) p++; else f++;

  if (test('wrap_up: body shows the ask and each button, the first marked Recommended once', () => {
    const t = wrapUp({ recap: 'the recap', ask: 'Use fix round 2?', actions: [
      { label: 'Yes, fix them' }, { label: 'Important only', message: 'Fix only the Important.' }
    ] });
    assert.ok(t.body!.includes('**Use fix round 2?**'), t.body);
    assert.ok(t.body!.includes('- **Yes, fix them** (Recommended)'), t.body);
    assert.ok(t.body!.includes('- **Important only** — Fix only the Important.'), t.body);
    assert.strictEqual(t.body!.split('Recommended').length - 1, 1);
    assert.ok(!t.body!.includes('the recap'), 'recap stays out: the closing text already says it');
  })) p++; else f++;

  if (test('wrap_up: an app-action button is left out of choices; a later reply button is still offered', () => {
    const t = wrapUp({ recap: 'r', ask: 'Commit?', actions: [{ action: 'commit', label: 'Commit' }, { label: 'Not now', message: 'Leave it uncommitted.' }] });
    assert.deepStrictEqual(t.nextStep, { ask: 'Commit?', recommended: false, choices: [{ label: 'Not now', reply: 'Leave it uncommitted.' }] });
    assert.strictEqual('suggestion' in t, false);
    assert.ok(t.body!.includes('- **Not now** — Leave it uncommitted.'), t.body);
    assert.ok(!t.body!.includes('Recommended'), 'the Recommended mark is the first button\'s, never a fallback');
  })) p++; else f++;

  if (test('wrap_up: an ask with no reply button keeps the question; no ask and no reply button → neither field', () => {
    const asked = wrapUp({ recap: 'r', ask: 'Ship?', actions: [{ action: 'commit' }] });
    assert.deepStrictEqual(asked.nextStep, { ask: 'Ship?', recommended: false, choices: [] });
    assert.ok(asked.body!.includes('**Ship?**'));
    for (const input of [undefined, { recap: 'r' }, { recap: 'r', ask: '   ', actions: [{ action: 'commit' }] }, { actions: [{ label: '  ' }] }]) {
      const t = wrapUp(input);
      assert.strictEqual('nextStep' in t, false, JSON.stringify(input));
      assert.strictEqual('body' in t, false, JSON.stringify(input));
    }
  })) p++; else f++;

  if (test('suggestion only rides the wrap_up tool, not a lookalike input', () => {
    const m = parseChatRecord(asstRec('a1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { ask: 'q', actions: [{ label: 'x', message: 'y' }] } }]))!;
    assert.strictEqual('suggestion' in m.tools[0], false);
    assert.strictEqual('nextStep' in m.tools[0], false);
  })) p++; else f++;

  if (test('over-cap plan body truncated with flag', () => {
    const m = parseChatRecord(asstRec('a1', [
      { type: 'tool_use', id: 't1', name: 'ExitPlanMode', input: { plan: 'p'.repeat(TOOL_BODY_CAP + 5) } }
    ]))!;
    assert.strictEqual(m.tools[0].body!.length, TOOL_BODY_CAP);
    assert.strictEqual(m.tools[0].bodyTruncated, true);
  })) p++; else f++;

  if (test('ExitPlanMode without a usable plan falls back to a plain tool line', () => {
    for (const input of [undefined, {}, { plan: 42 }, { plan: '   ' }]) {
      const m = parseChatRecord(asstRec('a1', [{ type: 'tool_use', id: 't1', name: 'ExitPlanMode', input }]))!;
      assert.strictEqual('body' in m.tools[0], false, JSON.stringify(input));
    }
  })) p++; else f++;

  if (test('AskUserQuestion composes questions + options as body', () => {
    const m = parseChatRecord(asstRec('a1', [{
      type: 'tool_use', id: 't1', name: 'AskUserQuestion', input: {
        questions: [
          {
            question: 'Which auth method?', header: 'Auth', multiSelect: false,
            options: [{ label: 'OAuth', description: 'redirect flow' }, { label: 'JWT' }]
          },
          { question: 'Deploy now?' }
        ]
      }
    }]))!;
    assert.strictEqual(m.tools[0].name, 'AskUserQuestion');
    assert.strictEqual(
      m.tools[0].body,
      '**Auth** — Which auth method?\n- **OAuth** — redirect flow\n- **JWT**\n\nDeploy now?'
    );
  })) p++; else f++;

  if (test('AskUserQuestion with malformed questions falls back to a plain tool line', () => {
    for (const input of [{}, { questions: 'x' }, { questions: [] }, { questions: [{ header: 'H' }] }]) {
      const m = parseChatRecord(asstRec('a1', [{ type: 'tool_use', id: 't1', name: 'AskUserQuestion', input }]))!;
      assert.strictEqual('body' in m.tools[0], false, JSON.stringify(input));
    }
  })) p++; else f++;

  if (test('missing uuid falls back to a unique offset key', () => {
    const file = writeJsonl([{ type: 'user', message: { role: 'user', content: 'a' } }, { type: 'user', message: { role: 'user', content: 'b' } }]);
    const ids = readChatTail(file)!.messages.map(m => m.uuid);
    assert.deepStrictEqual(ids, ['off:0', 'off:' + (JSON.stringify({ type: 'user', message: { role: 'user', content: 'a' } }).length + 1)]);
  })) p++; else f++;

  if (test('every reader threads the caps through to the records', () => {
    const long = 'y'.repeat(TEXT_CAP + 500);
    const file = writeJsonl([userRec('u0', 'short'), userRec('u1', long)]);

    for (const [what, page] of [
      ['tail', readChatTail(file, 100, NO_CAPS)!],
      ['after', readChatAfter(file, 0, NO_CAPS)!],
      ['before', readChatBefore(file, fs.statSync(file).size, 100, NO_CAPS)!]
    ] as const) {
      const m = page.messages.find(x => x.uuid === 'u1')!;
      assert.strictEqual(m.text, long, what);
      assert.strictEqual(m.textTruncated, false, what);
    }
    // Default (no caps argument) still truncates — the toggle is opt-in.
    const capped = readChatTail(file)!.messages.find(x => x.uuid === 'u1')!;
    assert.strictEqual(capped.text.length, TEXT_CAP);
    assert.strictEqual(capped.textTruncated, true);
  })) p++; else f++;

  /* ---------------------------------------------- paging / offset math */

  if (test('tail returns the newest `limit` messages, oldest-first', () => {
    const file = writeJsonl(Array.from({ length: 25 }, (_, i) => userRec('u' + i, 'msg ' + i)));
    const page = readChatTail(file, 10)!;
    assert.strictEqual(page.messages.length, 10);
    assert.deepStrictEqual(page.messages.map(m => m.text), Array.from({ length: 10 }, (_, i) => 'msg ' + (15 + i)));
    assert.strictEqual(page.hasMore, true);
    assert.strictEqual(page.cursor, fs.statSync(file).size);
  })) p++; else f++;

  if (test('before-page joins the tail with no gap and no duplicate', () => {
    const file = writeJsonl(Array.from({ length: 25 }, (_, i) => userRec('u' + i, 'msg ' + i)));
    const tail = readChatTail(file, 10)!;
    const older = readChatBefore(file, tail.headOffset, 10)!;
    assert.deepStrictEqual(older.messages.map(m => m.text), Array.from({ length: 10 }, (_, i) => 'msg ' + (5 + i)));
    assert.strictEqual(older.cursor, 0); // backward pages never move the live cursor
    const first = readChatBefore(file, older.headOffset, 10)!;
    assert.deepStrictEqual(first.messages.map(m => m.text), ['msg 0', 'msg 1', 'msg 2', 'msg 3', 'msg 4']);
    assert.strictEqual(first.headOffset, 0);
    assert.strictEqual(first.hasMore, false);
    assert.deepStrictEqual(readChatBefore(file, 0, 10)!.messages, []);
  })) p++; else f++;

  if (test('walking back over a file larger than one window loses nothing', () => {
    // ~1.2 KB per record → comfortably more than one CHAT_WINDOW_BYTES window.
    const pad = 'x'.repeat(1200);
    const count = 700;
    const file = writeJsonl(Array.from({ length: count }, (_, i) => userRec('u' + i, i + ' ' + pad)));
    assert.ok(fs.statSync(file).size > CHAT_WINDOW_BYTES, 'fixture must exceed one window');

    const collected: ChatMessage[] = [];
    let page = readChatTail(file, 100)!;
    collected.unshift(...page.messages);
    let guard = 0;
    while (page.hasMore) {
      if (++guard > 100) throw new Error('paging did not terminate');
      page = readChatBefore(file, page.headOffset, 100)!;
      collected.unshift(...page.messages);
    }
    assert.strictEqual(collected.length, count);
    assert.deepStrictEqual(collected.map(m => m.uuid), Array.from({ length: count }, (_, i) => 'u' + i));
  })) p++; else f++;

  // A Read of a screenshot lands as one tool_result record of base64 — observed at 1.35 MB,
  // four in a row. Such a record renders nothing, and one alone outgrows a whole window.
  const imageRec = (uuid: string, bytes: number) => userRec(uuid, [{
    type: 'tool_result', tool_use_id: 't-' + uuid,
    content: [{ type: 'image', source: { type: 'base64', data: 'A'.repeat(bytes) } }]
  }]);
  /** Tail, then every older page, oldest-first — what the drawer shows after loading it all. */
  function walkAll(file: string): ChatMessage[] {
    const collected: ChatMessage[] = [];
    let page = readChatTail(file, 100)!;
    collected.unshift(...page.messages);
    let guard = 0;
    while (page.hasMore) {
      if (++guard > 100) throw new Error('paging did not terminate');
      page = readChatBefore(file, page.headOffset, 100)!;
      collected.unshift(...page.messages);
    }
    return collected;
  }

  if (test('tail behind records larger than a window still shows the messages before them', () => {
    const file = writeJsonl([
      userRec('u0', 'look at scr9'),
      asstRec('a0', [{ type: 'text', text: 'opening it' }]),
      imageRec('i0', CHAT_WINDOW_BYTES + 1000),
      imageRec('i1', CHAT_WINDOW_BYTES / 2)
    ]);
    const page = readChatTail(file)!;
    assert.deepStrictEqual(page.messages.map(m => m.uuid), ['u0', 'a0']);
    assert.strictEqual(page.hasMore, false);
    assert.strictEqual(page.cursor, fs.statSync(file).size);
  })) p++; else f++;

  if (test('an older page ending behind oversized records reaches past them', () => {
    const file = writeJsonl([
      userRec('u0', 'first'),
      imageRec('i0', CHAT_WINDOW_BYTES * 2),
      userRec('u1', 'second')
    ]);
    const tail = readChatTail(file)!;
    assert.deepStrictEqual(tail.messages.map(m => m.uuid), ['u1']);
    const older = readChatBefore(file, tail.headOffset)!;
    assert.deepStrictEqual(older.messages.map(m => m.uuid), ['u0']);
    assert.strictEqual(older.hasMore, false);
  })) p++; else f++;

  if (test('a record past the widening ceiling is skipped without losing the rest', () => {
    const file = writeJsonl([
      userRec('u0', 'before'),
      imageRec('i0', CHAT_MAX_WINDOW_BYTES + 1000),
      userRec('u1', 'middle'),
      imageRec('i1', CHAT_MAX_WINDOW_BYTES + 1000)
    ]);
    const tail = readChatTail(file)!;
    assert.deepStrictEqual(tail.messages, []);
    assert.strictEqual(tail.hasMore, true);
    assert.deepStrictEqual(walkAll(file).map(m => m.uuid), ['u0', 'u1']);
  })) p++; else f++;

  // A widening pass re-reads and re-parses nothing an earlier pass settled (#807).
  const onFile = (file: string) => (p: string) => p === file;
  /** One message behind enough screenshots to push the window to its ceiling without reaching it. */
  const twelveImages = () => writeJsonl([
    userRec('u0', 'look at these'),
    ...Array.from({ length: 12 }, (_, i) => imageRec('i' + i, 1_000_000))
  ]);

  if (test('a tail that widens to the ceiling reads each byte once', () => {
    const file = twelveImages();
    const { result, bytes } = bytesRead(() => readChatTail(file)!, onFile(file));
    assert.deepStrictEqual(result.messages, []);
    assert.strictEqual(result.cursor, fs.statSync(file).size);
    assert.strictEqual(CHAT_MAX_WINDOW_BYTES, 8388608);
    assert.strictEqual(bytes, CHAT_MAX_WINDOW_BYTES);
  })) p++; else f++;

  if (test('an older page that widens to the ceiling reads each byte once', () => {
    const file = twelveImages();
    const { result, bytes } = bytesRead(() => readChatBefore(file, fs.statSync(file).size)!, onFile(file));
    assert.deepStrictEqual(result.messages, []);
    assert.strictEqual(result.hasMore, true);
    assert.strictEqual(bytes, CHAT_MAX_WINDOW_BYTES);
  })) p++; else f++;

  if (test('a tail that widens until it reaches a message reads at most the file', () => {
    const file = writeJsonl([
      userRec('u0', 'look at these'),
      ...Array.from({ length: 4 }, (_, i) => imageRec('i' + i, 1_350_000))
    ]);
    const size = fs.statSync(file).size;
    const { result, bytes } = bytesRead(() => readChatTail(file)!, onFile(file));
    assert.deepStrictEqual(result.messages.map(m => m.uuid), ['u0']);
    assert.strictEqual(result.cursor, size);
    assert.ok(bytes <= size, `read ${bytes} of ${size}`);
  })) p++; else f++;

  if (test('a widening tail parses each line once', () => {
    const file = twelveImages();
    const origParse = JSON.parse;
    let calls = 0;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => { calls++; return origParse(...args); }) as typeof JSON.parse;
    try { readChatTail(file); } finally { JSON.parse = origParse; }
    assert.strictEqual(calls, 8); // whole 1,000,000-character lines in the 8 MB window
  })) p++; else f++;

  if (test('widening past a half-written last record leaves the cursor at its start', () => {
    // The small image gives the first pass a line start of its own, so the last pass ends before the half-written record.
    const file = writeJsonl([userRec('u0', 'first'), imageRec('i0', CHAT_WINDOW_BYTES + 1000), imageRec('i1', 100)]);
    const lastStart = fs.statSync(file).size;
    const line = JSON.stringify(userRec('u1', 'still being written')) + '\n';
    fs.appendFileSync(file, line.slice(0, 40));
    const tail = readChatTail(file)!;
    assert.deepStrictEqual(tail.messages.map(m => m.uuid), ['u0']);
    assert.strictEqual(tail.cursor, lastStart);
    fs.appendFileSync(file, line.slice(40));
    assert.deepStrictEqual(readChatAfter(file, tail.cursor)!.messages.map(m => m.uuid), ['u1']);
  })) p++; else f++;

  if (test('a multibyte record spanning several passes comes back exact', () => {
    // Window starts are measured from EOF, so the padding goes after the characters: it is what moves them across a seam.
    for (const pad of ['', 'x', 'xx']) {
      const text = '描'.repeat(CHAT_WINDOW_BYTES) + pad;
      const page = readChatTail(writeJsonl([userRec('u0', text)]), 100, NO_CAPS)!;
      assert.strictEqual(page.messages.length, 1);
      assert.ok(page.messages[0].text === text, `text differs with ${pad.length} bytes of padding`);
    }
  })) p++; else f++;

  if (test('a file that shrinks between two passes yields an empty page, then a reset', () => {
    const file = twelveImages();
    const size = fs.statSync(file).size;
    const origRead = fs.readSync;
    let reads = 0;
    (fs as any).readSync = (...args: any[]) => {
      const n = (origRead as any)(...args);
      if (reads++ === 0) fs.truncateSync(file, size - CHAT_WINDOW_BYTES - 1000); // inside the second pass's range
      return n;
    };
    let page;
    try { page = readChatTail(file)!; } finally { fs.readSync = origRead; }
    assert.strictEqual(reads, 2); // the short read ends the widening
    assert.deepStrictEqual(page.messages, []);
    assert.strictEqual(page.cursor, size);
    assert.strictEqual(readChatAfter(file, page.cursor)!.reset, true);
  })) p++; else f++;

  if (test('after-appends equal the whole-file parse (odd chunks, multibyte)', () => {
    const records = [
      userRec('u1', 'emoji 🚀🔥 描述'),
      asstRec('a1', [{ type: 'text', text: 'ok 🚀' }, { type: 'tool_use', id: 't1', name: 'Grep', input: { pattern: 'foo' } }]),
      userRec('u2', [{ type: 'tool_result', tool_use_id: 't1', content: 'noise' }]),
      userRec('u3', 'next question 描述')
    ];
    const oracleFile = writeJsonl(records);
    const oracle = readChatTail(oracleFile, 1000)!.messages;

    const file = tmpFile();
    fs.writeFileSync(file, '');
    const buf = Buffer.from(records.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const seen: ChatMessage[] = [];
    let cursor = 0;
    for (let off = 0; off < buf.length; off += 7) {
      fs.appendFileSync(file, buf.subarray(off, Math.min(off + 7, buf.length)));
      const page = readChatAfter(file, cursor)!;
      seen.push(...page.messages);
      cursor = page.cursor;
    }
    assert.deepStrictEqual(seen, oracle);
    assert.strictEqual(cursor, fs.statSync(file).size);
    assert.deepStrictEqual(readChatAfter(file, cursor)!.messages, []); // idle poll is empty
  })) p++; else f++;

  if (test('final record without trailing newline is included', () => {
    const file = writeJsonl([userRec('u1', 'a'), userRec('u2', 'b')], false);
    assert.deepStrictEqual(readChatTail(file)!.messages.map(m => m.text), ['a', 'b']);
    assert.strictEqual(readChatTail(file)!.cursor, fs.statSync(file).size);
  })) p++; else f++;

  if (test('half a line is not consumed until it completes', () => {
    const file = tmpFile();
    const line = JSON.stringify(userRec('u1', 'partial')) + '\n';
    fs.writeFileSync(file, line.slice(0, 20));
    const first = readChatAfter(file, 0)!;
    assert.deepStrictEqual(first.messages, []);
    assert.strictEqual(first.cursor, 0); // nothing consumed
    fs.appendFileSync(file, line.slice(20));
    const second = readChatAfter(file, first.cursor)!;
    assert.deepStrictEqual(second.messages.map(m => m.text), ['partial']);
  })) p++; else f++;

  if (test('unparseable lines are skipped but still consumed', () => {
    const file = tmpFile();
    fs.writeFileSync(file, 'not json\n' + JSON.stringify(userRec('u1', 'a')) + '\n');
    const page = readChatTail(file)!;
    assert.deepStrictEqual(page.messages.map(m => m.text), ['a']);
    assert.strictEqual(page.cursor, fs.statSync(file).size);
  })) p++; else f++;

  // The live tail is capped like the other two reads (#486). A small injected cap keeps
  // these fixtures small; the oversized-record case below runs at the real cap.
  const AFTER_CAP = 1000;
  const manyRecords = Array.from({ length: 40 }, (_, i) => userRec('m' + i, 'message number ' + i + ' 描述'));

  if (test('after=0 on a file larger than the cap reads at most the cap', () => {
    const file = writeJsonl(manyRecords);
    const size = fs.statSync(file).size;
    assert.ok(size > AFTER_CAP + 200);
    const page = readChatAfter(file, 0, undefined, AFTER_CAP)!;
    assert.ok(page.cursor > 0 && page.cursor <= AFTER_CAP && page.cursor < size, `cursor ${page.cursor}`);
    assert.strictEqual(fs.readFileSync(file)[page.cursor - 1], 0x0a); // a line start
    const lineEnds: number[] = [];
    let end = 0;
    for (const r of manyRecords) lineEnds.push(end += Buffer.byteLength(JSON.stringify(r) + '\n'));
    const oracle = readChatTail(file, 1000)!.messages;
    assert.deepStrictEqual(page.messages, oracle.filter((_, i) => lineEnds[i] <= page.cursor));
  })) p++; else f++;

  if (test('catch-up from a capped after equals the unbounded parse', () => {
    const file = writeJsonl(manyRecords);
    const size = fs.statSync(file).size;
    const seen: ChatMessage[] = [];
    let cursor = 0, calls = 0;
    while (cursor < size) {
      if (++calls > 100) throw new Error('catch-up did not terminate');
      const page = readChatAfter(file, cursor, undefined, AFTER_CAP)!;
      seen.push(...page.messages);
      cursor = page.cursor;
    }
    assert.ok(calls > 1, `took ${calls} call(s)`);
    assert.deepStrictEqual(seen, readChatTail(file, 1000)!.messages);
  })) p++; else f++;

  if (test('a record larger than the after cap does not stall the cursor', () => {
    const file = writeJsonl([
      userRec('u0', 'before'),
      imageRec('i1', CHAT_MAX_WINDOW_BYTES + 1000),
      userRec('u2', 'after')
    ]);
    const size = fs.statSync(file).size;
    const seen: string[] = [];
    let cursor = 0, calls = 0;
    while (cursor < size) {
      if (++calls > 10) throw new Error('live tail did not terminate');
      const page = readChatAfter(file, cursor)!;
      assert.ok(page.cursor > cursor, `cursor stalled at ${cursor}`);
      seen.push(...page.messages.map(m => m.uuid));
      cursor = page.cursor;
    }
    assert.deepStrictEqual(seen, ['u0', 'u2']);
  })) p++; else f++;

  if (test('cursor past EOF signals reset; cursor at EOF is a no-op', () => {
    const file = writeJsonl([userRec('u1', 'a')]);
    const size = fs.statSync(file).size;
    const past = readChatAfter(file, size + 500)!;
    assert.strictEqual(past.reset, true);
    assert.deepStrictEqual(past.messages, []);
    const atEof = readChatAfter(file, size)!;
    assert.strictEqual(atEof.reset, undefined);
    assert.strictEqual(atEof.cursor, size);
  })) p++; else f++;

  if (test('missing file returns null everywhere', () => {
    const gone = path.join(os.tmpdir(), 'cad-chat-missing', 'nope.jsonl');
    assert.strictEqual(readChatTail(gone), null);
    assert.strictEqual(readChatBefore(gone, 100), null);
    assert.strictEqual(readChatAfter(gone, 0), null);
  })) p++; else f++;

  if (test('empty transcript yields an empty page', () => {
    const file = tmpFile();
    fs.writeFileSync(file, '');
    const page = readChatTail(file)!;
    assert.deepStrictEqual(page.messages, []);
    assert.strictEqual(page.hasMore, false);
    assert.strictEqual(page.cursor, 0);
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
