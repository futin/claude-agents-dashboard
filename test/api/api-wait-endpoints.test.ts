/**
 * The three hold-and-wait endpoints, driven through the real route table:
 * `POST /api/questions/wait`, `POST /api/plans/wait`, `POST /api/messages/wait`.
 *
 * These are the endpoints a Claude Code hook blocks on, so every rejection here
 * is load-bearing in a way a normal 4xx is not: any non-200 makes the hook exit
 * 0 and the terminal dialog appear, while a *silently registered* wait that
 * nobody will ever answer parks a real session for up to its full deadline.
 * The two failure modes this file exists for are therefore:
 *
 *   1. a gate that lets a request through when it should not (toggle off, bad
 *      token, bad id, unknown session), and
 *   2. a hold that outlives its client — `res.on('close')` not firing, or
 *      firing against a stale id.
 *
 * Every registration assertion reads the store directly (`pendingSessionIds`
 * and friends) rather than inferring from the response, because "refused
 * without registering" and "registered, then answered with an error" look
 * identical from the client side.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { testAsync, until, userRecord, withServer } from '../api-harness.js';
import { getPendingMessage, messageSessionIds } from '../../server/lib/messages.js';
import { pendingSessionIds, resetStore as resetQuestions } from '../../server/lib/pending.js';
import { permissionWaits, resetPermissions } from '../../server/lib/permissions.js';
import { planSessionIds } from '../../server/lib/plans.js';
import { resetNotify, setIdleSource, setLabelResolver, setSender } from '../../server/lib/notify.js';
import type { NotifyPayload } from '../../server/lib/notify.js';
import { resetSettings, setSettings } from '../../server/lib/settings.js';
import { refreshCwd } from '../../server/lib/token-refresh.js';
import { launch, resetLaunches, setSpawner } from '../../server/lib/spawn.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';

const ID = '11111111-1111-4111-8111-111111111111';
const ENV = 'SHOW_USAGE=false\nSKIP_PROC_SCAN=true\n';

/** A `toolInput` `sanitizeQuestions` accepts. */
const QUESTION_INPUT = {
  questions: [{ header: 'Pick', question: 'Which way?', options: [{ label: 'left' }, { label: 'right' }] }]
};
/** A `toolInput` `sanitizePlan` accepts. */
const PLAN_INPUT = { plan: '## Plan\n\nDo the thing.' };

/** No wait may be held by any store — the state every case starts and ends in. */
function assertNothingHeld(where: string): void {
  assert.equal(pendingSessionIds().size, 0, `${where}: a question wait was registered`);
  assert.equal(planSessionIds().size, 0, `${where}: a plan wait was registered`);
  assert.equal(messageSessionIds().size, 0, `${where}: a message wait was registered`);
}

/**
 * A live stand-in child for `spawn.ts`'s store: a pid, both exit codes null, and the stdin/stderr/unref surface `launch` touches. Never signalled —
 * these cases only ask the store whether it holds the handle (#781).
 */
function fakeChild(): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    pid: 4242, exitCode: null, signalCode: null,
    stdin: Object.assign(new EventEmitter(), { write: () => true, end: () => {} }),
    stderr: new EventEmitter(),
    unref() { return child; },
    kill: () => true
  });
  return child as unknown as ChildProcess;
}

