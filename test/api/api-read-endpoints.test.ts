/**
 * The read endpoints, driven through the real route table:
 * `GET /api/sessions`, `GET /api/sessions/:id`, `GET /api/sessions/:id/spend`, `GET /api/spend`, `GET /api/sessions/:id/chat`.
 *
 * Their readers (`scan.ts`, `agents-cache.ts`, `chat.ts`) are well covered on
 * their own. What is covered *here* is the handler layer above them and the
 * routing below them: the scan-knob query params and their caps, the `ID_RE`
 * shape check, the not-found path staying a 404 rather than a 500, the
 * cursor validation, the `?full=1` switch that lifts the chat caps, and — the reason these go over a socket at all — the
 * route-order rule that `:id/chat` must be matched before `:id`, which no unit
 * test of either handler can see.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { testAsync, userRecord, withServer } from '../api-harness.js';
import { bytesReadAsync, withReadFaultAsync } from '../fs-bytes.js';
import { appSessionsRoot, desktopSweeps, holdDesktopWarm, resetArchivedCache } from '../../server/lib/archived.js';
import { TEXT_CAP } from '../../server/lib/chat.js';
import { _setFoldSliceBytes, _resetAgentsCache } from '../../server/lib/agents-cache.js';
import { _setSpendSliceBytes } from '../../server/lib/session-spend.js';
import { SCAN_CAPS, setSpendBatchDeadline, SPEND_BATCH_MAX } from '../../server/api.js';
import type { SessionSpend } from '../../shared/types.js';

/** A session id that satisfies `ID_RE` and looks like a real transcript name. */
const ID = '11111111-1111-4111-8111-111111111111';

/** No usage cache, no `ps`, no push — see `api-harness.ts`. */
const ENV = 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n';

/**
 * Write one desktop-app session record under the throwaway `$HOME`, as the app
 * does when you archive ("delete") a session from its list.
 */
function plantAppRecord(home: string, cliSessionId: string, isArchived: boolean): void {
  const dir = path.join(appSessionsRoot(home), 'install-1', 'account-1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `local_${cliSessionId}.json`),
    JSON.stringify({ sessionId: `local_${cliSessionId}`, cliSessionId, isArchived, name: 'a session' })
  );
}

