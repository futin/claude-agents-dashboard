import assert from 'node:assert';

import { chatDrawerSession, chatRowAction, liveFallbackId, nextSessionRow } from '../../client/src/lib/chatRow.js';
import { createLatest } from '../../client/src/lib/pollSeq.js';
import type { LaunchingSession, Session, SessionsResponse } from '../../shared/types.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Only the fields the helpers read; the rest of a `Session` never reaches them. */
function row(id: string, over: Partial<Session> = {}): Session {
  return { id, status: 'idle', ...over } as Session;
}

function launch(sessionId: string): LaunchingSession {
  return { sessionId, projectName: 'x', projectPath: '/x', prompt: '', startedAtMs: 0, state: 'launching' };
}

function payload(ids: string[], launching: string[] = []): Pick<SessionsResponse, 'sessions' | 'launching'> {
  return { sessions: ids.map(id => row(id)), launching: launching.map(launch) };
}

export function run(): number {
  console.log('\n=== client/lib/chatRow.ts ===\n');
  let p = 0, f = 0;

  if (test('no chatId: no fetch and no drawer session', () => {
    assert.strictEqual(chatRowAction({ chatId: null, data: payload(['a']), fetchedId: null, fresh: true }), 'none');
    assert.strictEqual(chatDrawerSession(null, payload(['a']), row('a')), null);
  })) p++; else f++;

  if (test('chatId in the poll: no fetch, and the live row wins over a stale fetched row for the same id', () => {
    const data = payload(['a']);
    assert.strictEqual(chatRowAction({ chatId: 'a', data, fetchedId: null, fresh: true }), 'none');
    const fetched = row('a', { status: 'working' });
    assert.strictEqual(chatDrawerSession('a', data, fetched), data.sessions[0]);
  })) p++; else f++;

  if (test('chatId missing from the poll and nothing fetched: fetch', () => {
    assert.strictEqual(chatRowAction({ chatId: 'b', data: payload(['a']), fetchedId: null, fresh: true }), 'fetch');
  })) p++; else f++;

  if (test('fetched row already for chatId: no second fetch, and the drawer shows it', () => {
    assert.strictEqual(chatRowAction({ chatId: 'b', data: payload(['a']), fetchedId: 'b', fresh: true }), 'none');
    const fetched = row('b');
    assert.strictEqual(chatDrawerSession('b', payload(['a']), fetched), fetched);
  })) p++; else f++;

  if (test('fetched row for another id: never shown under chatId, and chatId is fetched', () => {
    assert.strictEqual(chatDrawerSession('b', payload(['a']), row('c')), null);
    assert.strictEqual(chatRowAction({ chatId: 'b', data: payload(['a']), fetchedId: 'c', fresh: true }), 'fetch');
  })) p++; else f++;

  if (test('404 while the id is still launching: keep; 404 with no launch: clear', () => {
    assert.strictEqual(chatRowAction({ chatId: 'b', data: payload(['a'], ['b']), fetchedId: null, fresh: true, status: 404 }), 'keep');
    assert.strictEqual(chatRowAction({ chatId: 'b', data: payload(['a'], ['c']), fetchedId: null, fresh: true, status: 404 }), 'clear');
    assert.strictEqual(chatRowAction({ chatId: 'b', data: { sessions: [] }, fetchedId: null, fresh: true, status: 404 }), 'clear');
  })) p++; else f++;

  if (test('404 for the session the page address named a moment ago: keep, listed as a launch or not', () => {
    assert.strictEqual(chatRowAction({ chatId: 'b', data: payload(['a']), fetchedId: null, fresh: true, status: 404, named: true }), 'keep');
  })) p++; else f++;

  if (test('500 or a thrown fetch: keep, so the next payload retries', () => {
    assert.strictEqual(chatRowAction({ chatId: 'b', data: payload(['a']), fetchedId: null, fresh: true, status: 500 }), 'keep');
    assert.strictEqual(chatRowAction({ chatId: 'b', data: payload(['a']), fetchedId: null, fresh: true, status: 'error' }), 'keep');
  })) p++; else f++;

  if (test('payload from before chatId was armed: no fetch, so a launch is never judged against a poll that predates it', () => {
    assert.strictEqual(chatRowAction({ chatId: 'b', data: payload(['a']), fetchedId: null, fresh: false }), 'none');
  })) p++; else f++;

  if (test('launch: the pre-launch poll waits, the next lists the launch and fetches, and its 404 keeps chatId', () => {
    assert.strictEqual(chatRowAction({ chatId: 'new', data: payload(['a']), fetchedId: null, fresh: false }), 'none');
    const after = payload(['a'], ['new']);
    assert.strictEqual(chatRowAction({ chatId: 'new', data: after, fetchedId: null, fresh: true }), 'fetch');
    assert.strictEqual(chatRowAction({ chatId: 'new', data: after, fetchedId: null, fresh: true, status: 404 }), 'keep');
  })) p++; else f++;

  if (test('no payload yet: no fetch, and no drawer session', () => {
    assert.strictEqual(chatRowAction({ chatId: 'b', data: null, fetchedId: null, fresh: true }), 'none');
    assert.strictEqual(chatDrawerSession('b', null, null), null);
  })) p++; else f++;

  if (test('liveFallbackId: the drawer polls the fetched row only while it shows it — chatId set, absent from the poll, and the fetched row is for chatId', () => {
    assert.strictEqual(liveFallbackId('b', payload(['a']), row('b')), 'b');
    assert.strictEqual(liveFallbackId(null, payload(['a']), row('b')), null, 'drawer closed');
    assert.strictEqual(liveFallbackId('b', payload(['a', 'b']), row('b')), null, 'the poll carries it, so the live poll row is shown');
    assert.strictEqual(liveFallbackId('b', payload(['a']), row('c')), null, 'fetched row is for another id');
    assert.strictEqual(liveFallbackId('b', payload(['a']), null), null, 'nothing fetched yet');
    assert.strictEqual(liveFallbackId('b', null, row('b')), null, 'no payload, so no drawer session');
  })) p++; else f++;

  if (test('nextSessionRow: a row for the open id replaces it; a failed tick, another id or a closed drawer keeps the last row', () => {
    const prev = row('b');
    const next = row('b', { status: 'working' });
    assert.strictEqual(nextSessionRow(prev, 'b', true, next), next);
    assert.strictEqual(nextSessionRow(prev, 'b', false, next), prev);
    assert.strictEqual(nextSessionRow(prev, 'b', true, row('c')), prev);
    assert.strictEqual(nextSessionRow(null, 'b', true, next), null);
  })) p++; else f++;

  if (test('createLatest: only the newest next() is latest, and cancel() supersedes every request out', () => {
    const l = createLatest();
    const a = l.next();
    const b = l.next();
    assert.strictEqual(l.isLatest(a), false);
    assert.strictEqual(l.isLatest(b), true);
    const n = l.next();
    l.cancel();
    assert.strictEqual(l.isLatest(n), false);
    assert.strictEqual(l.isLatest(l.next()), true, 'a request after a cancel is latest again');
  })) p++; else f++;

  console.log(`\n  ${p} passed, ${f} failed\n`);
  return f;
}