export async function run(): Promise<number> {
  console.log('\n=== wait endpoints (api.ts via the router) ===\n');
  let ok = 0, total = 0;
  const check = (r: boolean): void => { total++; if (r) ok++; };

  /* ------------------------------------------------------------- the gates */

  check(await testAsync('REMOTE_ANSWER=false: all three waits are 404 and register nothing', async () => {
    await withServer(`${ENV}REMOTE_ANSWER=false\n`, async h => {
      h.plant(ID);
      const cases: Array<[string, unknown]> = [
        ['/api/questions/wait', { sessionId: ID, toolInput: QUESTION_INPUT }],
        ['/api/plans/wait', { sessionId: ID, toolInput: PLAN_INPUT }],
        ['/api/messages/wait', { sessionId: ID }]
      ];
      for (const [route, body] of cases) {
        const reply = await h.req(route, { method: 'POST', body: JSON.stringify(body) });
        assert.equal(reply.status, 404, `${route} must refuse`);
        assert.equal(reply.json?.error, 'remote answers disabled');
      }
      // The claim is not just the status code: a registered-then-404'd wait
      // would strand the hook for its whole deadline.
      assertNothingHeld('toggle off');
    });
  }));

  check(await testAsync('a bad ANSWER_TOKEN is 403 on all three, and registers nothing', async () => {
    await withServer(`${ENV}ANSWER_TOKEN=s3cret\n`, async h => {
      h.plant(ID);
      const cases: Array<[string, unknown]> = [
        ['/api/questions/wait', { sessionId: ID, toolInput: QUESTION_INPUT }],
        ['/api/plans/wait', { sessionId: ID, toolInput: PLAN_INPUT }],
        ['/api/messages/wait', { sessionId: ID }]
      ];
      for (const [route, body] of cases) {
        const reply = await h.req(route, {
          method: 'POST', body: JSON.stringify(body), headers: { Authorization: 'Bearer wrong', 'X-Forwarded-For': '192.168.1.5' }
        });
        assert.equal(reply.status, 403, `${route} must refuse`);
        assert.equal(reply.json?.error, 'bad token');
      }
      assertNothingHeld('bad token');
    });
  }));

  check(await testAsync('the right ANSWER_TOKEN gets past the gate (the 403 above is discriminating)', async () => {
    await withServer(`${ENV}ANSWER_TOKEN=s3cret\n`, async h => {
      h.plant(ID);
      // Deliberately unusable questions: this must fail *after* the token
      // check, proving the token was accepted rather than the route being
      // unreachable for some other reason.
      const reply = await h.req('/api/questions/wait', {
        method: 'POST',
        body: JSON.stringify({ sessionId: ID, toolInput: { questions: [] } }),
        headers: { Authorization: 'Bearer s3cret' }
      });
      assert.equal(reply.status, 400);
      assert.equal(reply.json?.error, 'no usable questions');
    });
  }));

  check(await testAsync('a sessionId that fails ID_RE is 400 "bad sessionId" on all three', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const bad = '../../etc/passwd';
      const cases: Array<[string, unknown]> = [
        ['/api/questions/wait', { sessionId: bad, toolInput: QUESTION_INPUT }],
        ['/api/plans/wait', { sessionId: bad, toolInput: PLAN_INPUT }],
        ['/api/messages/wait', { sessionId: bad }]
      ];
      for (const [route, body] of cases) {
        const reply = await h.req(route, { method: 'POST', body: JSON.stringify(body) });
        assert.equal(reply.status, 400, `${route} must refuse`);
        assert.equal(reply.json?.error, 'bad sessionId');
      }
      assertNothingHeld('bad sessionId');
    });
  }));

  check(await testAsync('a missing sessionId is 400 "bad sessionId", not a wait keyed on ""', async () => {
    await withServer(ENV, async h => {
      const reply = await h.req('/api/messages/wait', { method: 'POST', body: JSON.stringify({}) });
      assert.equal(reply.status, 400);
      assert.equal(reply.json?.error, 'bad sessionId');
      assertNothingHeld('empty sessionId');
    });
  }));

  check(await testAsync('a non-JSON body is 400 "bad body", not a throw', async () => {
    await withServer(ENV, async h => {
      for (const route of ['/api/questions/wait', '/api/plans/wait', '/api/messages/wait']) {
        const reply = await h.req(route, { method: 'POST', body: '{not json' });
        assert.equal(reply.status, 400, `${route} must refuse`);
        assert.equal(reply.json?.error, 'bad body');
      }
      assertNothingHeld('bad body');
    });
  }));

  check(await testAsync('an unknown session is 404 on the question and plan waits', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const ghost = '99999999-9999-4999-8999-999999999999';
      const cases: Array<[string, unknown]> = [
        ['/api/questions/wait', { sessionId: ghost, toolInput: QUESTION_INPUT }],
        ['/api/plans/wait', { sessionId: ghost, toolInput: PLAN_INPUT }]
      ];
      for (const [route, body] of cases) {
        const reply = await h.req(route, { method: 'POST', body: JSON.stringify(body) });
        assert.equal(reply.status, 404, `${route} must refuse`);
        assert.equal(reply.json?.error, 'unknown session');
      }
      assertNothingHeld('unknown session');
    });
  }));

  check(await testAsync('the message wait deliberately does NOT check sessionExists', async () => {
    await withServer(ENV, async h => {
      // The mirror of the case above, and the reason it is worth its own test:
      // a Stop hook fires as the turn ends, which is exactly when the
      // transcript may not be flushed yet. Applying the question wait's
      // `sessionExists` check here would break every first turn.
      const ghost = '99999999-9999-4999-8999-999999999999';
      const held = h.open('/api/messages/wait', {
        body: JSON.stringify({ sessionId: ghost, timeoutMs: 60_000 })
      });
      await until(() => messageSessionIds().has(ghost), 'the unknown session is held anyway');
      held.abort();
      await until(() => !messageSessionIds().has(ghost), 'the hold is released on abort');
    });
  }));

  check(await testAsync('GET on a wait route is 405 with an Allow header', async () => {
    await withServer(ENV, async h => {
      for (const route of ['/api/questions/wait', '/api/plans/wait', '/api/messages/wait']) {
        const reply = await h.req(route);
        assert.equal(reply.status, 405, `${route} is POST-only`);
        assert.equal(reply.json?.error, 'method not allowed');
      }
    });
  }));

  /* ---------------------------------------- the hold, and its close cleanup */

  check(await testAsync('a question wait holds its response open and registers the session', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      let answered = false;
      const held = h.open('/api/questions/wait', {
        body: JSON.stringify({ sessionId: ID, toolInput: QUESTION_INPUT, timeoutMs: 600_000 })
      });
      void held.reply.then(() => { answered = true; }, () => undefined);

      await until(() => pendingSessionIds().has(ID), 'the question wait registers');
      // Give the event loop several turns: a handler that answered immediately
      // would have resolved by now.
      for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 5));
      assert.equal(answered, false, 'the response must stay held, not answer 200 straight away');

      held.abort();
      await until(() => !pendingSessionIds().has(ID), "res.on('close') cancels the entry");
    });
  }));

  check(await testAsync("a plan wait's entry is cancelled when the client disconnects", async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const held = h.open('/api/plans/wait', {
        body: JSON.stringify({ sessionId: ID, toolInput: PLAN_INPUT, timeoutMs: 600_000 })
      });
      await until(() => planSessionIds().has(ID), 'the plan wait registers');
      held.abort();
      // Without the close listener this entry would sit out the full 10 minutes
      // with the dashboard still offering a send-back nothing would read.
      await until(() => !planSessionIds().has(ID), "res.on('close') cancels the plan entry");
    });
  }));

  for (const [name, length, truncated] of [
    ['a plan over the cap is served as cut', 25_000, true], ['a plan that fits is served with no truncated key', 500, false]
  ] as const) {
    check(await testAsync(name, async () => {
      await withServer(ENV, async h => {
        h.plant(ID);
        const held = h.open('/api/plans/wait', {
          body: JSON.stringify({ sessionId: ID, toolInput: { plan: 'x'.repeat(length) }, timeoutMs: 600_000 })
        });
        await until(() => planSessionIds().has(ID), 'the plan wait registers');
        const pending = (await h.req(`/api/sessions/${ID}/plan`)).json?.pending as Record<string, unknown>;
        assert.equal((pending.plan as string).length, Math.min(length, 20_000));
        assert.equal('truncated' in pending, truncated);
        if (truncated) assert.equal(pending.truncated, true);
        held.abort();
        await until(() => !planSessionIds().has(ID), "res.on('close') cancels the plan entry");
      });
    }));
  }

  check(await testAsync("a message wait's entry is cancelled when the client disconnects", async () => {
    await withServer(ENV, async h => {
      const held = h.open('/api/messages/wait', {
        body: JSON.stringify({ sessionId: ID, timeoutMs: 600_000 })
      });
      await until(() => messageSessionIds().has(ID), 'the message wait registers');
      held.abort();
      await until(() => !messageSessionIds().has(ID), "res.on('close') cancels the message entry");
    });
  }));

  check(await testAsync('a disconnect does not evict a newer wait for the same session', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      // The stale-id rule in `pending.cancel`: the first hook's socket dying
      // must not take the second hook's live question with it. Without it, an
      // interrupted-and-retried hook silently loses its replacement.
      const first = h.open('/api/questions/wait', {
        body: JSON.stringify({ sessionId: ID, toolInput: QUESTION_INPUT, timeoutMs: 600_000 })
      });
      await until(() => pendingSessionIds().has(ID), 'the first wait registers');
      const firstId = ((await h.req(`/api/sessions/${ID}/question`)).json?.pending as { questionId: string }).questionId;

      const second = h.open('/api/questions/wait', {
        body: JSON.stringify({ sessionId: ID, toolInput: QUESTION_INPUT, timeoutMs: 600_000 })
      });
      // The second supersedes the first, which releases the first's response.
      const firstReply = await first.reply;
      assert.equal(firstReply.status, 200);
      assert.equal(firstReply.json?.status, 'superseded');

      const secondId = ((await h.req(`/api/sessions/${ID}/question`)).json?.pending as { questionId: string }).questionId;
      assert.notEqual(secondId, firstId, 'the store is holding the newer question');

      // Now the first socket goes away for good. Its close listener carries the
      // *old* questionId, so it must be a no-op.
      first.abort();
      for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 5));
      assert.ok(pendingSessionIds().has(ID), "a stale close must not evict the newer wait");

      second.abort();
      await until(() => !pendingSessionIds().has(ID), 'the newer wait is cancelled by its own close');
    });
  }));

  check(await testAsync('a held wait is answered 200 through /api/sessions/:id/answer', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      const held = h.open('/api/questions/wait', {
        body: JSON.stringify({ sessionId: ID, toolInput: QUESTION_INPUT, timeoutMs: 600_000 })
      });
      await until(() => pendingSessionIds().has(ID), 'the question wait registers');
      const pending = (await h.req(`/api/sessions/${ID}/question`)).json?.pending as { questionId: string };

      const posted = await h.req(`/api/sessions/${ID}/answer`, {
        method: 'POST',
        body: JSON.stringify({ questionId: pending.questionId, answers: [{ index: 0, selected: ['left'] }] })
      });
      assert.equal(posted.status, 200);
      assert.equal(posted.json?.ok, true);

      // The whole point of the hold: the hook's own response now completes.
      const result = await held.reply;
      assert.equal(result.status, 200);
      assert.equal(result.json?.status, 'answered');
      assert.match(String(result.json?.reason), /left/);
      assertNothingHeld('after the answer');
    });
  }));

  /* ------------------------------------- #178: the token-renewal turn */

  // A transcript in the project dir Claude Code names for `refreshCwd()` — where the dashboard's own `claude -p ok` turn writes.
  const plantRefresh = (home: string, id: string): void => {
    const dir = path.join(home, '.claude', 'projects', refreshCwd(home).replace(/[^A-Za-z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), '{}\n');
  };

  check(await testAsync('a token-refresh session\'s message wait is answered `dismissed` at once and holds nothing', async () => {
    await withServer(ENV, async h => {
      plantRefresh(h.home, ID);
      const reply = await h.req('/api/messages/wait', { method: 'POST', body: JSON.stringify({ sessionId: ID, timeoutMs: 600_000 }) });
      assert.equal(reply.status, 200);
      assert.equal(reply.json?.status, 'dismissed');
      assertNothingHeld('refresh session');
    });
  }));

  check(await testAsync('stop pushes: dropped for a token-refresh session, sent for any other (wait and notify/event)', async () => {
    await withServer(`${ENV}NTFY_TOPIC=t178\n`, async h => {
      const sent: NotifyPayload[] = [];
      setSender(payload => { sent.push(payload); });
      setLabelResolver(() => ({ repo: 'proj', name: null }));
      setIdleSource(() => null);
      try {
        setSettings({ notify: { enabled: true, events: { stop: true }, requireRemoteAnswer: false, requireAfk: false, requireAutoMode: false } });
        const REFRESH = '22222222-2222-4222-8222-222222222222';
        plantRefresh(h.home, REFRESH);

        await h.req('/api/messages/wait', { method: 'POST', body: JSON.stringify({ sessionId: REFRESH }) });
        const ev = await h.req('/api/notify/event', { method: 'POST', body: JSON.stringify({ sessionId: REFRESH, event: 'stop' }) });
        assert.equal(ev.status, 200);
        assert.equal(sent.length, 0, 'the refresh turn must never push');

        // The mirror: an ordinary session through the same two routes pushes both times, so the zero above is the refresh check and not a dead policy.
        const held = h.open('/api/messages/wait', { body: JSON.stringify({ sessionId: ID, timeoutMs: 600_000 }) });
        await until(() => messageSessionIds().has(ID), 'the ordinary wait registers');
        await h.req('/api/notify/event', { method: 'POST', body: JSON.stringify({ sessionId: ID, event: 'stop' }) });
        assert.equal(sent.length, 2);
        assert.match(sent[0].body, /^Finished — reply window open$/);
        held.abort();
        await until(() => !messageSessionIds().has(ID), 'the ordinary wait is released');
      } finally {
        resetNotify();
        resetSettings();
      }
    });
  }));

  /* ------------------------------- the two fire-and-forget notify routes */

  const GHOST = '99999999-9999-4999-8999-999999999999';

  check(await testAsync('POST /api/permissions/notify: every refusal is a 400/404 that registers nothing, and a known session registers', async () => {
    await withServer(ENV, async h => {
      h.plant(ID);
      try {
        const cases: Array<[string, number, string]> = [
          ['{not json', 400, 'bad body'],
          [JSON.stringify({ sessionId: '../../etc/passwd' }), 400, 'bad sessionId'],
          [JSON.stringify({}), 400, 'bad sessionId'],
          [JSON.stringify({ sessionId: GHOST }), 404, 'unknown session']
        ];
        for (const [body, status, error] of cases) {
          const reply = await h.req('/api/permissions/notify', { method: 'POST', body });
          assert.equal(reply.status, status, `${body} must be refused with ${status}`);
          assert.equal(reply.json?.error, error);
          assert.equal(permissionWaits().size, 0, `${body} registered a permission wait`);
        }
        // The mirror: the same route takes a planted session, so the zeros above are the gates and not a dead store.
        const reply = await h.req('/api/permissions/notify', { method: 'POST', body: JSON.stringify({ sessionId: ID }) });
        assert.equal(reply.status, 200);
        assert.deepEqual(reply.json, { ok: true });
        assert.ok(permissionWaits().has(ID), 'the known session is registered');
      } finally {
        resetPermissions();
      }
    });
  }));

  check(await testAsync('POST /api/notify/event: bad body, id or event is a 400 that pushes nothing; an unknown session still pushes', async () => {
    await withServer(`${ENV}NTFY_TOPIC=tevent\n`, async h => {
      h.plant(ID);
      const sent: NotifyPayload[] = [];
      setSender(payload => { sent.push(payload); });
      setLabelResolver(() => ({ repo: 'proj', name: null }));
      setIdleSource(() => null);
      try {
        setSettings({ notify: { enabled: true, events: { stop: true }, requireRemoteAnswer: false, requireAfk: false, requireAutoMode: false } });
        const cases: Array<[string, string]> = [
          ['{not json', 'bad body'],
          [JSON.stringify({ sessionId: '../../etc/passwd', event: 'stop' }), 'bad sessionId'],
          [JSON.stringify({ sessionId: ID, event: 'bogus' }), 'bad event'],
          // A real NotifyEvent, but raised server-side: the route takes only HookNotifyEvent.
          [JSON.stringify({ sessionId: ID, event: 'routine-failed' }), 'bad event'],
          [JSON.stringify({ sessionId: ID }), 'bad event']
        ];
        for (const [body, error] of cases) {
          const reply = await h.req('/api/notify/event', { method: 'POST', body });
          assert.equal(reply.status, 400, `${body} must be refused`);
          assert.equal(reply.json?.error, error);
        }
        assert.equal(sent.length, 0, 'a refused event must never push');

        // The route deliberately skips `sessionExists` (a stop hook can beat its transcript to disk), so a ghost id still pushes.
        const reply = await h.req('/api/notify/event', { method: 'POST', body: JSON.stringify({ sessionId: GHOST, event: 'stop' }) });
        assert.equal(reply.status, 200);
        assert.equal(sent.length, 1);
      } finally {
        resetNotify();
        resetSettings();
      }
    });
  }));

  /* ------------------------------------------ a failed turn's push (#735) */

  /** Notify on, `stop` on, every other layer off but the ones a case passes in. */
  const stopPolicy = (over: Record<string, boolean> = {}) =>
    setSettings({ notify: { enabled: true, events: { stop: true }, requireRemoteAnswer: false, requireAfk: false, requireAutoMode: false, ...over } });

  check(await testAsync('POST /api/notify/event with failure: one Turn failed push tagged warning; without it, Task finished with white_check_mark', async () => {
    await withServer(`${ENV}NTFY_TOPIC=tfail\n`, async h => {
      const sent: NotifyPayload[] = [];
      setSender(payload => { sent.push(payload); });
      setLabelResolver(() => ({ repo: 'proj', name: null }));
      setIdleSource(() => null);
      try {
        stopPolicy();
        const failed = await h.req('/api/notify/event', { method: 'POST', body: JSON.stringify({ sessionId: ID, event: 'stop', failure: 'rate_limit' }) });
        assert.equal(failed.status, 200);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].body, 'Turn failed — rate limit');
        assert.equal(sent[0].tags, 'warning');

        // The mirror: no failure key is the ordinary stop push, untouched.
        await h.req('/api/notify/event', { method: 'POST', body: JSON.stringify({ sessionId: ID, event: 'stop' }) });
        assert.equal(sent.length, 2);
        assert.equal(sent[1].body, 'Task finished');
        assert.equal(sent[1].tags, 'white_check_mark');
      } finally {
        resetNotify();
        resetSettings();
      }
    });
  }));

  check(await testAsync('POST /api/notify/event: a non-string, non-stop or 65-character failure is 400 bad failure and pushes nothing', async () => {
    await withServer(`${ENV}NTFY_TOPIC=tfail\n`, async h => {
      const sent: NotifyPayload[] = [];
      setSender(payload => { sent.push(payload); });
      setLabelResolver(() => ({ repo: 'proj', name: null }));
      setIdleSource(() => null);
      try {
        stopPolicy();
        setSettings({ notify: { events: { question: true } } });
        const bodies = [
          { sessionId: ID, event: 'stop', failure: 42 },
          { sessionId: ID, event: 'question', failure: 'rate_limit' },
          { sessionId: ID, event: 'stop', failure: 'a'.repeat(65) }
        ];
        for (const body of bodies) {
          const reply = await h.req('/api/notify/event', { method: 'POST', body: JSON.stringify(body) });
          assert.equal(reply.status, 400, `${JSON.stringify(body)} must be refused`);
          assert.equal(reply.json?.error, 'bad failure');
        }
        assert.equal(sent.length, 0, 'a refused failure must never push');
        // The mirror of the length cap: 64 characters is taken.
        const ok = await h.req('/api/notify/event', { method: 'POST', body: JSON.stringify({ sessionId: ID, event: 'stop', failure: 'a'.repeat(64) }) });
        assert.equal(ok.status, 200);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].body, 'Turn failed — API error');
      } finally {
        resetNotify();
        resetSettings();
      }
    });
  }));

  check(await testAsync('POST /api/notify/event with failure and no permissionMode: requireAutoMode reads the mode from the transcript', async () => {
    await withServer(`${ENV}NTFY_TOPIC=tfail\n`, async h => {
      const sent: NotifyPayload[] = [];
      setSender(payload => { sent.push(payload); });
      setLabelResolver(() => ({ repo: 'proj', name: null }));
      setIdleSource(() => null);
      const AUTO = '33333333-3333-4333-8333-333333333333';
      const MANUAL = '44444444-4444-4444-8444-444444444444';
      try {
        stopPolicy({ requireAutoMode: true });
        h.plant(AUTO, [{ ...(userRecord(`${AUTO}-u1`, 'go', h.home) as object), permissionMode: 'auto' }]);
        h.plant(MANUAL, [{ ...(userRecord(`${MANUAL}-u1`, 'go', h.home) as object), permissionMode: 'default' }]);
        const post = (sessionId: string) =>
          h.req('/api/notify/event', { method: 'POST', body: JSON.stringify({ sessionId, event: 'stop', failure: 'rate_limit' }) });

        assert.equal((await post(AUTO)).status, 200);
        assert.equal(sent.length, 1, 'an auto-mode transcript opens the gate');
        assert.equal(sent[0].body, 'Turn failed — rate limit');

        assert.equal((await post(MANUAL)).status, 200);
        assert.equal(sent.length, 1, 'a default-mode transcript keeps it shut');
        assert.equal((await post(GHOST)).status, 200);
        assert.equal(sent.length, 1, 'no transcript at all fails closed');
      } finally {
        resetNotify();
        resetSettings();
      }
    });
  }));

  check(await testAsync('POST /api/notify/event with failure from a token-refresh session: 200 and no push', async () => {
    await withServer(`${ENV}NTFY_TOPIC=tfail\n`, async h => {
      const sent: NotifyPayload[] = [];
      setSender(payload => { sent.push(payload); });
      setLabelResolver(() => ({ repo: 'proj', name: null }));
      setIdleSource(() => null);
      try {
        stopPolicy();
        const REFRESH = '22222222-2222-4222-8222-222222222222';
        plantRefresh(h.home, REFRESH);
        const reply = await h.req('/api/notify/event', { method: 'POST', body: JSON.stringify({ sessionId: REFRESH, event: 'stop', failure: 'rate_limit' }) });
        assert.equal(reply.status, 200);
        assert.equal(sent.length, 0);
      } finally {
        resetNotify();
        resetSettings();
      }
    });
  }));

  // #592: the two routes above are only ever exercised as a trusted loopback peer. Each body here is one the route would take and push for, so a 403
  // with nothing registered and nothing sent can only be the write gate.
  const UNTRUSTED: Array<{ who: string; env: string; headers: Record<string, string>; error: string }> = [
    { who: 'a LAN peer', env: '', headers: { 'X-Forwarded-For': '192.168.1.5' }, error: 'read-only from this network' },
    {
      who: 'a tunnel caller with a bad token', env: 'ANSWER_TOKEN=the-real-token\n',
      headers: { 'X-Forwarded-For': '203.0.113.7', Authorization: 'Bearer wrong-token' }, error: 'bad token'
    }
  ];
  for (const u of UNTRUSTED) {
    check(await testAsync(`POST /api/permissions/notify and /api/notify/event from ${u.who}: 403, nothing registered, no push`, async () => {
      await withServer(`${ENV}${u.env}NTFY_TOPIC=tgate\n`, async h => {
        h.plant(ID);
        const sent: NotifyPayload[] = [];
        setSender(payload => { sent.push(payload); });
        setLabelResolver(() => ({ repo: 'proj', name: null }));
        setIdleSource(() => null);
        try {
          setSettings({
            notify: { enabled: true, events: { stop: true, permission: true }, requireRemoteAnswer: false, requireAfk: false, requireAutoMode: false }
          });
          const perm = await h.req('/api/permissions/notify', { method: 'POST', body: JSON.stringify({ sessionId: ID }), headers: u.headers });
          assert.equal(perm.status, 403);
          assert.equal(perm.json?.error, u.error);
          assert.equal(permissionWaits().size, 0, 'a refused permission notice must not light up the row');

          const ev = await h.req('/api/notify/event', { method: 'POST', body: JSON.stringify({ sessionId: ID, event: 'stop' }), headers: u.headers });
          assert.equal(ev.status, 403);
          assert.equal(ev.json?.error, u.error);
          assert.equal(sent.length, 0, 'a refused request must never push');

          // The mirror: the same two bodies from loopback register and push both times, so the zeros above are the gate and not a dead policy.
          assert.equal((await h.req('/api/permissions/notify', { method: 'POST', body: JSON.stringify({ sessionId: ID }) })).status, 200);
          assert.equal((await h.req('/api/notify/event', { method: 'POST', body: JSON.stringify({ sessionId: ID, event: 'stop' }) })).status, 200);
          assert.ok(permissionWaits().has(ID));
          assert.equal(sent.length, 2, 'one permission push, one stop push');
        } finally {
          resetPermissions();
          resetNotify();
          resetSettings();
        }
      });
    }));
  }

  /* ------------------------------------- #781: a headless hold opens only for a child this server spawned */

  const OWNED = '33333333-3333-4333-8333-333333333333';
  const ownedLaunch = (h: { cfg: unknown }): void => {
    setSpawner(() => fakeChild());
    launch(h.cfg as Parameters<typeof launch>[0], { dirName: 'enc', name: 'p', path: '/tmp/p', lastActiveMs: Date.now() },
      { prompt: 'x', permissionMode: 'auto' }, undefined, OWNED);
  };

  check(await testAsync('headless, not this server\'s child: answered `dismissed` at once, holds nothing, pushes "finished" once — none mid-conversation', async () => {
    await withServer(`${ENV}NTFY_TOPIC=t781\n`, async h => {
      const sent: NotifyPayload[] = [];
      setSender(payload => { sent.push(payload); });
      setLabelResolver(() => ({ repo: 'proj', name: null }));
      setIdleSource(() => null);
      resetLaunches();
      try {
        setSettings({ notify: { enabled: true, events: { stop: true }, requireRemoteAnswer: false, requireAfk: false, requireAutoMode: false } });
        const first = await h.req('/api/messages/wait', { method: 'POST', body: JSON.stringify({ sessionId: ID, timeoutMs: 1_000, headless: true }) });
        assert.equal(first.status, 200);
        assert.equal(first.json?.status, 'dismissed');
        assertNothingHeld('unowned headless');
        assert.equal(sent.length, 1, 'the finished push still goes out');
        assert.doesNotMatch(sent[0].body, /reply window open/, 'no window opened, so the push must not say one did');

        const mid = await h.req('/api/messages/wait', {
          method: 'POST', body: JSON.stringify({ sessionId: ID, timeoutMs: 1_000, headless: true, stopHookActive: true })
        });
        assert.equal(mid.json?.status, 'dismissed');
        assert.equal(sent.length, 1, 'a mid-conversation stop never pushes');
      } finally {
        resetNotify();
        resetSettings();
      }
    });
  }));

  check(await testAsync('headless, a live child this server spawned: the hold registers (the mirror of the refusal above)', async () => {
    await withServer(ENV, async h => {
      resetLaunches();
      try {
        ownedLaunch(h);
        const held = h.open('/api/messages/wait', { body: JSON.stringify({ sessionId: OWNED, timeoutMs: 600_000, headless: true }) });
        await until(() => messageSessionIds().has(OWNED), 'the owned headless wait registers');
        held.abort();
        await until(() => !messageSessionIds().has(OWNED), 'the owned wait is released');
      } finally {
        setSpawner(null);
        resetLaunches();
      }
    });
  }));

  check(await testAsync('not headless, not this server\'s child: the hold registers, as before #781', async () => {
    await withServer(ENV, async h => {
      resetLaunches();
      const held = h.open('/api/messages/wait', { body: JSON.stringify({ sessionId: ID, timeoutMs: 600_000, headless: false }) });
      await until(() => messageSessionIds().has(ID), 'the terminal-backed wait registers');
      held.abort();
      await until(() => !messageSessionIds().has(ID), 'released');
    });
  }));

  check(await testAsync('a token-refresh session sent headless still takes the refresh backstop first: dismissed, no push', async () => {
    await withServer(`${ENV}NTFY_TOPIC=t781r\n`, async h => {
      const sent: NotifyPayload[] = [];
      setSender(payload => { sent.push(payload); });
      setLabelResolver(() => ({ repo: 'proj', name: null }));
      setIdleSource(() => null);
      resetLaunches();
      try {
        setSettings({ notify: { enabled: true, events: { stop: true }, requireRemoteAnswer: false, requireAfk: false, requireAutoMode: false } });
        plantRefresh(h.home, ID);
        const reply = await h.req('/api/messages/wait', { method: 'POST', body: JSON.stringify({ sessionId: ID, headless: true }) });
        assert.equal(reply.json?.status, 'dismissed');
        assert.equal(sent.length, 0, 'the refresh turn never pushes, headless or not');
      } finally {
        resetNotify();
        resetSettings();
      }
    });
  }));

  /* ------------------------------------- a question at the desk is held only for a session this server spawned */

  const HOLDS: { label: string; owned: boolean; headless: boolean; atDesk: boolean; held: boolean; flag: boolean }[] = [
    { label: 'our child, at the desk', owned: true, headless: true, atDesk: true, held: true, flag: true },
    { label: 'our child, away', owned: true, headless: true, atDesk: false, held: true, flag: true },
    // An editor extension has no TTY either, and does draw a dialog: at the desk it keeps it, away the phone still gets the question.
    { label: 'another program\'s session, at the desk', owned: false, headless: true, atDesk: true, held: false, flag: false },
    { label: 'another program\'s session, away', owned: false, headless: true, atDesk: false, held: true, flag: false },
    { label: 'our child, now in a front end with a dialog, away', owned: true, headless: false, atDesk: false, held: true, flag: false },
  ];
  for (const c of HOLDS) {
    check(await testAsync(`question wait, ${c.label}: ${c.held ? `held${c.flag ? ', marked headless' : ''}` : 'dismissed at once'}`, async () => {
      await withServer(ENV, async h => {
        resetLaunches();
        try {
          if (c.owned) ownedLaunch(h);
          const id = c.owned ? OWNED : ID;
          h.plant(id);
          await h.req('/api/health');
          const body = JSON.stringify({ sessionId: id, toolInput: QUESTION_INPUT, timeoutMs: c.held ? 600_000 : 5_000, headless: c.headless, atDesk: c.atDesk });
          if (!c.held) {
            const r = await h.req('/api/questions/wait', { method: 'POST', body });
            assert.equal(r.status, 200);
            assert.deepEqual(r.json, { status: 'dismissed' });
            assertNothingHeld(c.label);
            return;
          }
          const held = h.open('/api/questions/wait', { body });
          await until(() => pendingSessionIds().has(id), 'the question registers');
          const pending = (await h.req(`/api/sessions/${id}/question`)).json?.pending as { headless?: boolean };
          assert.equal(pending.headless === true, c.flag);
          held.abort();
          await until(() => !pendingSessionIds().has(id), 'released');
        } finally {
          setSpawner(null);
          resetLaunches();
        }
      });
    }));
  }

  check(await testAsync('question wait, our child: once nobody answered, the next one comes back at once with no push, until the user replies', async () => {
    await withServer(`${ENV}NTFY_TOPIC=tcap\n`, async h => {
      const sent: NotifyPayload[] = [];
      setSender(payload => { sent.push(payload); });
      setLabelResolver(() => ({ repo: 'proj', name: null }));
      setIdleSource(() => null);
      resetLaunches();
      try {
        setSettings({ notify: { enabled: true, events: { question: true }, requireRemoteAnswer: false, requireAfk: false, requireAutoMode: false } });
        ownedLaunch(h);
        h.plant(OWNED);
        await h.req('/api/health');
        const body = JSON.stringify({ sessionId: OWNED, toolInput: QUESTION_INPUT, timeoutMs: 600_000, headless: true, atDesk: false });
        const first = h.open('/api/questions/wait', { body });
        await until(() => pendingSessionIds().has(OWNED), 'the first question registers');
        await until(() => sent.length === 1, 'the first question pushes');
        first.abort();
        await until(() => !pendingSessionIds().has(OWNED), 'the first wait ends unanswered');

        // The shortest window the server grants, so a hold that should not happen fails here in seconds; the words tell the two ends apart.
        const second = await h.req('/api/questions/wait', { method: 'POST', body: JSON.stringify({ ...JSON.parse(body), timeoutMs: 5_000 }) });
        assert.equal(second.status, 200);
        assert.equal(second.json?.status, 'timeout');
        assert.match(String(second.json?.unansweredReason), /earlier question/);
        assertNothingHeld('second question');
        assert.equal(sent.length, 1, 'a question nobody can answer pushes nothing');

        const reply = h.open('/api/messages/wait', { body: JSON.stringify({ sessionId: OWNED, timeoutMs: 600_000, headless: true }) });
        await until(() => messageSessionIds().has(OWNED), 'the reply window opens');
        const { messageId } = getPendingMessage(OWNED)!;
        const said = await h.req(`/api/sessions/${OWNED}/message-answer`, { method: 'POST', body: JSON.stringify({ messageId, text: 'go on' }) });
        assert.equal(said.status, 200);
        reply.abort();

        const third = h.open('/api/questions/wait', { body });
        await until(() => pendingSessionIds().has(OWNED), 'held again after the reply');
        third.abort();
        await until(() => !pendingSessionIds().has(OWNED), 'released');
      } finally {
        setSpawner(null);
        resetLaunches();
        resetNotify();
        resetSettings();
        resetQuestions();
      }
    });
  }));

  console.log(`\n  ${ok}/${total} passed`);
  return total - ok;
}