export async function run(): Promise<number> {
  console.log('\n=== read endpoints (api.ts via the router) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  /* --------------------------------------------------------- /api/sessions */

  check(await testAsync('GET /api/sessions with no params is 200 with a sessions array', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const reply = await h.req('/api/sessions');
      assert.equal(reply.status, 200);
      assert.ok(Array.isArray(reply.json?.sessions), 'sessions must be an array');
      assert.equal(reply.json?.error, undefined, 'a healthy scan sets no error flag');
      assert.ok(reply.json?.totals, 'totals is part of the contract');
    });
  }));

  check(await testAsync('GET /api/sessions omits a session the desktop app archived', async () => {
    await withServer(ENV, async h => {
      resetArchivedCache();
      h.plant(ID);
      plantAppRecord(h.home, ID, true);
      const reply = await h.req('/api/sessions');
      assert.equal(reply.status, 200);
      const ids = (reply.json?.sessions as { id: string }[]).map(s => s.id);
      assert.deepEqual(ids, [], 'the archived session must not be listed');
    });
  }));

  check(await testAsync('GET /api/sessions still lists a session whose app record is not archived', async () => {
    await withServer(ENV, async h => {
      resetArchivedCache();
      h.plant(ID);
      plantAppRecord(h.home, ID, false);
      const reply = await h.req('/api/sessions');
      assert.equal(reply.status, 200);
      const ids = (reply.json?.sessions as { id: string }[]).map(s => s.id);
      assert.deepEqual(ids, [ID]);
    });
  }));

  check(await testAsync('GET /api/sessions lists a session with no app record at all (a terminal run)', async () => {
    await withServer(ENV, async h => {
      resetArchivedCache();
      h.plant(ID);
      const reply = await h.req('/api/sessions');
      assert.equal(reply.status, 200);
      const ids = (reply.json?.sessions as { id: string }[]).map(s => s.id);
      assert.deepEqual(ids, [ID], 'no record to mirror ⇒ nothing to hide');
    });
  }));

  check(await testAsync('GET /api/sessions honours the ?limit= scan knob', async () => {
    await withServer('SHOW_USAGE=false\nSKIP_PROC_SCAN=true\nMAX_SESSIONS=12\n', async h => {
      assert.equal(h.cfg.maxSessions, 12, 'the .env default the override must beat');
      const reply = await h.req('/api/sessions?limit=3');
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.maxSessions, 3);
    });
  }));

  check(await testAsync('GET /api/sessions clamps ?limit= to the SCAN_CAPS ceiling', async () => {
    await withServer(ENV, async h => {
      // Unclamped this would tail-read thousands of transcripts every 3s poll.
      const reply = await h.req('/api/sessions?limit=99999');
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.maxSessions, 50);
    });
  }));

  check(await testAsync('GET /api/sessions falls back to the configured default on an unusable ?limit=', async () => {
    await withServer('SHOW_USAGE=false\nSKIP_PROC_SCAN=true\nMAX_SESSIONS=12\n', async h => {
      const reply = await h.req('/api/sessions?limit=not-a-number');
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.maxSessions, 12, 'a junk knob must not zero the list');
    });
  }));

  /* ----------------------------------------------------- /api/sessions/:id */

  check(await testAsync('GET /api/sessions/:id is 200 with the session detail shape', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const reply = await h.req(`/api/sessions/${ID}`);
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.id, ID);
      assert.ok(Array.isArray(reply.json?.agents), 'detail carries agents, not sessions');
      assert.equal(reply.json?.error, undefined);
    });
  }));

  check(await testAsync('GET /api/sessions/:id for an unknown id is 404 — never a 500', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const reply = await h.req('/api/sessions/99999999-9999-4999-8999-999999999999');
      assert.equal(reply.status, 404, 'an id nobody has is a miss, not a server fault');
      assert.equal(reply.json?.error, true);
      assert.deepEqual(reply.json?.agents, [], 'the empty payload is still well-formed');
    });
  }));

  check(await testAsync('GET /api/sessions/:id with an id that fails ID_RE is 400', async () => {
    await withServer(ENV, async h => {
      // `/` would re-route, so this uses the other characters ID_RE excludes.
      const reply = await h.req('/api/sessions/not$a$valid$id');
      assert.equal(reply.status, 400);
      assert.equal(reply.json?.error, true);
    });
  }));

  check(await testAsync('GET /api/sessions/%ZZ is 400 "bad path encoding", not a dead process', async () => {
    await withServer(ENV, async h => {
      // A bare `decodeURIComponent` here would be a 500 from the floor — see `decodePath`.
      const reply = await h.req('/api/sessions/%ZZ');
      assert.equal(reply.status, 400);
      assert.equal(reply.json?.error, 'bad path encoding');
      // Still serving afterwards is the actual claim being made.
      assert.equal((await h.req('/api/sessions')).status, 200);
    });
  }));

  /* ----------------------------------------------- /api/sessions/:id/spend */

  check(await testAsync('GET /api/sessions/:id/spend is 200 with the spend shape, not the detail route, and is not cached', async () => {
    await withServer(ENV, async h => {
      h.plant(ID, [{ type: 'assistant', message: { role: 'assistant', id: 'm1', content: [], usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 500 } } }]);
      const reply = await h.req(`/api/sessions/${ID}/spend`);
      assert.equal(reply.status, 200);
      assert.equal(reply.headers['cache-control'], 'no-store');
      assert.equal(reply.json?.id, ID);
      assert.equal(reply.json?.main, 6);
      assert.equal(reply.json?.total, 6);
      assert.equal(reply.json?.agents, undefined, 'a detail payload would carry agents');
      assert.equal(reply.json?.error, undefined);
    });
  }));

  check(await testAsync('GET /api/sessions/:id/spend is 400 for an id the pattern refuses, 404 for an unknown one, both with error:true', async () => {
    await withServer(ENV, async h => {
      const bad = await h.req('/api/sessions/not$a$valid$id/spend');
      assert.equal(bad.status, 400);
      assert.equal(bad.json?.error, true);
      const missing = await h.req('/api/sessions/99999999-9999-4999-8999-999999999999/spend');
      assert.equal(missing.status, 404);
      assert.equal(missing.json?.error, true);
    });
  }));

  check(await testAsync('GET /api/sessions/:id/spend answers 500 with error:true when the main transcript read fails mid-fold', async () => {
    await withServer(ENV, async h => {
      h.plant(ID, [{ type: 'assistant', message: { role: 'assistant', id: 'm1', content: [], usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 500 } } }]);
      const reply = await withReadFaultAsync(() => h.req(`/api/sessions/${ID}/spend`), p => p.endsWith(`${ID}.jsonl`), 0);
      assert.equal(reply.status, 500);
      assert.equal(reply.json?.error, true);
      assert.equal(reply.json?.id, ID);
      const healed = await h.req(`/api/sessions/${ID}/spend`);
      assert.equal(healed.status, 200);
      assert.equal(healed.json?.main, 6);
    });
  }));

  /* --------------------------------------------------------- /api/spend */

  const usage = (id: string) => ({ type: 'assistant', message: { role: 'assistant', id, content: [], usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 500 } } });
  const ID2 = '22222222-2222-4222-8222-222222222222';

  check(await testAsync('GET /api/spend answers every distinct id in asked order, each as its single route would, and is not cached', async () => {
    await withServer(ENV, async h => {
      h.plant(ID, [usage('m1')]);
      h.plant(ID2, [usage('m1'), usage('m2')]);
      const reply = await h.req(`/api/spend?ids=${ID2},${ID},${ID2},not$valid,99999999-9999-4999-8999-999999999999`);
      assert.equal(reply.status, 200);
      assert.equal(reply.headers['cache-control'], 'no-store');
      const spends = reply.json?.spends as { id: string; main: number; error?: boolean; pending?: boolean }[];
      assert.deepEqual(spends.map(s => s.id), [ID2, ID, 'not$valid', '99999999-9999-4999-8999-999999999999'], 'deduped, in asked order');
      assert.deepEqual(spends.map(s => s.main), [12, 6, 0, 0]);
      assert.deepEqual(spends.map(s => s.error ?? false), [false, false, true, true], 'a refused or unknown id fails alone');
      assert.ok(spends.every(s => !s.pending));
    });
  }));

  check(await testAsync('GET /api/spend is 400 with no ids, an empty list, or more than SPEND_BATCH_MAX ids', async () => {
    await withServer(ENV, async h => {
      assert.equal((await h.req('/api/spend')).status, 400);
      assert.equal((await h.req('/api/spend?ids=,')).status, 400);
      const many = Array.from({ length: SPEND_BATCH_MAX + 1 }, (_, i) => `id${i}`).join(',');
      assert.equal((await h.req(`/api/spend?ids=${many}`)).status, 400);
      const max = Array.from({ length: SPEND_BATCH_MAX }, (_, i) => `id${i}`).join(',');
      assert.equal((await h.req(`/api/spend?ids=${max}`)).status, 200);
    });
  }));

  check(await testAsync('GET /api/spend answers pending for a fold still running at the deadline, and the next request has the figure', async () => {
    await withServer(ENV, async h => {
      // ~6 MB: the main fold takes several 1 MB slices, each behind a setImmediate, so it cannot finish inside a 0 ms deadline.
      h.plant(ID, Array.from({ length: 6000 }, (_, i) => ({ ...usage(`m${i}`), pad: 'x'.repeat(1000) })));
      setSpendBatchDeadline(0);
      try {
        const first = await h.req(`/api/spend?ids=${ID}`);
        assert.equal(first.status, 200);
        assert.equal((first.json?.spends as SessionSpend[])[0].pending, true);
        assert.equal((first.json?.spends as SessionSpend[])[0].total, 0);
      } finally {
        setSpendBatchDeadline(60_000);
      }
      const second = await h.req(`/api/spend?ids=${ID}`);
      assert.equal((second.json?.spends as SessionSpend[])[0].pending, undefined);
      assert.equal((second.json?.spends as SessionSpend[])[0].main, 6 * 6000);
      setSpendBatchDeadline(250);
    });
  }));

  /** As many ids as the longest list a page can show (#855). */
  const LISTED = Array.from({ length: SCAN_CAPS.limit }, (_, i) => `33333333-3333-4333-8333-${String(i).padStart(12, '0')}`);

  check(await testAsync('GET /api/spend asked twice for 50 ids: the second answer has no pending entry and opens no transcript', async () => {
    await withServer(ENV, async h => {
      for (const id of LISTED) h.plant(id, [usage('m1')]);
      setSpendBatchDeadline(60_000);
      try {
        const ask = () => bytesReadAsync(() => h.req(`/api/spend?ids=${LISTED.join(',')}`), p => p.endsWith('.jsonl') && p.startsWith(h.home));
        const first = await ask();
        assert.equal(LISTED.length, 50);
        assert.ok(first.opens >= 50, 'the watch sees the folds');
        const second = await ask();
        const spends = second.result.json?.spends as SessionSpend[];
        assert.deepEqual(spends.map(s => [s.pending, s.main]), LISTED.map(() => [undefined, 6]));
        assert.equal(second.opens, 0);
      } finally {
        setSpendBatchDeadline(250);
      }
    });
  }));

  check(await testAsync('GET /api/spend reads a fold slower than the deadline once, beside 49 other ids: pending first, its figure later', async () => {
    await withServer(ENV, async h => {
      const [slow, ...others] = LISTED;
      const file = h.plant(slow, Array.from({ length: 6000 }, (_, i) => ({ ...usage(`m${i}`), pad: 'x'.repeat(1000) })));
      for (const id of others) h.plant(id, [usage('m1')]);
      setSpendBatchDeadline(0);
      try {
        const { result: answers, bytes } = await bytesReadAsync(async () => {
          const seen: SessionSpend[] = [];
          do {
            const reply = await h.req(`/api/spend?ids=${LISTED.join(',')}`);
            seen.push((reply.json?.spends as SessionSpend[])[0]);
          } while (seen.at(-1)!.pending && seen.length < 200);
          return seen;
        }, p => p === file);
        assert.equal(answers[0].pending, true);
        assert.equal(answers.at(-1)!.pending, undefined, `still pending after ${answers.length} answers`);
        assert.equal(answers.at(-1)!.main, 6 * 6000);
        assert.equal(bytes, fs.statSync(file).size, 'read once, however many answers it took');
      } finally {
        setSpendBatchDeadline(250);
      }
    });
  }));

  check(await testAsync('GET /api/spend for 50 cold ids runs one slice per turn, answers pending what is not done, and later requests fill it in (#891)', async () => {
    await withServer(ENV, async h => {
      const SLICE = 256;
      let bytes = 0;
      for (const id of LISTED) {
        const main = h.plant(id, Array.from({ length: 6 }, (_, i) => usage(`m${i}`)));
        const sub = path.join(main.replace(/\.jsonl$/, ''), 'subagents', 'agent-a1.jsonl');
        fs.mkdirSync(path.dirname(sub), { recursive: true });
        fs.writeFileSync(sub, Array.from({ length: 6 }, (_, i) => JSON.stringify({ ...usage(`s${i}`), isSidechain: true }) + '\n').join(''));
        fs.appendFileSync(main, JSON.stringify({
          type: 'assistant', timestamp: '2026-12-26T10:00:00Z',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Task', input: { subagent_type: 'Explore', description: 'd' } }] }
        }) + '\n' + JSON.stringify({
          type: 'user', timestamp: '2026-12-26T10:01:00Z', toolUseResult: { agentId: 'a1', totalTokens: 1, totalDurationMs: 1, totalToolUseCount: 1 },
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }
        }) + '\n');
        bytes += fs.statSync(main).size + fs.statSync(sub).size;
      }
      _setFoldSliceBytes(SLICE);
      _setSpendSliceBytes(SLICE);
      setSpendBatchDeadline(0);
      const turns = [0];
      let counting = true;
      const tick = (): void => { if (!counting) return; turns.push(0); setImmediate(tick); };
      setImmediate(tick);
      try {
        const { result: answers, bytes: read } = await bytesReadAsync(async () => {
          const seen: SessionSpend[][] = [];
          do seen.push((await h.req(`/api/spend?ids=${LISTED.join(',')}`)).json?.spends as SessionSpend[]);
          while (seen.at(-1)!.some(s => s.pending) && seen.length < 2000);
          return seen;
        }, p => p.endsWith('.jsonl') && p.startsWith(h.home), n => { turns[turns.length - 1] += n; });
        assert.ok(Math.max(...turns) <= SLICE, `one turn read ${Math.max(...turns)} bytes, over the ${SLICE}-byte slice`);
        assert.ok(answers[0].some(s => s.pending), 'the first answer does not wait for all 50');
        for (const answer of answers) {
          assert.deepEqual(answer.map(s => s.id), LISTED);
          for (const s of answer) assert.deepEqual([s.main, s.subagents], s.pending ? [0, 0] : [36, 36]);
        }
        assert.ok(answers.at(-1)!.every(s => !s.pending), `still pending after ${answers.length} answers`);
        assert.equal(read, bytes, 'every file is read once, however many answers it took');
      } finally {
        counting = false;
        setSpendBatchDeadline(250);
        _setSpendSliceBytes();
        _resetAgentsCache();
      }
    });
  }));

  check(await testAsync('GET /api/spend with a very large cold transcript first still has the figure of a warm id after it in the first answer (#891)', async () => {
    await withServer(ENV, async h => {
      h.plant(ID2, [usage('m1')]);
      await h.req(`/api/spend?ids=${ID2}`);
      h.plant(ID, Array.from({ length: 6000 }, (_, i) => ({ ...usage(`m${i}`), pad: 'x'.repeat(1000) })));
      setSpendBatchDeadline(0);
      try {
        const reply = await h.req(`/api/spend?ids=${ID},${ID2}`);
        const spends = reply.json?.spends as SessionSpend[];
        assert.deepEqual(spends.map(s => [s.id, s.pending, s.main]), [[ID, true, 0], [ID2, undefined, 6]]);
      } finally {
        setSpendBatchDeadline(250);
      }
    });
  }));

  /* ------------------------------------------------ /api/sessions/:id/chat */

  check(await testAsync('the chat route wins over the detail route for /api/sessions/:id/chat', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const reply = await h.req(`/api/sessions/${ID}/chat`);
      assert.equal(reply.status, 200);
      assert.ok(Array.isArray(reply.json?.messages), 'a chat page, not a detail payload');
      assert.equal(reply.json?.agents, undefined, "the detail regex must not have swallowed '/chat'");
    });
  }));

  check(await testAsync('GET /api/sessions/:id/chat?full=1 lifts TEXT_CAP on the tail and the live tail; any other value keeps it', async () => {
    await withServer(ENV, async h => {
      const long = 'x'.repeat(TEXT_CAP + 500);
      h.plant(ID, [userRecord('u-long', long, h.home)]);
      const textOf = async (query: string): Promise<{ text: string; textTruncated: boolean }> => {
        const reply = await h.req(`/api/sessions/${ID}/chat${query}`);
        assert.equal(reply.status, 200, `${query || '(no query)'} must answer 200`);
        const msgs = reply.json?.messages as Array<{ text: string; textTruncated: boolean }>;
        assert.equal(msgs.length, 1, `${query || '(no query)'} must return the one message`);
        return msgs[0];
      };
      for (const query of ['', '?full=0', '?full=true', '?after=0']) {
        const capped = await textOf(query);
        assert.equal(capped.text.length, TEXT_CAP, `${query || '(no query)'} must stay capped`);
        assert.equal(capped.textTruncated, true);
      }
      for (const query of ['?full=1', '?after=0&full=1']) {
        const full = await textOf(query);
        assert.equal(full.text, long, `${query} must return the whole text`);
        assert.equal(full.textTruncated, false);
      }
    });
  }));

  check(await testAsync('GET /api/sessions/:id/chat for an unknown id is 404', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const reply = await h.req('/api/sessions/99999999-9999-4999-8999-999999999999/chat');
      assert.equal(reply.status, 404);
      assert.equal(reply.json?.error, true);
      assert.deepEqual(reply.json?.messages, []);
    });
  }));

  check(await testAsync('GET /api/sessions/:id/chat with a malformed ?before= cursor is 400', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      for (const cursor of ['abc', '-1', '1.5', 'NaN', '1e3x']) {
        const reply = await h.req(`/api/sessions/${ID}/chat?before=${cursor}`);
        assert.equal(reply.status, 400, `before=${JSON.stringify(cursor)} must be refused`);
        assert.equal(reply.json?.error, true);
      }
    });
  }));

  check(await testAsync('an empty ?before= is offset 0, not a refusal — pinning the Number("") edge', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      // `Number('') === 0`, so the guard reads a present-but-empty cursor as
      // "the very start of the file" rather than as junk. Harmless (offset 0
      // is an empty page by definition), but it is a real branch, and pinning
      // it here means a future tightening of the guard is a deliberate change
      // rather than an accident.
      const reply = await h.req(`/api/sessions/${ID}/chat?before=`);
      assert.equal(reply.status, 200);
      assert.deepEqual(reply.json?.messages, []);
      assert.equal(reply.json?.hasMore, false);
    });
  }));

  check(await testAsync('GET /api/sessions/:id/chat with a malformed ?after= cursor is 400', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const reply = await h.req(`/api/sessions/${ID}/chat?after=nope`);
      assert.equal(reply.status, 400);
      assert.equal(reply.json?.error, true);
    });
  }));

  check(await testAsync('?before= pages the window above the tail, contiguously', async () => {
    await withServer(ENV, async h => {
      // 120 messages against a 100-message page: the tail is msg-020..msg-119
      // and the page above it is msg-000..msg-019.
      const records = Array.from({ length: 120 }, (_, i) =>
        userRecord(`u-${String(i).padStart(3, '0')}`, `msg-${String(i).padStart(3, '0')}`, h.home));
      h.plant(ID, records);

      const tail = await h.req(`/api/sessions/${ID}/chat`);
      assert.equal(tail.status, 200);
      const tailMsgs = tail.json?.messages as Array<{ uuid: string }>;
      assert.equal(tailMsgs.length, 100, 'CHAT_PAGE_MESSAGES bounds the tail');
      assert.equal(tailMsgs[0].uuid, 'u-020');
      assert.equal(tail.json?.hasMore, true);
      const headOffset = tail.json?.headOffset as number;
      assert.ok(headOffset > 0, 'there is a window above this one');

      const above = await h.req(`/api/sessions/${ID}/chat?before=${headOffset}`);
      assert.equal(above.status, 200);
      const aboveMsgs = above.json?.messages as Array<{ uuid: string }>;
      assert.equal(aboveMsgs.length, 20);
      assert.equal(aboveMsgs[0].uuid, 'u-000');
      assert.equal(aboveMsgs[19].uuid, 'u-019', 'the page above ends where the tail begins');
      assert.equal(above.json?.hasMore, false, 'nothing left above the first record');
    });
  }));

  check(await testAsync('?after= returns only what was appended since the cursor', async () => {
    await withServer(ENV, async h => {
      const first = [userRecord('u-000', 'msg-000', h.home)];
      h.plant(ID, first);
      const tail = await h.req(`/api/sessions/${ID}/chat`);
      const cursor = tail.json?.cursor as number;

      h.plant(ID, [...first, userRecord('u-001', 'msg-001', h.home)]);
      const after = await h.req(`/api/sessions/${ID}/chat?after=${cursor}`);
      assert.equal(after.status, 200);
      const msgs = after.json?.messages as Array<{ uuid: string }>;
      assert.deepEqual(msgs.map(m => m.uuid), ['u-001'], 'the live tail is incremental');
    });
  }));

  /* ------------------------------------------- links to another session */

  const KNOWN = 'local_22222222-2222-4222-8222-222222222222';
  const UNKNOWN = 'local_33333333-3333-4333-8333-333333333333';
  const OTHER = '44444444-4444-4444-8444-444444444444';

  /** The record the app calls `localId`, naming the session {@link OTHER}. */
  const plantRecord = (home: string, localId: string): void => {
    const dir = path.join(appSessionsRoot(home), 'install-1', 'account-1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${localId}.json`), JSON.stringify({ sessionId: localId, cliSessionId: OTHER, isArchived: false }));
  };
  /** That record with its transcript, which a link needs to open. */
  const plantLinked = (h: { home: string; plant(id: string, records: unknown[]): unknown }, localId: string): void => {
    plantRecord(h.home, localId);
    h.plant(OTHER, [userRecord('o-000', 'the other session', h.home)]);
  };

  check(await testAsync('a chat page maps each #local_ link a record knows, and leaves the unknown one out', async () => {
    await withServer(ENV, async h => {
      resetArchivedCache();
      plantLinked(h, KNOWN);
      h.plant(ID, [userRecord('u-000', `see [one](#${KNOWN}) and [two](#${UNKNOWN})`, h.home)]);
      const tail = await h.req(`/api/sessions/${ID}/chat`);
      assert.equal(tail.status, 200);
      assert.deepEqual(tail.json?.links, { [KNOWN]: OTHER });
    });
  }));

  check(await testAsync('a link whose session has no transcript to open is left out', async () => {
    await withServer(ENV, async h => {
      resetArchivedCache();
      plantRecord(h.home, KNOWN);
      h.plant(ID, [userRecord('u-000', `see [one](#${KNOWN})`, h.home)]);
      const tail = await h.req(`/api/sessions/${ID}/chat`);
      assert.equal(tail.status, 200);
      assert.ok(!('links' in tail.json!), 'no links key');
    });
  }));

  check(await testAsync('links no record knows cost a page one look at the store, not one each', async () => {
    await withServer(ENV, async h => {
      resetArchivedCache();
      h.plant(ID, [userRecord('u-000', `[one](#${KNOWN}) [two](#${UNKNOWN}) [three](#local_${OTHER})`, h.home)]);
      const tail = await h.req(`/api/sessions/${ID}/chat`);
      assert.equal(tail.status, 200);
      assert.ok(!('links' in tail.json!));
      assert.equal(desktopSweeps(), 1);
    });
  }));

  check(await testAsync('a link in a tool body is mapped too', async () => {
    await withServer(ENV, async h => {
      resetArchivedCache();
      plantLinked(h, KNOWN);
      h.plant(ID, [{
        type: 'assistant', uuid: 'a-000', cwd: h.home, timestamp: new Date().toISOString(),
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'ExitPlanMode', input: { plan: `after [that](#${KNOWN})` } }] }
      }]);
      const tail = await h.req(`/api/sessions/${ID}/chat`);
      assert.deepEqual(tail.json?.links, { [KNOWN]: OTHER });
    });
  }));

  check(await testAsync('a page with no link has no links key, reads no store and does not wait for its warm', async () => {
    await withServer(ENV, async h => {
      resetArchivedCache();
      plantLinked(h, KNOWN);
      h.plant(ID, [userRecord('u-000', `a [heading](#top), and the bare id ${KNOWN}`, h.home)]);
      const release = holdDesktopWarm();
      try {
        // Raced, so a page that does wait fails the case rather than hanging the run on the held warm.
        const tail = await Promise.race([h.req(`/api/sessions/${ID}/chat`), new Promise<null>(r => setTimeout(() => r(null), 2000))]);
        assert.ok(tail, 'answered while the warm is held');
        assert.equal(tail.status, 200);
        assert.ok(!('links' in tail.json!), 'no links key');
        assert.equal(desktopSweeps(), 0, 'the store was not read');
      } finally {
        release();
      }
    });
  }));

  check(await testAsync('a page with a link waits for the store warm before reading the store', async () => {
    await withServer(ENV, async h => {
      resetArchivedCache();
      plantLinked(h, KNOWN);
      h.plant(ID, [userRecord('u-000', `[one](#${KNOWN})`, h.home)]);
      const release = holdDesktopWarm();
      let answered = false;
      const reply = h.req(`/api/sessions/${ID}/chat`).then(r => { answered = true; return r; });
      try {
        await new Promise(r => setTimeout(r, 100));
        assert.equal(answered, false, 'held while the warm runs');
        assert.equal(desktopSweeps(), 0);
      } finally {
        release();
      }
      assert.deepEqual((await reply).json?.links, { [KNOWN]: OTHER });
    });
  }));

  check(await testAsync('a link in an older page is mapped by that page, not by the tail', async () => {
    await withServer(ENV, async h => {
      resetArchivedCache();
      plantLinked(h, KNOWN);
      h.plant(ID, Array.from({ length: 120 }, (_, i) =>
        userRecord(`u-${String(i).padStart(3, '0')}`, i === 5 ? `[one](#${KNOWN})` : `msg-${i}`, h.home)));
      const tail = await h.req(`/api/sessions/${ID}/chat`);
      assert.ok(!('links' in tail.json!));
      const above = await h.req(`/api/sessions/${ID}/chat?before=${tail.json?.headOffset as number}`);
      assert.deepEqual(above.json?.links, { [KNOWN]: OTHER });
    });
  }));

  console.log(`\n  ${ok}/${total} passed`);
  return total - ok;
}
