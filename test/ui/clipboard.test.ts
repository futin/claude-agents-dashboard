import assert from 'node:assert';

import { copyText } from '../../client/src/lib/clipboard.js';
import { copyLabel } from '../../client/src/lib/routines.js';

async function test(name: string, fn: () => Promise<void>): Promise<boolean> {
  try { await fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

type FakeTextarea = { value: string; style: Record<string, string>; attrs: Record<string, string>; setAttribute(k: string, v: string): void; select(): void };

/**
 * Stubs `navigator` and `document` on globalThis for one case. `clipboard` is the `navigator.clipboard` value (undefined = non-secure context);
 * `exec` is what `document.execCommand` does. Returns the recorded calls and the body's live children. `calls.copied` holds what a browser would put on the
 * clipboard at each `execCommand`: the selected element's value, '' with no selection. As in a browser, an element outside the body cannot be selected.
 */
function stub(clipboard: { writeText(t: string): Promise<void> } | undefined, exec: () => boolean) {
  const calls = { writeText: [] as string[], execCommand: [] as string[], copied: [] as string[] };
  const body: FakeTextarea[] = [];
  let selected: FakeTextarea | null = null;
  const nav = clipboard
    ? { clipboard: { writeText: (t: string) => { calls.writeText.push(t); return clipboard.writeText(t); } } }
    : {};
  const doc = {
    body: {
      appendChild(el: FakeTextarea) { body.push(el); return el; },
      removeChild(el: FakeTextarea) { body.splice(body.indexOf(el), 1); return el; }
    },
    createElement(): FakeTextarea {
      return { value: '', style: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, select() { if (body.includes(this)) selected = this; } };
    },
    execCommand(cmd: string) { calls.execCommand.push(cmd); calls.copied.push(selected?.value ?? ''); return exec(); }
  };
  Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
  return { calls, body };
}

export async function run(): Promise<number> {
  console.log('clipboard');
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const savedDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const results: boolean[] = [];

  results.push(await test('clipboard API resolving → true, writeText gets the exact text, no execCommand', async () => {
    const { calls } = stub({ writeText: async () => {} }, () => true);
    assert.strictEqual(await copyText('abc-123'), true);
    assert.deepStrictEqual(calls.writeText, ['abc-123']);
    assert.deepStrictEqual(calls.execCommand, []);
  }));

  results.push(await test('clipboard API rejecting → falls back to execCommand(copy) on the selected text and returns its result', async () => {
    const { calls, body } = stub({ writeText: async () => { throw new Error('NotAllowedError'); } }, () => true);
    assert.strictEqual(await copyText('abc-123'), true);
    assert.deepStrictEqual(calls.execCommand, ['copy']);
    assert.deepStrictEqual(calls.copied, ['abc-123']);
    assert.strictEqual(body.length, 0);
  }));

  results.push(await test('navigator.clipboard undefined → fallback copies the selected text, true when execCommand is true', async () => {
    const { calls, body } = stub(undefined, () => true);
    assert.strictEqual(await copyText('full-session-id'), true);
    assert.deepStrictEqual(calls.copied, ['full-session-id']);
    assert.deepStrictEqual(calls.execCommand, ['copy']);
    assert.strictEqual(body.length, 0);
  }));

  results.push(await test('navigator.clipboard undefined, execCommand false → false, textarea removed', async () => {
    const { body } = stub(undefined, () => false);
    assert.strictEqual(await copyText('x'), false);
    assert.strictEqual(body.length, 0);
  }));

  results.push(await test('execCommand throws → false, never throws, textarea removed', async () => {
    const { body } = stub(undefined, () => { throw new Error('boom'); });
    assert.strictEqual(await copyText('x'), false);
    assert.strictEqual(body.length, 0);
  }));

  results.push(await test('clipboard rejects and fallback throws → false', async () => {
    const { body } = stub({ writeText: async () => { throw new Error('denied'); } }, () => { throw new Error('boom'); });
    assert.strictEqual(await copyText('x'), false);
    assert.strictEqual(body.length, 0);
  }));

  results.push(await test('copyLabel with navigator.clipboard undefined still copies through the fallback and says so', async () => {
    const { calls } = stub(undefined, () => true);
    const notes: unknown[] = [];
    await copyLabel('com.x.routine.j', n => notes.push(n));
    assert.deepStrictEqual(calls.execCommand, ['copy']);
    assert.deepStrictEqual(calls.copied, ['com.x.routine.j']);
    assert.deepStrictEqual(notes, [{ text: 'Copied com.x.routine.j', tone: 'ok' }]);
  }));

  results.push(await test('copyLabel whose copy fails names the label in a warn note', async () => {
    stub(undefined, () => false);
    const notes: unknown[] = [];
    await copyLabel('com.x.routine.j', n => notes.push(n));
    assert.deepStrictEqual(notes, [{ text: 'Could not copy; the label is com.x.routine.j', tone: 'warn' }]);
  }));

  if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav); else delete (globalThis as any).navigator;
  if (savedDoc) Object.defineProperty(globalThis, 'document', savedDoc); else delete (globalThis as any).document;
  return results.filter(r => !r).length;
}
