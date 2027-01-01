/** `ChatDrawer` mounted in a browser over a stubbed API: the head and sidecar facts, each transcript state, message rendering and folding under a held
 * panel, the filter, paging and scroll anchoring, every exit and the draft or dictated take that holds it open, the follow-up text that outlives its box,
 * the hand-over control and the session-id copy button. */
import assert from 'node:assert';

import { act, createElement as h } from 'react';

import { $, click, installDom, json, render, settle, test, typeInto, type Dom, type Mounted } from '../client-dom.js';
import type { ChatMessage, ChatToolCall, Session, SessionChat, SessionSpend, TaskProposal } from '../../shared/types.js';

const SID = '3f2a9c4e-7b1d-4e8a-9c2f-5d6e7a8b9c01';

/** The fake recorder the mic drives: `stop()` flushes one chunk and fires `onstop`, as a real one does. */
class FakeRecorder {
  static isTypeSupported(): boolean { return false; }
  mimeType = '';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start(): void {}
  stop(): void { this.ondataavailable?.({ data: new Blob(['audio']) }); this.onstop?.(); }
}

function session(over: Partial<Session> = {}): Session {
  return {
    id: SID, project: 'aurora-api', projectPath: '/code/aurora-api', repo: null, sessionName: null, gitBranch: 'main', model: 'claude-opus-4-6',
    effort: null, tokens: 50_000, contextWindow: 200_000, contextPct: 25, status: 'working', surface: 'local', remoteQuestion: false,
    remotePlan: false, remoteReply: false, permissionWait: false, activity: null, lastTimestamp: null, updatedMs: 0, version: null,
    kaizenLesson: null, tasks: null, taskPlan: null, ...over
  };
}

function msg(uuid: string, role: ChatMessage['role'], text: string, tools: ChatToolCall[] = [], over: Partial<ChatMessage> = {}): ChatMessage {
  return { uuid, role, ts: null, text, textTruncated: false, tools, ...over };
}

function page(messages: ChatMessage[], over: Partial<SessionChat> = {}): SessionChat {
  return { id: SID, messages, cursor: 100, headOffset: 0, hasMore: false, ...over };
}

/** What the stub API answers; a test sets the parts it needs before mounting. */
interface Api {
  chat: (url: string) => unknown;
  spend: SessionSpend | null;
  question: unknown;
  plan: unknown;
  /** The open window; a function answers the whole request. */
  message: unknown;
  pr: unknown;
  proposals: TaskProposal[];
  spawn: () => unknown;
  messageAnswer: () => unknown;
  /** Set: the host has a dictation engine, and this answers the upload. */
  transcribe: (() => unknown) | null;
}

const blank = (): Api => ({
  chat: url => (url.includes('after=') ? page([]) : page([msg('u1', 'user', 'hello')])),
  spend: null, question: null, plan: null, message: null, pr: null, proposals: [],
  spawn: () => json({ error: 'nope' }, 500),
  messageAnswer: () => ({ ok: true }),
  transcribe: null
});

export async function run(): Promise<number> {
  console.log('\n=== chat drawer component ===\n');
  const dom: Dom = installDom();
  Object.defineProperty(dom.window, 'isSecureContext', { configurable: true, value: true });
  const g = globalThis as Record<string, unknown>;
  const savedRecorder = Object.getOwnPropertyDescriptor(g, 'MediaRecorder');
  g.MediaRecorder = FakeRecorder;
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } });
  const { default: ChatDrawer } = await import('../../client/src/components/ChatDrawer.js');
  const { resetTranscribeCache } = await import('../../client/src/hooks/useTranscribeAvailable.js');
  const { resetSpendStore } = await import('../../client/src/hooks/useSessionSpend.js');
  const { DESKTOP_OPENED_TEXT, DESKTOP_STOP_FIRST_TEXT, DESKTOP_OWNED_TEXT, DESKTOP_HANDOVER_FAILED_TEXT } =
    await import('../../client/src/lib/launchSurface.js');
  const { HANDOVER_NEEDS_TOKEN_TEXT, STILL_RUNNING_HINT } = await import('../../client/src/lib/resume.js');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };

  let api = blank();
  dom.onFetch(url => {
    const path = url.split('?')[0];
    if (path === '/api/spawn') return api.spawn();
    if (path === '/api/health') return { transcribe: api.transcribe !== null };
    if (path === '/api/transcribe' && api.transcribe) return api.transcribe();
    if (path.endsWith('/chat')) return api.chat(url);
    if (path === '/api/spend') return api.spend ? { spends: [api.spend] } : json({}, 404);
    if (path.endsWith('/question')) return { id: SID, pending: api.question };
    if (path.endsWith('/plan')) return { id: SID, pending: api.plan };
    if (path.endsWith('/message-answer')) return api.messageAnswer();
    if (path.endsWith('/message')) return typeof api.message === 'function' ? api.message() : { id: SID, pending: api.message };
    if (path.endsWith('/proposals')) return { id: SID, proposals: api.proposals };
    if (path.endsWith('/pr')) return { id: SID, pr: api.pr };
    return json({}, 404);
  });

  /** Mount the drawer, counting `onClose` calls. */
  async function mount(s: Session, extra: { spawnAvailable?: boolean; desktopAvailable?: boolean } = {}) {
    const closes = { n: 0 };
    const m = await render(h(ChatDrawer, { session: s, onClose: () => { closes.n++; }, ...extra }));
    return { m, closes };
  }
  const texts = (root: ParentNode, sel: string) => [...root.querySelectorAll(sel)].map(e => e.textContent);
  const later = (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)); });

  async function done(m: { unmount(): Promise<void> }) {
    await m.unmount();
    localStorage.clear();
    resetTranscribeCache();
    api = blank();
    dom.calls.length = 0;
  }

  try {
    tally(await test('head: the session name over a project pill, or the project alone; ✕ closes', async () => {
      const named = await mount(session({ sessionName: 'Rate limits' }));
      assert.strictEqual($(named.m.container, '.chat-title').textContent, 'Rate limits');
      assert.strictEqual($(named.m.container, '.chat-head .proj-pill').textContent, 'aurora-api');
      assert.ok(named.m.container.querySelector('.chat-desktop') === null, 'unexpected .chat-desktop');
      await click($(named.m.container, '.chat-x'));
      assert.strictEqual(named.closes.n, 1);
      await done(named.m);
      const bare = await mount(session());
      assert.strictEqual($(bare.m.container, '.chat-title').textContent, 'aurora-api');
      assert.ok(bare.m.container.querySelector('.chat-head .proj-pill') === null, 'unexpected .chat-head .proj-pill');
      await done(bare.m);
    }));

    tally(await test('a named worktree session shows its repo in the head pill and the Project fact, whose tooltip keeps the full path', async () => {
      const wt = { project: 'zen-joliot-19719c', repo: 'backlog-manager', projectPath: '/code/backlog-manager/.claude/worktrees/zen-joliot-19719c' };
      const named = await mount(session({ ...wt, sessionName: 'Rate limits' }));
      assert.strictEqual($(named.m.container, '.chat-head .proj-pill').textContent, 'backlog-manager');
      assert.strictEqual($(named.m.container, '.chat-facts .f b').textContent, 'backlog-manager');
      assert.strictEqual($(named.m.container, '.chat-facts .f b').getAttribute('title'), wt.projectPath);
      await done(named.m);
      const bare = await mount(session(wt));
      assert.strictEqual($(bare.m.container, '.chat-title').textContent, 'zen-joliot-19719c');
      await done(bare.m);
    }));

    tally(await test('sidecar: context gauge (amber from 70%, capped at 100% wide), facts with branch, effort, surface, count and the live tool', async () => {
      const { m } = await mount(session({
        projectPath: '/code/aurora-api', contextPct: 140, tokens: 280_000, gitBranch: 'feat/x', effort: 'high', surface: 'dashboard',
        activity: { tool: 'Edit', detail: 'src/a.ts' }
      }));
      assert.strictEqual($(m.container, '.kv .metric').className, 'metric warn');
      assert.strictEqual($(m.container, '.kv .metric').textContent, '140%');
      assert.strictEqual($<HTMLElement>(m.container, '.track .fill').style.width, '100%');
      const facts = Object.fromEntries([...m.container.querySelectorAll('.chat-facts .f')].map(f => [f.querySelector('span')!.textContent, f.querySelector('b, button')!.textContent]));
      assert.deepStrictEqual(facts, {
        Project: 'aurora-api', Branch: 'feat/x', Model: 'claude-opus-4-6', Effort: 'high', Session: '3f2a9c4e…', Surface: 'dashboard',
        Messages: '1 loaded', Now: 'Edit'
      });
      assert.strictEqual([...m.container.querySelectorAll('.chat-facts .f b')].at(-1)!.getAttribute('title'), 'Edit src/a.ts');
      assert.strictEqual($(m.container, '.chat-facts .f b').getAttribute('title'), '/code/aurora-api');
      await done(m);
    }));

    tally(await test('sidecar: under 70% the gauge is plain; no branch, effort or surface rows; Now reads — with no tool; a tool without detail titles bare', async () => {
      const { m } = await mount(session({ gitBranch: null, contextPct: 0, projectPath: null }));
      assert.strictEqual($(m.container, '.kv .metric').className, 'metric');
      assert.strictEqual($(m.container, '.chat-facts .f b').getAttribute('title'), 'aurora-api');
      assert.deepStrictEqual(texts(m.container, '.chat-facts .f span'), ['Project', 'Model', 'Session', 'Messages', 'Now']);
      assert.strictEqual([...m.container.querySelectorAll('.chat-facts .f b')].at(-1)!.textContent, '—');
      await m.rerender(h(ChatDrawer, { session: session({ activity: { tool: 'Bash', detail: '' } }), onClose: () => {} }));
      assert.strictEqual([...m.container.querySelectorAll('.chat-facts .f b')].at(-1)!.getAttribute('title'), 'Bash');
      await done(m);
    }));

    tally(await test('tokens spent: the total, with the main/subagent split only when subagents spent; an errored poll keeps the last figure', async () => {
      api.spend = { id: SID, main: 1000, subagents: 0, total: 1000, compactions: 0, uncountedSubagents: 0 };
      const { m } = await mount(session());
      const card = () => [...m.container.querySelectorAll('.kv')].find(k => k.querySelector('.k')?.textContent === 'Tokens spent');
      assert.ok(card());
      assert.ok(card()!.querySelector('.cap') === null, 'unexpected .cap');
      api.spend = { id: SID, main: 1000, subagents: 2000, total: 3000, compactions: 1, uncountedSubagents: 0 };
      await dom.tick();
      assert.ok(card()!.querySelector('.metric')!.textContent!.startsWith('≥'));
      assert.ok(card()!.querySelector('.cap')!.textContent!.includes('subagents'));
      const before = card()!.querySelector('.metric')!.textContent;
      api.spend = { id: SID, main: 0, subagents: 0, total: 0, compactions: 0, uncountedSubagents: 0, error: true };
      await dom.tick();
      assert.strictEqual(card()!.querySelector('.metric')!.textContent, before);
      await done(m);
      resetSpendStore(); // the store keeps a figure past unmount, so a reopened drawer shows it at once; this mount asks for a cold one
      const none = await mount(session());
      assert.strictEqual([...none.m.container.querySelectorAll('.kv .k')].map(k => k.textContent).includes('Tokens spent'), false);
      await done(none.m);
    }));

    tally(await test('transcript states: loading, unreadable, empty', async () => {
      let answer!: (v: unknown) => void;
      api.chat = () => new Promise(r => { answer = r; });
      const { m } = await mount(session());
      assert.strictEqual($(m.container, '.chat-empty').textContent, 'Loading chat…');
      answer({ id: SID, messages: [], cursor: 0, headOffset: 0, hasMore: false, error: true });
      await settle();
      assert.strictEqual($(m.container, '.chat-empty').textContent, 'Couldn’t read this session’s transcript.');
      await done(m);
      api.chat = () => page([]);
      const empty = await mount(session());
      assert.strictEqual($(empty.m.container, '.chat-empty').textContent, 'No messages in this transcript yet.');
      assert.strictEqual($(empty.m.container, '.chat-count').textContent, '0 shown');
      await done(empty.m);
    }));

    tally(await test('messages: role and time, markdown text, truncation marks, a body tool as an open block with its hint, a one-line tool, an agent tool', async () => {
      api.chat = () => page([
        msg('u1', 'user', 'do it', [], { ts: '2026-12-01T10:05:00Z' }),
        msg('a1', 'assistant', 'long answer', [
          { name: 'ExitPlanMode', detail: '', body: 'the **plan**', bodyTruncated: true },
          { name: 'Bash', detail: 'pnpm test' },
          { name: 'Agent', detail: 'explore' },
          { name: 'Read', detail: '' },
          { name: 'Custom', detail: '', body: 'b' }
        ], { textTruncated: true, ts: 'not a date' })
      ]);
      const { m } = await mount(session());
      const [u, a] = [...m.container.querySelectorAll('.cmsg')];
      assert.deepStrictEqual([u.className, a.className], ['cmsg user', 'cmsg assistant']);
      assert.deepStrictEqual(texts(m.container, '.cmsg-role'), ['you', 'claude']);
      assert.notStrictEqual(u.querySelector('.cmsg-ts')!.textContent, '');
      assert.strictEqual(a.querySelector('.cmsg-ts')!.textContent, '');
      assert.deepStrictEqual(texts(a, '.cmsg-cut'), ['… truncated', '… truncated']);
      const blocks = [...a.querySelectorAll<HTMLDetailsElement>('details.cmsg-plan')];
      assert.deepStrictEqual(blocks.map(b => b.open), [true, true]);
      assert.deepStrictEqual(blocks.map(b => b.querySelector('summary')!.textContent), ['ExitPlanMode proposed a plan', 'Custom ']);
      assert.ok(blocks[0].querySelector('.cmsg-text strong'));
      assert.deepStrictEqual(texts(a, '.cmsg-tool'), ['Bash pnpm test', 'Agent explore', 'Read']);
      assert.deepStrictEqual([...a.querySelectorAll('.cmsg-tool .tool')].map(t => t.className), ['tool', 'tool task', 'tool']);
      await done(m);
    }));

    tally(await test('filter: Text hides tool-only turns and You keeps only prompts, persisted; nothing matching says so, with the load-older hint when there is history', async () => {
      api.chat = url => (url.includes('after=') ? page([]) : page([msg('u1', 'user', 'hi'), msg('a1', 'assistant', '', [{ name: 'Bash', detail: 'ls' }])],
        { hasMore: true, headOffset: 50 }));
      const { m } = await mount(session());
      const seg = () => [...m.container.querySelectorAll<HTMLButtonElement>('.seg button')];
      assert.deepStrictEqual(seg().map(b => b.textContent), ['All', 'Text', 'You']);
      assert.deepStrictEqual(seg().map(b => b.getAttribute('aria-pressed')), ['true', 'false', 'false']);
      assert.strictEqual($(m.container, '.chat-count').textContent, '2 shown');
      await click(seg()[1]);
      assert.deepStrictEqual(seg().map(b => b.className), ['', 'on', '']);
      assert.strictEqual($(m.container, '.chat-count').textContent, '1 of 2 shown');
      assert.strictEqual(localStorage.getItem('dashboard.chatFilter'), '"text"');
      await click(seg()[2]);
      assert.strictEqual(m.container.querySelectorAll('.cmsg').length, 1);
      await done(m);

      localStorage.setItem('dashboard.chatFilter', '"prompts"');
      api.chat = () => page([msg('a1', 'assistant', 'only claude')], { hasMore: true, headOffset: 50 });
      const none = await mount(session());
      assert.strictEqual($(none.m.container, '.chat-empty').textContent, 'Nothing matches this filter in the 1 messages loaded — load older, or switch back to “all”.');
      await done(none.m);
      localStorage.setItem('dashboard.chatFilter', '"prompts"');
      api.chat = () => page([msg('a1', 'assistant', 'only claude')]);
      const noMore = await mount(session());
      assert.strictEqual($(noMore.m.container, '.chat-empty').textContent, 'Nothing matches this filter in the 1 messages loaded.');
      await done(noMore.m);
    }));

    tally(await test('filter: a stale stored value falls back to all', async () => {
      localStorage.setItem('dashboard.chatFilter', '"bogus"');
      const { m } = await mount(session());
      assert.strictEqual($(m.container, '.seg button.on').textContent, 'All');
      await done(m);
    }));

    tally(await test('scroll: an append follows a reader at the tail and leaves one who scrolled up where they are', async () => {
      let n = 1;
      api.chat = url => (url.includes('after=') ? page([msg('n' + n++, 'assistant', 'more')], { cursor: 100 + n }) : page([msg('u1', 'user', 'hi')]));
      const { m } = await mount(session());
      const body = $(m.container, '.chat-body');
      let sh = 1000;
      Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => sh });
      Object.defineProperty(body, 'clientHeight', { configurable: true, get: () => 200 });
      const scrollTo = async (top: number) => {
        await act(async () => { body.scrollTop = top; body.dispatchEvent(new Event('scroll', { bubbles: true })); });
      };
      await scrollTo(300);
      sh = 1200;
      await dom.tick();
      assert.strictEqual(m.container.querySelectorAll('.cmsg').length, 2);
      assert.strictEqual(body.scrollTop, 300, 'a reader up the page is not yanked');
      await scrollTo(990);
      sh = 1400;
      await dom.tick();
      assert.strictEqual(body.scrollTop, 1400, 'a reader at the tail follows it');
      await done(m);
    }));

    tally(await test('load older: the button asks ?before=, shows loading…, and a prepend shifts the position by the height it added', async () => {
      let release!: () => void;
      let sh = 1000;
      api.chat = url => {
        if (url.includes('before=50')) {
          return new Promise(r => { release = () => { sh = 1600; r(page([msg('o1', 'user', 'older')], { headOffset: 0, hasMore: false })); }; });
        }
        return url.includes('after=') ? page([]) : page([msg('u1', 'user', 'hi')], { headOffset: 50, hasMore: true });
      };
      const { m } = await mount(session());
      const body = $(m.container, '.chat-body');
      Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => sh });
      Object.defineProperty(body, 'clientHeight', { configurable: true, get: () => 200 });
      await act(async () => { body.scrollTop = 0; body.dispatchEvent(new Event('scroll', { bubbles: true })); });
      body.scrollTop = 100;
      await act(async () => { body.dispatchEvent(new Event('scroll', { bubbles: true })); });
      await click($(m.container, '.chat-older'));
      assert.ok(dom.calls.some(c => c.url.includes('before=50')));
      const older = $<HTMLButtonElement>(m.container, '.chat-older');
      assert.deepStrictEqual([older.textContent, older.disabled], ['loading…', true]);
      await act(async () => { release(); });
      await settle();
      assert.deepStrictEqual(texts(m.container, '.cmsg-text'), ['older', 'hi']);
      assert.ok(m.container.querySelector('.chat-older') === null, 'unexpected .chat-older');
      assert.strictEqual(body.scrollTop, 700, 'kept the reader on the same line: 100 + 600 added');
      await done(m);
    }));

    tally(await test('load older: an empty older page prepends nothing and drops the button', async () => {
      api.chat = url => {
        if (url.includes('before=')) return page([], { headOffset: 0, hasMore: false });
        return url.includes('after=') ? page([]) : page([msg('u1', 'user', 'hi')], { headOffset: 50, hasMore: true });
      };
      const { m } = await mount(session());
      await click($(m.container, '.chat-older'));
      assert.ok(m.container.querySelector('.chat-older') === null, 'unexpected .chat-older');
      assert.deepStrictEqual(texts(m.container, '.cmsg-text'), ['hi']);
      await done(m);
    }));

    tally(await test('exits: Escape and a scrim tap close; a tap inside the dialog does not', async () => {
      const { m, closes } = await mount(session());
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
      assert.strictEqual(closes.n, 1);
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' })); });
      assert.strictEqual(closes.n, 1);
      await click($(m.container, 'aside.chat'));
      assert.strictEqual(closes.n, 1);
      await click($(m.container, '.chat-back'));
      assert.strictEqual(closes.n, 2);
      await done(m);
    }));

    const LOCAL = 'local_22222222-2222-4222-8222-222222222222';
    const TARGET = '44444444-4444-4444-8444-444444444444';
    const linkPage = (url: string) => page(url.includes('after=') ? [] : [msg('a1', 'assistant', `see [the other](#${LOCAL})`)],
      url.includes('after=') ? {} : { links: { [LOCAL]: TARGET } });
    /** A plain click on the session link; true when the drawer kept the browser from following it. Read off the event: the dialog stops its bubbling. */
    const follow = async (root: ParentNode): Promise<boolean> => {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      await act(async () => { $(root, '.cmsg a.md-link').dispatchEvent(event); });
      return event.defaultPrevented;
    };
    const withOpen = async (s: Session) => {
      const opened: string[] = [];
      const m = await render(h(ChatDrawer, { session: s, onClose: () => {}, spawnAvailable: true, onOpenSession: (id: string) => { opened.push(id); } }));
      return { m, opened };
    };

    tally(await test('a link to another session opens its chat in this drawer', async () => {
      api.chat = linkPage;
      const { m, opened } = await withOpen(session({ surface: 'dashboard', status: 'idle' }));
      assert.strictEqual($(m.container, '.cmsg a.md-link').getAttribute('href'), `?session=${TARGET}`);
      assert.strictEqual(await follow(m.container), true);
      assert.deepStrictEqual(opened, [TARGET]);
      await done(m);
    }));

    tally(await test('a link does not replace a drawer that holds unsent text: the browser follows it', async () => {
      api.chat = linkPage;
      const { m, opened } = await withOpen(session({ surface: 'dashboard', status: 'idle' }));
      await typeInto($<HTMLTextAreaElement>(m.container, '.qpanel.resume textarea'), 'half a thought');
      assert.strictEqual(await follow(m.container), false);
      assert.deepStrictEqual(opened, []);
      await done(m);
    }));

    tally(await test('a drawer that cannot switch sessions leaves the link to the browser', async () => {
      api.chat = linkPage;
      const { m } = await mount(session());
      assert.strictEqual(await follow(m.container), false);
      await done(m);
    }));

    const proposal = (over: Partial<TaskProposal> = {}): TaskProposal => ({
      taskId: 'task_0000000a', title: 'Build invoice export', brief: 'Build it.', proposedAt: '2027-01-01T10:00:00.000Z', project: 'billing-api', folder: null,
      newWorktree: false, baseNote: null, state: 'open', startedIn: null, sessionId: null, startError: null, blocked: null, ...over
    });
    const taskButton = (root: ParentNode, label: string) => [...root.querySelectorAll<HTMLButtonElement>('.qpanel.task button')].find(b => b.textContent === label);
    const held = { messageId: 'w1', askedAt: '2027-01-01T10:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z', remainingMs: 600_000 };

    tally(await test('suggested tasks: only a local session is asked about; the panel sits above the reply window', async () => {
      api.proposals = [proposal()];
      for (const surface of ['dashboard', 'cloud'] as const) {
        const { m } = await mount(session({ surface }));
        await dom.tick();
        assert.ok(!dom.calls.some(c => c.url.includes('/proposals')), `${surface} was asked`);
        assert.ok(m.container.querySelector('.qpanel.task') === null);
        await m.unmount();
        dom.calls.length = 0;
      }
      api.message = held;
      const { m } = await mount(session());
      const panels = [...m.container.querySelectorAll('.chat-pinned > .qpanel')].map(e => e.className);
      assert.deepStrictEqual(panels, ['qpanel task', 'qpanel msg']);
      await done(m);
    }));

    tally(await test('do it here: not offered without a composer; with one it fills the box, sends nothing and moves typed text to the unsent note', async () => {
      api.proposals = [proposal()];
      const bare = await mount(session());
      assert.ok(taskButton(bare.m.container, 'start session') && !taskButton(bare.m.container, 'do it here'));
      await bare.m.unmount();
      api.message = held;
      const { m } = await mount(session());
      const box = () => $<HTMLTextAreaElement>(m.container, '.qpanel.msg textarea');
      await typeInto(box(), 'half a thought');
      await click(taskButton(m.container, 'do it here')!);
      assert.strictEqual(box().value, 'Do it here: Build invoice export');
      assert.ok(document.activeElement === box(), 'the box has the focus');
      assert.deepStrictEqual(texts(m.container, '.qp-unsent'), ['half a thought']);
      await click(taskButton(m.container, 'do it here')!);
      assert.deepStrictEqual(texts(m.container, '.qp-unsent'), ['half a thought'], 'its own text is not typed text');
      assert.ok(!dom.calls.some(c => c.init?.method === 'POST'), 'something was sent');
      await done(m);
    }));

    tally(await test('a tap that fills the composer focuses it, then brings its send row into view once what stands above it is mounted', async () => {
      // jsdom lays nothing out, so what is pinned here is the order: the focus in the tap itself (a phone opens its keyboard for no other), the scroll after
      // the re-render that mounts the unsent note and pushes the composer down.
      const proto = dom.window.HTMLElement.prototype;
      const saved = { focus: proto.focus, scroll: Object.getOwnPropertyDescriptor(proto, 'scrollIntoView') };
      let seen: string[] = [];
      let root: HTMLElement | null = null;
      const notes = () => (root?.querySelector('.qp-unsent')?.textContent ?? '').split('\n\n').filter(Boolean).length;
      proto.focus = function (this: HTMLElement, opts?: FocusOptions) {
        if (this.matches('.qp-feedback')) seen.push(`focus, notes ${notes()}`);
        (saved.focus as (this: HTMLElement, opts?: FocusOptions) => void).call(this, opts);
      };
      proto.scrollIntoView = function (this: HTMLElement, arg?: boolean | ScrollIntoViewOptions) {
        if (this.closest('.qpanel')) seen.push(`scroll ${this.className} ${JSON.stringify(arg)}, notes ${notes()}`);
      };
      const shown = (before: number, after: number) => [`focus, notes ${before}`, `scroll qp-actions {"block":"nearest"}, notes ${after}`];
      try {
        const nextStep = { ask: 'Next?', recommended: false, choices: [{ label: 'Go', reply: 'go' }, { label: 'Wait', reply: 'wait' }] };
        const ended = msg('a1', 'assistant', '', [{ name: 'mcp__ccd_turn__wrap_up', detail: '', body: 'next?', nextStep }]);
        api.chat = url => page(url.includes('after=') ? [] : [ended]);
        api.proposals = [proposal()];
        api.message = held;
        const { m } = await mount(session());
        root = m.container;
        const chat = api.chat;
        const box = () => $<HTMLTextAreaElement>(m.container, '.qpanel.msg textarea');
        const choice = (i: number) => m.container.querySelectorAll<HTMLButtonElement>('.qpanel.msg .qp-opt')[i];
        await typeInto(box(), 'half a thought');
        seen = [];
        await click(taskButton(m.container, 'do it here')!);
        assert.deepStrictEqual(seen, shown(0, 1), 'do it here');
        seen = [];
        await click(taskButton(m.container, 'do it here')!);
        assert.deepStrictEqual(seen, shown(1, 1), 'do it here again, with the text unchanged');
        await typeInto(box(), 'another thought');
        seen = [];
        await click(choice(0));
        assert.deepStrictEqual(seen, shown(1, 2), 'a choice over typed text');
        seen = [];
        await click(choice(1));
        assert.deepStrictEqual(seen, shown(2, 2), 'a choice over a choice');
        await done(m);
        api.chat = chat;
        const resume = await mount(session({ surface: 'dashboard', status: 'idle' }), { spawnAvailable: true });
        root = resume.m.container;
await typeInto($<HTMLTextAreaElement>(resume.m.container, '.qpanel.resume textarea'), 'half a thought');
        seen = [];
        await click($(resume.m.container, '.qpanel.resume .qp-opt'));
        assert.deepStrictEqual(seen, shown(0, 1), 'a choice in the resume box');
        await done(resume.m);
      } finally {
        proto.focus = saved.focus;
        if (saved.scroll) Object.defineProperty(proto, 'scrollIntoView', saved.scroll);
        else delete (proto as { scrollIntoView?: unknown }).scrollIntoView;
      }
    }));

    tally(await test('do it here is off while the reply window is sending', async () => {
      api.proposals = [proposal()];
      api.message = held;
      let release: (v: unknown) => void = () => {};
      api.messageAnswer = () => new Promise(r => { release = r; });
      const { m } = await mount(session());
      await typeInto($<HTMLTextAreaElement>(m.container, '.qpanel.msg textarea'), 'go on');
      await click($(m.container, '.qpanel.msg .qp-send'));
      assert.strictEqual(taskButton(m.container, 'do it here')!.disabled, true);
      await act(async () => { release({ ok: true }); });
      await done(m);
    }));

    tally(await test('open chat shows the started session in this drawer, and not over unsent text', async () => {
      api.proposals = [proposal({ state: 'started', startedIn: 'dashboard', sessionId: TARGET })];
      api.message = held;
      const { m, opened } = await withOpen(session());
      await click($(m.container, '.qpanel.task a.md-link'));
      assert.deepStrictEqual(opened, [TARGET]);
      await typeInto($<HTMLTextAreaElement>(m.container, '.qpanel.msg textarea'), 'half a thought');
      await click($(m.container, '.qpanel.task a.md-link'));
      assert.deepStrictEqual(opened, [TARGET]);
      await done(m);
    }));

    tally(await test('phone: a suggested task starts folded beside a question, a plan or a reply window; alone, or on a desktop, it starts open', async () => {
      const folded = async (part: Partial<Api>, width: number) => {
        dom.window.happyDOM.setViewport({ width, height: 800 });
        Object.assign(api, { proposals: [proposal()], ...part });
        const { m } = await mount(session());
        const out = $(m.container, '.qpanel.task').classList.contains('min');
        await done(m);
        return out;
      };
      const question = { questionId: 'q1', askedAt: '2027-01-01T10:00:00.000Z', questions: [{ header: '', question: 'Which?', multiSelect: false, options: [] }] };
      const plan = { planId: 'p1', askedAt: '2027-01-01T10:00:00.000Z', plan: '# A plan' };
      for (const part of [{ question }, { plan }, { message: held }]) {
        assert.strictEqual(await folded(part, 375), true, `phone, ${Object.keys(part)[0]}`);
        assert.strictEqual(await folded(part, 1280), false, `desktop, ${Object.keys(part)[0]}`);
      }
      assert.strictEqual(await folded({}, 375), false, 'phone, alone');
      dom.window.happyDOM.setViewport({ width: 1024, height: 768 });
    }));

    tally(await test('exits: Back closes the drawer', async () => {
      const { m, closes } = await mount(session());
      await later(10);
      await act(async () => { window.dispatchEvent(new Event('popstate')); });
      assert.strictEqual(closes.n, 1);
      await done(m);
    }));

    tally(await test('a half-typed resume reply holds the drawer open against Escape, a scrim tap and Back (which re-arms); ✕ still closes', async () => {
      const { m, closes } = await mount(session({ surface: 'dashboard', status: 'idle' }), { spawnAvailable: true });
      await typeInto($<HTMLTextAreaElement>(m.container, '.qpanel.resume textarea'), 'half a thought');
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
      await click($(m.container, '.chat-back'));
      await later(10);
      await act(async () => { window.dispatchEvent(new Event('popstate')); });
      await later(10);
      assert.strictEqual(closes.n, 0);
      await act(async () => { window.dispatchEvent(new Event('popstate')); });
      assert.strictEqual(closes.n, 0, 'the re-armed entry refuses the second Back too');
      await click($(m.container, '.chat-x'));
      assert.strictEqual(closes.n, 1);
      await done(m);
    }));

    const replyWindow = (id: string) => ({ messageId: id, askedAt: '2026-12-01T10:00:00Z', expiresAt: '2099-01-01T00:00:00Z' });
    const ended = (over: Partial<Session> = {}) => session({ surface: 'dashboard', status: 'idle', ...over });
    const windowBox = (root: ParentNode) => $<HTMLTextAreaElement>(root, '.qpanel.msg textarea');
    const resumeBox = (root: ParentNode) => $<HTMLTextAreaElement>(root, '.qpanel.resume textarea');
    const unsentText = (root: ParentNode) => root.querySelector('.chat-pinned .qp-unsent')?.textContent ?? null;
    const escape = () => act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    /** Discard on the first note. */
    const discard = (root: ParentNode) => click([...root.querySelectorAll<HTMLButtonElement>('.chat-pinned .qpanel.gone .qp-term')].find(b => b.textContent === 'discard')!);
    const nextStepPage = (url: string) => page(url.includes('after=') ? [] : [msg('a1', 'assistant', '', [{
      name: 'mcp__ccd_turn__wrap_up', detail: '', body: 'next?',
      nextStep: { ask: 'Next?', recommended: false, choices: [{ label: 'Go', reply: 'go' }, { label: 'Wait', reply: 'wait' }] }
    }])]);

    tally(await test('a reply window that ends mid-sentence: the resume box opens with the text', async () => {
      api.message = replyWindow('m1');
      const { m, closes } = await mount(ended(), { spawnAvailable: true });
      await typeInto(windowBox(m.container), 'half a reply');
      api.message = null;
      await dom.tick();
      assert.ok(m.container.querySelector('.qpanel.msg') === null, 'the window is gone');
      assert.strictEqual(resumeBox(m.container).value, 'half a reply');
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
      assert.strictEqual(closes.n, 0, 'the resume box holds the drawer open');
      await done(m);
    }));

    tally(await test('text in the resume box is still there after the session was busy for a while', async () => {
      const { m } = await mount(ended(), { spawnAvailable: true });
      await typeInto(resumeBox(m.container), 'half a reply');
      const again = (s: Session) => m.rerender(h(ChatDrawer, { session: s, onClose: () => {}, spawnAvailable: true }));
      await again(ended({ status: 'working' }));
      assert.ok(m.container.querySelector('.qpanel textarea') === null, 'no box while it works');
      assert.strictEqual(unsentText(m.container), 'half a reply', 'the note shows it meanwhile');
      await again(ended());
      assert.strictEqual(resumeBox(m.container).value, 'half a reply');
      assert.strictEqual(unsentText(m.container), null, 'and goes once the box is back');
      await done(m);
    }));

    /** Escape, the scrim and two real Backs. After each Back the drawer's own history entry must be there again, or the next one would leave the page. */
    const strayExits = async (m: Mounted) => {
      await escape();
      await click($(m.container, '.chat-back'));
      for (const label of ['first Back', 'second Back']) {
        await act(async () => { window.history.back(); });
        await later(20);
        assert.deepStrictEqual(window.history.state, { chatDrawer: true }, label);
      }
    };

    tally(await test('a reply window of a terminal session that ends mid-sentence: a note holds the text and the drawer open until Discard', async () => {
      api.message = replyWindow('m1');
      const { m, closes } = await mount(session());
      await typeInto(windowBox(m.container), 'half a reply');
      assert.strictEqual(unsentText(m.container), null, 'no note while the box shows it');
      api.message = null;
      await dom.tick();
      assert.ok(m.container.querySelector('.chat-pinned textarea') === null, 'no box is left');
      assert.strictEqual(unsentText(m.container), 'half a reply');
      await strayExits(m);
      assert.strictEqual(closes.n, 0);
      await discard(m.container);
      assert.strictEqual(unsentText(m.container), null);
      await escape();
      assert.strictEqual(closes.n, 1);
      await done(m);
    }));

    tally(await test('a terminal session\'s next reply window takes the text from the note back into its box', async () => {
      api.message = replyWindow('m1');
      const { m } = await mount(session());
      await typeInto(windowBox(m.container), 'half a reply');
      api.message = null;
      await dom.tick();
      api.message = replyWindow('m2');
      await dom.tick();
      assert.deepStrictEqual([windowBox(m.container).value, unsentText(m.container)], ['half a reply', null]);
      await done(m);
    }));

    tally(await test('a blank follow-up leaves no note when its window ends, and Escape closes', async () => {
      api.message = replyWindow('m1');
      const { m, closes } = await mount(session());
      await typeInto(windowBox(m.container), '  \n');
      api.message = null;
      await dom.tick();
      assert.strictEqual(unsentText(m.container), null);
      await escape();
      assert.strictEqual(closes.n, 1);
      await done(m);
    }));

    // A take is text on its way (#945): both boxes that have a mic must hold the drawer open for it while they are still blank.
    const mic = (root: ParentNode) => $<HTMLButtonElement>(root, '.chat-pinned .qp-mic');
    const composers = [
      { name: 'the reply window', open: () => { api.message = replyWindow('m1'); return mount(session()); }, box: windowBox },
      { name: 'the resume box', open: () => mount(ended(), { spawnAvailable: true }), box: resumeBox }
    ];
    for (const { name, open, box } of composers) {
      tally(await test(`${name}: a take being recorded, then transcribed, holds the drawer open over a blank box, and so does the text it leaves`, async () => {
        let answer!: (v: unknown) => void;
        api.transcribe = () => new Promise(r => { answer = r; });
        const { m, closes } = await open();
        await click(mic(m.container));
        assert.strictEqual(mic(m.container).className, 'qp-mic rec');
        await strayExits(m);
        assert.strictEqual(closes.n, 0, 'recording');
        await click(mic(m.container));
        assert.strictEqual(mic(m.container).textContent, '…');
        await strayExits(m);
        assert.strictEqual(closes.n, 0, 'transcribing');
        answer({ text: 'spoken words' });
        await settle();
        assert.strictEqual(box(m.container).value, 'spoken words', 'the take was not dropped');
        await escape();
        assert.strictEqual(closes.n, 0, 'the text holds it from here');
        await typeInto(box(m.container), '');
        await escape();
        assert.strictEqual(closes.n, 1, 'the ended take holds nothing');
        await done(m);
      }));

      tally(await test(`${name}: a take that hears nothing or fails lets the drawer go; ✕ closes during one`, async () => {
        api.transcribe = () => ({ text: '' });
        const { m, closes } = await open();
        for (const [i, reply] of [{ text: '' }, json({ error: 'busy' }, 500)].entries()) {
          api.transcribe = () => reply;
          await click(mic(m.container));
          await escape();
          assert.strictEqual(closes.n, i, 'recording');
          await click(mic(m.container));
          await settle();
          assert.strictEqual(mic(m.container).textContent, '🎙');
          await escape();
          assert.strictEqual(closes.n, i + 1, 'the take ended with no text');
        }
        await click(mic(m.container));
        await click($(m.container, '.chat-x'));
        assert.strictEqual(closes.n, 3, '✕');
        await done(m);
      }));
    }

    const mics = (root: ParentNode) => [...root.querySelectorAll<HTMLButtonElement>('.qp-mic')];
    const minimise = (root: ParentNode) => click($(root, '[aria-label="Minimise this panel"]'));
    const expand = (root: ParentNode) => click($(root, '.qpanel.min .qp-minrow'));
    /** The one mic on screen, which must be recording. */
    const recMic = (root: ParentNode, why: string) => {
      assert.deepStrictEqual(mics(root).map(b => b.className), ['qp-mic rec'], why);
      return mics(root)[0];
    };

    tally(await test('a take goes on when the reply window is minimised: one stop button stays, the drawer is held, and the text is in the box on expanding', async () => {
      api.transcribe = () => ({ text: 'spoken words' });
      api.message = replyWindow('m1');
      const { m, closes } = await mount(session());
      await click(mic(m.container));
      await minimise(m.container);
      recMic(m.container, 'minimised');
      await strayExits(m);
      assert.strictEqual(closes.n, 0, 'the take holds the drawer');
      await expand(m.container);
      recMic(m.container, 'expanded again');
      assert.ok(m.container.querySelector('.qpanel.msg .qp-mic.rec'), 'back in the composer');
      await minimise(m.container);
      await click(recMic(m.container, 'minimised again'));
      await settle();
      assert.strictEqual(mics(m.container).length, 0, 'the row goes with the take');
      await expand(m.container);
      assert.strictEqual(windowBox(m.container).value, 'spoken words');
      await done(m);
    }));

    tally(await test('a take goes on when its reply window ends on a session at work: one stop button, and the text is in the unsent note', async () => {
      let answer!: (v: unknown) => void;
      api.transcribe = () => new Promise(r => { answer = r; });
      api.message = replyWindow('m1');
      const { m, closes } = await mount(session());
      await click(mic(m.container));
      api.message = null;
      await dom.tick();
      assert.ok(m.container.querySelector('.chat-pinned textarea') === null, 'no box is left');
      await click(recMic(m.container, 'ended'));
      assert.deepStrictEqual(mics(m.container).map(b => b.textContent), ['…'], 'transcribing shows too');
      await escape();
      assert.strictEqual(closes.n, 0);
      answer({ text: 'spoken words' });
      await settle();
      assert.strictEqual(unsentText(m.container), 'spoken words');
      assert.strictEqual(mics(m.container).length, 0);
      await done(m);
    }));

    tally(await test('a take goes on when the resume box is minimised: one stop button stays, the drawer is held, and the text is in the box on expanding', async () => {
      api.transcribe = () => ({ text: 'spoken words' });
      const { m, closes } = await mount(ended(), { spawnAvailable: true });
      await click(mic(m.container));
      await minimise(m.container);
      const stop = recMic(m.container, 'minimised');
      await strayExits(m);
      assert.strictEqual(closes.n, 0, 'the take holds the drawer');
      await click(stop);
      await settle();
      await expand(m.container);
      assert.strictEqual(resumeBox(m.container).value, 'spoken words');
      await done(m);
    }));

    tally(await test('a take goes on in the resume box when its reply window ends on a session that can be resumed', async () => {
      api.transcribe = () => ({ text: 'spoken words' });
      api.message = replyWindow('m1');
      const { m } = await mount(ended(), { spawnAvailable: true });
      await click(mic(m.container));
      api.message = null;
      await dom.tick();
      const stop = recMic(m.container, 'one mic');
      assert.ok(stop.closest('.qpanel.resume'), 'the resume box has it');
      await click(stop);
      await settle();
      assert.strictEqual(resumeBox(m.container).value, 'spoken words');
      await done(m);
    }));

    tally(await test('a take goes on when the resume box goes, and beside the sent line of a reply', async () => {
      api.transcribe = () => ({ text: 'spoken words' });
      const { m } = await mount(ended(), { spawnAvailable: true });
      await click(mic(m.container));
      await m.rerender(h(ChatDrawer, { session: ended({ status: 'working' }), onClose: () => {}, spawnAvailable: true }));
      await click(recMic(m.container, 'the session woke'));
      await settle();
      assert.strictEqual(unsentText(m.container), 'spoken words');
      await done(m);

      api.transcribe = () => ({ text: 'and more' });
      api.message = replyWindow('m1');
      const sent = await mount(session());
      await typeInto(windowBox(sent.m.container), 'a reply');
      await click(mic(sent.m.container));
      await click($(sent.m.container, '.qpanel.msg .qp-send'));
      assert.ok(sent.m.container.querySelector('.qpanel.sent'), 'accepted');
      await click(recMic(sent.m.container, 'sent'));
      await settle();
      assert.strictEqual(unsentText(sent.m.container), 'and more');
      await done(sent.m);
    }));

    tally(await test('a take that ends while the window is minimised is added to the typed text', async () => {
      api.transcribe = () => ({ text: 'spoken words' });
      api.message = replyWindow('m1');
      const { m } = await mount(session());
      await typeInto(windowBox(m.container), 'abc');
      await click(mic(m.container));
      await minimise(m.container);
      await click(recMic(m.container, 'minimised'));
      await settle();
      await expand(m.container);
      assert.strictEqual(windowBox(m.container).value, 'abc spoken words');
      await done(m);
    }));

    tally(await test('a take that fails with no composer on screen says why until discard; an error the composer showed does not follow it off the screen', async () => {
      api.transcribe = () => ({ text: '' });
      api.message = replyWindow('m1');
      const { m, closes } = await mount(session());
      const saysNothingHeard = () => texts(m.container, '.chat-pinned .qp-note').includes('nothing heard');
      const discardTake = () => [...m.container.querySelectorAll<HTMLButtonElement>('.chat-pinned .qp-term')].find(b => b.textContent === 'discard');
      await click(mic(m.container));
      await minimise(m.container);
      assert.ok(discardTake() === undefined, 'nothing to discard while it records');
      await click(recMic(m.container, 'minimised'));
      await settle();
      assert.ok(saysNothingHeard(), 'the row says why');
      await click(discardTake()!);
      assert.deepStrictEqual([mics(m.container).length, saysNothingHeard()], [0, false]);
      await escape();
      assert.strictEqual(closes.n, 1);

      await expand(m.container);
      await click(mic(m.container));
      await click(mic(m.container));
      await settle();
      assert.ok(saysNothingHeard(), 'in the composer');
      await minimise(m.container);
      assert.deepStrictEqual([mics(m.container).length, saysNothingHeard()], [0, false], 'already read');
      await done(m);
    }));

    tally(await test('✕ during a take, minimised or not, stops every track and aborts an upload that is out; no text arrives', async () => {
      const devices = navigator.mediaDevices;
      let opened = 0, stopped = 0;
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true, value: { getUserMedia: async () => { opened++; return { getTracks: () => [{ stop() { stopped++; } }] }; } }
      });
      try {
        for (const small of [false, true]) {
          for (const uploading of [false, true]) {
            const label = `minimised ${small}, uploading ${uploading}`;
            opened = stopped = 0;
            let answer: (v: unknown) => void = () => {};
            api.transcribe = () => new Promise(r => { answer = r; });
            api.message = replyWindow('m1');
            const { m, closes } = await mount(session());
            await click(mic(m.container));
            if (small) await minimise(m.container);
            if (uploading) await click(recMic(m.container, label));
            await click($(m.container, '.chat-x'));
            assert.strictEqual(closes.n, 1, label);
            const upload = dom.calls.find(c => c.url === '/api/transcribe');
            assert.strictEqual(!!upload, uploading, label);
            // What the owner does on `onClose`.
            await m.unmount();
            assert.deepStrictEqual([opened, stopped], [1, 1], label);
            if (upload) assert.strictEqual(upload.init?.signal?.aborted, true, label);
            answer({ text: 'too late' });
            await settle();
            assert.strictEqual(m.container.textContent, '', label);
            await done({ unmount: async () => {} });
          }
        }
      } finally {
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: devices });
      }
    }));

    tally(await test('a refused microphone holds nothing: Escape closes', async () => {
      api.transcribe = () => ({ text: 'unused' });
      const devices = navigator.mediaDevices;
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => { throw new Error('denied'); } } });
      try {
        const { m, closes } = await mount(ended(), { spawnAvailable: true });
        await click(mic(m.container));
        await escape();
        assert.strictEqual(closes.n, 1);
        await done(m);
      } finally {
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: devices });
      }
    }));

    tally(await test('a terminal session\'s reply that is sent and accepted leaves no note', async () => {
      api.message = replyWindow('m1');
      const { m, closes } = await mount(session());
      await typeInto(windowBox(m.container), 'a whole reply');
      await click($(m.container, '.qpanel.msg .qp-send'));
      assert.ok(m.container.querySelector('.qpanel.sent'), 'accepted');
      assert.strictEqual(unsentText(m.container), null, 'while the sent line shows');
      api.message = null;
      await dom.tick();
      assert.strictEqual(unsentText(m.container), null, 'after the window ended');
      await escape();
      assert.strictEqual(closes.n, 1);
      await done(m);
    }));

    tally(await test('a set-aside text and a follow-up without a box are two notes, each with its own Discard', async () => {
      api.message = replyWindow('m1');
      api.chat = nextStepPage;
      const { m } = await mount(session());
      await typeInto(windowBox(m.container), 'first');
      await click(m.container.querySelectorAll('.qpanel.msg .qp-opt')[0]);
      await typeInto(windowBox(m.container), 'second');
      api.message = null;
      await dom.tick();
      assert.deepStrictEqual(texts(m.container, '.chat-pinned .qp-unsent'), ['first', 'second']);
      await discard(m.container);
      assert.deepStrictEqual(texts(m.container, '.chat-pinned .qp-unsent'), ['second']);
      await done(m);
    }));

    const GONE = { path: '/code/aurora-api/.claude/worktrees/x/client', worktree: true };
    const headPill = (root: ParentNode) => texts(root, '.chat-head .ag-pill');
    /** The note standing where the composer would, as badge, hint, body and the bold part of the body. */
    const goneText = (root: ParentNode) => {
      const at = root.querySelector('.qpanel.resume.no-folder');
      return at && ['.qp-badge', '.qp-hint', '.qp-note', '.qp-note b'].map(sel => $(at, sel).textContent);
    };

    tally(await test('folder gone: the head says so, the facts keep the surface\'s name, and a note with the short path replaces the composer', async () => {
      const said = ['worktree gone', 'this session can’t be resumed here',
        'Its folder .claude/worktrees/x/client can’t be found. You can still read the conversation.', '.claude/worktrees/x/client'];
      for (const surface of ['dashboard', 'local'] as const) {
        const { m } = await mount(ended({ surface, folderGone: GONE }), { spawnAvailable: true });
        assert.deepStrictEqual(headPill(m.container), ['worktree gone'], surface);
        assert.deepStrictEqual(goneText(m.container), said, surface);
        assert.ok(m.container.querySelector('.qp-send') === null, `${surface}: no resume button`);
        const fact = [...m.container.querySelectorAll('.chat-side .f')].find(x => x.querySelector('span')?.textContent === 'Surface')?.querySelector('b');
        assert.strictEqual(fact?.textContent, surface === 'dashboard' ? 'dashboard' : undefined);
        if (fact) assert.ok(fact.title.includes('can’t be resumed here') && !fact.title.includes('Continue it here'), fact.title);
        await done(m);
      }
    }));

    tally(await test('folder gone, a plain folder: "folder gone" and the whole path; with the folder there neither pill nor note', async () => {
      const plain = await mount(ended({ folderGone: { path: '/code/aurora-api', worktree: false } }), { spawnAvailable: true });
      assert.deepStrictEqual(headPill(plain.m.container), ['folder gone']);
      assert.deepStrictEqual([goneText(plain.m.container)![0], goneText(plain.m.container)![3]], ['folder gone', '/code/aurora-api']);
      await done(plain.m);
      const here = await mount(ended(), { spawnAvailable: true });
      assert.deepStrictEqual([headPill(here.m.container), goneText(here.m.container)], [[], null]);
      await done(here.m);
    }));

    tally(await test('folder gone while the session works: the head pill alone; a process still holding an ended one does not hide the note', async () => {
      const busy = await mount(ended({ status: 'working', folderGone: GONE }), { spawnAvailable: true });
      assert.deepStrictEqual([headPill(busy.m.container), goneText(busy.m.container)], [['worktree gone'], null]);
      await done(busy.m);
      const held = await mount(ended({ processLive: true, folderGone: GONE }), { spawnAvailable: true });
      assert.deepStrictEqual(texts(held.m.container, '.chat-pinned .qp-badge'), ['worktree gone'], 'and no still-running note beside it');
      await done(held.m);
    }));

    tally(await test('folder gone: the hand-over to the desktop app stays offered', async () => {
      const { m } = await mount(ended({ folderGone: GONE }), { spawnAvailable: true, desktopAvailable: true });
      assert.strictEqual($<HTMLButtonElement>(m.container, 'button.chat-desktop').disabled, false);
      await done(m);
    }));

    tally(await test('the folder goes with text in the resume box: the note keeps the text and the drawer; the folder back, so is the box with it', async () => {
      const { m } = await mount(ended(), { spawnAvailable: true });
      const closes = { n: 0 };
      const poll = (s: Session) => m.rerender(h(ChatDrawer, { session: s, onClose: () => { closes.n++; }, spawnAvailable: true }));
      await typeInto(resumeBox(m.container), 'half a reply');
      await poll(ended({ folderGone: GONE }));
      assert.ok(m.container.querySelector('.qpanel textarea') === null, 'no box');
      assert.ok(goneText(m.container), 'the note');
      assert.strictEqual(unsentText(m.container), 'half a reply');
      await escape();
      assert.strictEqual(closes.n, 0);
      await poll(ended());
      assert.strictEqual(resumeBox(m.container).value, 'half a reply');
      assert.deepStrictEqual([goneText(m.container), unsentText(m.container)], [null, null]);
      await done(m);
    }));

    tally(await test('hand-over with text in the resume box: the composer goes, the note keeps the text and holds the drawer open', async () => {
      api.spawn = () => ({ surface: 'desktop' });
      const { m, closes } = await mount(ended(), { spawnAvailable: true, desktopAvailable: true });
      await typeInto(resumeBox(m.container), 'half a reply');
      await click($(m.container, 'button.chat-desktop'));
      assert.ok(m.container.querySelector('.qpanel.resume textarea') === null, 'the composer is gone');
      assert.strictEqual(unsentText(m.container), 'half a reply');
      await strayExits(m);
      assert.strictEqual(closes.n, 0);
      await done(m);
    }));

    tally(await test('text typed in one reply window is in the next one; once sent and accepted the next box is empty', async () => {
      api.message = replyWindow('m1');
      const { m } = await mount(ended(), { spawnAvailable: true });
      await typeInto(windowBox(m.container), 'half a reply');
      api.message = null;
      await dom.tick();
      api.message = replyWindow('m2');
      await dom.tick();
      assert.strictEqual(windowBox(m.container).value, 'half a reply');
      await click($(m.container, '.qpanel.msg .qp-send'));
      assert.ok(m.container.querySelector('.qpanel.sent'), 'accepted');
      api.message = replyWindow('m3');
      await dom.tick();
      assert.strictEqual(windowBox(m.container).value, '');
      await done(m);
    }));

    tally(await test('a next-step tap over a half-typed reply keeps the text in a note, through the send and the end of the window, until Discard', async () => {
      api.message = replyWindow('m1');
      api.chat = nextStepPage;
      const { m, closes } = await mount(ended(), { spawnAvailable: true });
      const rows = () => m.container.querySelectorAll('.qpanel.msg .qp-opt');
      await typeInto(windowBox(m.container), 'half a reply');
      await click(rows()[0]);
      assert.deepStrictEqual([windowBox(m.container).value, unsentText(m.container)], ['go', 'half a reply']);
      await click(rows()[1]);
      assert.deepStrictEqual([windowBox(m.container).value, unsentText(m.container)], ['wait', 'half a reply'], 'a picked reply is not typed text');
      await click($(m.container, '.qpanel.msg .qp-send'));
      assert.ok(m.container.querySelector('.qpanel.sent'), 'accepted');
      api.message = null;
      await dom.tick();
      assert.deepStrictEqual([resumeBox(m.container).value, unsentText(m.container)], ['', 'half a reply']);
      await escape();
      assert.strictEqual(closes.n, 0, 'the note holds the drawer open');
      await discard(m.container);
      assert.strictEqual(unsentText(m.container), null);
      await escape();
      assert.strictEqual(closes.n, 1);
      await done(m);
    }));

    tally(await test('a next-step tap in the resume box keeps typed text in the note too, a second one below the first', async () => {
      api.chat = nextStepPage;
      const { m } = await mount(ended(), { spawnAvailable: true });
      const rows = () => m.container.querySelectorAll('.qpanel.resume .qp-opt');
      await typeInto(resumeBox(m.container), 'first');
      await click(rows()[0]);
      await typeInto(resumeBox(m.container), 'second');
      await click(rows()[1]);
      assert.deepStrictEqual([resumeBox(m.container).value, unsentText(m.container)], ['wait', 'first\n\nsecond']);
      await done(m);
    }));

    tally(await test('a reply the server no longer wants (409) stays: the resume box shows it', async () => {
      api.message = replyWindow('m1');
      api.messageAnswer = () => json({ error: 'gone' }, 409);
      const { m } = await mount(ended(), { spawnAvailable: true });
      await typeInto(windowBox(m.container), 'half a reply');
      await click($(m.container, '.qpanel.msg .qp-send'));
      assert.ok(m.container.querySelector('.qpanel.gone'));
      api.message = null;
      await dom.tick();
      assert.strictEqual(resumeBox(m.container).value, 'half a reply');
      await done(m);
    }));

    tally(await test('"let it stop" keeps the typed text for the resume box', async () => {
      api.message = replyWindow('m1');
      api.messageAnswer = () => { api.message = null; return { ok: true }; };
      const { m } = await mount(ended(), { spawnAvailable: true });
      await typeInto(windowBox(m.container), 'half a reply');
      await click($(m.container, '.qpanel.msg .qp-term'));
      assert.strictEqual(resumeBox(m.container).value, 'half a reply');
      await done(m);
    }));

    tally(await test('a resume accepted after its box left the screen still empties the text', async () => {
      let answer: (v: unknown) => void = () => {};
      api.spawn = () => new Promise(r => { answer = r; });
      const { m } = await mount(ended(), { spawnAvailable: true });
      await typeInto(resumeBox(m.container), 'carry on');
      await click($(m.container, '.qpanel.resume .qp-send'));
      const again = (s: Session) => m.rerender(h(ChatDrawer, { session: s, onClose: () => {}, spawnAvailable: true }));
      await again(ended({ status: 'working' }));
      await act(async () => { answer({ surface: 'dashboard', sessionId: SID }); });
      await settle();
      await again(ended());
      assert.strictEqual(resumeBox(m.container).value, '');
      await done(m);
    }));

    tally(await test('pinned layer: permission banner, a held question folds its transcript copy, the still-running note', async () => {
      api.question = { questionId: 'q1', askedAt: '2026-12-01T10:00:00Z', questions: [{ header: 'H', question: 'Which?', multiSelect: false, options: [{ label: 'A' }] }] };
      api.chat = () => page([msg('a1', 'assistant', '', [{ name: 'AskUserQuestion', detail: '', body: 'Which?' }])]);
      const { m } = await mount(session({ permissionWait: true, activity: { tool: 'Bash', detail: 'rm' } }));
      assert.ok(m.container.querySelector('.chat-pinned .pbanner'));
      assert.strictEqual($<HTMLDetailsElement>(m.container, 'details.cmsg-plan').open, false);
      await done(m);
      api.plan = { planId: 'p1', askedAt: '2026-12-01T10:00:00Z', plan: 'Do X' };
      api.chat = () => page([msg('a1', 'assistant', '', [{ name: 'ExitPlanMode', detail: '', body: 'Do X' }])]);
      const planned = await mount(session());
      assert.strictEqual($<HTMLDetailsElement>(planned.m.container, 'details.cmsg-plan').open, false);
      await done(planned.m);
      const live = await mount(session({ surface: 'dashboard', status: 'idle', processLive: true }), { spawnAvailable: true });
      assert.strictEqual($(live.m.container, '.chat-pinned .qpanel.resume .qp-hint').textContent, STILL_RUNNING_HINT);
      assert.ok(live.m.container.querySelector('.qpanel.resume textarea') === null, 'unexpected .qpanel.resume textarea');
      await done(live.m);
    }));

    tally(await test('a held turn-end window with a next step folds the wrap_up copy; the same box with nothing held stays open', async () => {
      const wrap = { name: 'mcp__ccd_turn__wrap_up', detail: '', body: 'next?', nextStep: { ask: 'Next?', recommended: false, choices: [{ label: 'Go', reply: 'go' }] } };
      api.message = { messageId: 'm1', askedAt: '2026-12-01T10:00:00Z', expiresAt: '2099-01-01T00:00:00Z' };
      api.chat = () => page([msg('a1', 'assistant', '', [wrap])]);
      const { m } = await mount(session());
      assert.strictEqual($<HTMLDetailsElement>(m.container, 'details.cmsg-plan').open, false);
      assert.strictEqual($(m.container, 'details.cmsg-plan summary').textContent, 'mcp__ccd_turn__wrap_up suggested next steps');
      await done(m);
      api.chat = () => page([msg('a1', 'assistant', '', [wrap])]);
      const open = await mount(session());
      assert.strictEqual($<HTMLDetailsElement>(open.m.container, 'details.cmsg-plan').open, true);
      await done(open.m);
    }));

    const boxWrap = {
      name: 'mcp__ccd_turn__wrap_up', detail: '', body: 'next?',
      nextStep: { ask: 'Start the build?', recommended: false, choices: [{ label: 'Start the build', reply: 'start it' }, { label: 'Wait', reply: 'Wait' }] }
    };
    const boxPage = (url: string) => page(url.includes('after=') ? [] : [msg('a1', 'assistant', '', [boxWrap])]);
    const waiting = (root: ParentNode) => [...root.querySelectorAll('.chat-pinned .qpanel')]
      .find(e => e.querySelector('.qp-badge')?.textContent === 'waiting in the app') ?? null;
    const timelineCopy = (root: ParentNode) => $<HTMLDetailsElement>(root, 'details.cmsg-plan');

    tally(await test('a next-step box with no reply window: a read-only panel once the turn is over, and the timeline copy folds under it', async () => {
      api.chat = boxPage;
      for (const status of ['idle', 'incomplete'] as const) {
        const { m } = await mount(session({ status }));
        const panel = waiting(m.container)!;
        assert.ok(panel, status);
        assert.strictEqual($(panel, '.qp-hint').textContent, 'no reply window is open, so answer this one in the desktop app');
        assert.strictEqual($(panel, '.qp-qtext').textContent, 'Start the build?');
        assert.deepStrictEqual(texts(panel, '.qp-opt .qp-label'), ['Start the build', 'Wait']);
        assert.deepStrictEqual([...panel.querySelectorAll('button')].map(b => b.disabled), [true, true], 'nothing on it can be pressed');
        assert.strictEqual(timelineCopy(m.container).open, false);
        await m.unmount();
      }
      await done({ unmount: async () => {} });
    }));

    tally(await test('the waiting box is absent while a window is open or something else waits, while the session works and off a local session', async () => {
      const absent = async (why: string, part: Partial<Api>, over: Partial<Session> = {}) => {
        Object.assign(api, { chat: boxPage, ...part });
        const { m } = await mount(session({ status: 'idle', ...over }));
        assert.ok(waiting(m.container) === null, why);
        await done(m);
      };
      const question = { questionId: 'q1', askedAt: '2027-01-01T10:00:00.000Z', questions: [{ header: '', question: 'Which?', multiSelect: false, options: [] }] };
      await absent('reply window open', { message: held });
      await absent('question waits', { question });
      await absent('plan waits', { plan: { planId: 'p1', askedAt: '2027-01-01T10:00:00.000Z', plan: '# A plan' } });
      await absent('working', {}, { status: 'working' });
      await absent('asking', {}, { status: 'question' });
      await absent('dashboard session', {}, { surface: 'dashboard' });
      await absent('cloud session', {}, { surface: 'cloud' });
    }));

    tally(await test('the waiting box is absent when the last turn has none, and once a user message follows it', async () => {
      const pages: ChatMessage[][] = [
        [msg('a1', 'assistant', 'done')],
        [msg('a1', 'assistant', '', [boxWrap]), msg('u2', 'user', 'start it')],
        [msg('a1', 'assistant', '', [boxWrap]), msg('u2', 'user', 'no'), msg('a2', 'assistant', 'ok')]
      ];
      for (const messages of pages) {
        api.chat = url => page(url.includes('after=') ? [] : messages);
        const { m } = await mount(session({ status: 'idle' }));
        assert.ok(waiting(m.container) === null, messages.map(x => x.uuid).join());
        await done(m);
      }
    }));

    tally(await test('the waiting box waits for the first answer about the reply window', async () => {
      api.chat = boxPage;
      let answer: (v: unknown) => void = () => {};
      api.message = () => new Promise(r => { answer = r; });
      const { m } = await mount(session({ status: 'idle' }));
      assert.ok(waiting(m.container) === null, 'not asked out yet');
      await act(async () => { answer(json({ id: SID, pending: null, error: true }, 500)); });
      assert.ok(waiting(m.container) === null, 'a failed read says nothing about a window');
      api.message = null;
      await dom.tick();
      assert.ok(waiting(m.container), 'asked, and none is open');
      await done(m);
    }));

    tally(await test('a follow-up sent from here answers the box it stood over, and no later turn\'s', async () => {
      const at = (time: string) => `2027-01-01T${time}.000Z`;
      const box = (uuid: string, ts: string) => msg(uuid, 'assistant', '', [boxWrap], { ts });
      let fresh: ChatMessage[] = [];
      api.chat = url => page(url.includes('after=') ? fresh.splice(0) : [box('a1', at('09:59:00'))]);
      api.message = held;
      const { m } = await mount(session({ status: 'idle' }));
      await typeInto($<HTMLTextAreaElement>(m.container, '.qpanel.msg textarea'), 'start it');
      let answer: (v: unknown) => void = () => {};
      api.messageAnswer = () => new Promise(r => { answer = r; });
      await click($(m.container, '.qpanel.msg .qp-send'));
      api.message = null;
      await dom.tick();
      assert.ok(waiting(m.container) === null, 'the window is gone, the send not answered yet');
      await act(async () => { answer({ ok: true }); });
      await dom.tick();
      assert.ok(waiting(m.container) === null, 'sent, and the chat does not show it yet');
      fresh = [msg('u2', 'user', 'start it', [], { ts: at('10:01:00') })];
      await dom.tick();
      assert.ok(waiting(m.container) === null, 'the follow-up is in the chat');
      fresh = [box('a2', at('10:02:00'))];
      await dom.tick();
      assert.ok(waiting(m.container), 'a later turn ends on a box of its own');
      await done(m);
    }));

    tally(await test('a follow-up the server refused leaves the waiting box to come back', async () => {
      api.chat = url => page(url.includes('after=') ? [] : [msg('a1', 'assistant', '', [boxWrap], { ts: '2027-01-01T09:59:00.000Z' })]);
      api.message = held;
      api.messageAnswer = () => json({}, 500);
      const { m } = await mount(session({ status: 'idle' }));
      await typeInto($<HTMLTextAreaElement>(m.container, '.qpanel.msg textarea'), 'start it');
      await click($(m.container, '.qpanel.msg .qp-send'));
      api.message = null;
      await dom.tick();
      assert.ok(waiting(m.container));
      await done(m);
    }));

    tally(await test('a reply window that closes leaves the waiting box behind, beside a suggested task', async () => {
      api.chat = boxPage;
      api.message = held;
      api.proposals = [proposal()];
      const { m } = await mount(session({ status: 'idle' }));
      assert.ok(waiting(m.container) === null, 'while the window is open');
      await click($(m.container, '.qpanel.msg .qp-min'));
      assert.ok(waiting(m.container) === null, 'a minimised window is still open');
      api.message = null;
      await dom.tick();
      assert.ok(waiting(m.container), 'after it closed');
      assert.ok(m.container.querySelector('.chat-pinned .qpanel.task'), 'and the task stays');
      assert.strictEqual(timelineCopy(m.container).open, false);
      await done(m);
    }));

    tally(await test('hand-over: offered on an idle dashboard session; a tap posts the desktop resume, says it opened and drops the resume composer', async () => {
      api.spawn = () => ({ surface: 'desktop' });
      const { m } = await mount(session({ surface: 'dashboard', status: 'idle' }), { spawnAvailable: true, desktopAvailable: true });
      const btn = $<HTMLButtonElement>(m.container, 'button.chat-desktop');
      assert.strictEqual(btn.disabled, false);
      assert.ok(m.container.querySelector('.chat-desktop-note') === null, 'unexpected .chat-desktop-note');
      assert.ok(m.container.querySelector('.qpanel.resume textarea'));
      await click(btn);
      const post = dom.calls.find(c => c.url === '/api/spawn')!;
      assert.deepStrictEqual(JSON.parse(String(post.init!.body)), { resume: SID, surface: 'desktop', prompt: '' });
      assert.strictEqual($(m.container, '.chat-desktop-note').textContent, DESKTOP_OPENED_TEXT);
      assert.ok(m.container.querySelector('.qpanel.resume textarea') === null, 'unexpected .qpanel.resume textarea');
      await done(m);
    }));

    tally(await test('hand-over: a non-desktop answer is not "opened"; a server error and a wanted token show as the note', async () => {
      api.spawn = () => ({ surface: 'dashboard', sessionId: 'x' });
      const s = session({ surface: 'dashboard', status: 'idle' });
      const odd = await mount(s, { desktopAvailable: true });
      await click($(odd.m.container, 'button.chat-desktop'));
      assert.ok(odd.m.container.querySelector('.chat-desktop-note') === null, 'unexpected .chat-desktop-note');
      await done(odd.m);
      api.spawn = () => json({ error: 'session busy' }, 409);
      const err = await mount(s, { desktopAvailable: true });
      await click($(err.m.container, 'button.chat-desktop'));
      assert.strictEqual($(err.m.container, '.chat-desktop-note').textContent, 'session busy');
      await done(err.m);
      api.spawn = () => json({ error: 'token required' }, 403);
      const tok = await mount(s, { desktopAvailable: true });
      await click($(tok.m.container, 'button.chat-desktop'));
      assert.strictEqual($(tok.m.container, '.chat-desktop-note').textContent, HANDOVER_NEEDS_TOKEN_TEXT);
      await done(tok.m);
    }));

    tally(await test('hand-over: stop-first while working, owned once the app holds it, the failed note after a failed hand-over', async () => {
      const working = await mount(session({ surface: 'dashboard', status: 'working' }), { desktopAvailable: true });
      assert.strictEqual($<HTMLButtonElement>(working.m.container, 'button.chat-desktop').disabled, true);
      assert.strictEqual($(working.m.container, '.chat-desktop-note').textContent, DESKTOP_STOP_FIRST_TEXT);
      await done(working.m);
      const owned = await mount(session({ surface: 'dashboard', status: 'idle', desktopOwned: true }), { desktopAvailable: true });
      assert.strictEqual($(owned.m.container, '.chat-desktop-note').textContent, DESKTOP_OWNED_TEXT);
      await done(owned.m);
      const failed = await mount(session({ surface: 'dashboard', status: 'idle', handOverFailed: true }), { desktopAvailable: true });
      assert.strictEqual($(failed.m.container, '.chat-desktop-note').textContent, DESKTOP_HANDOVER_FAILED_TEXT);
      assert.ok(texts(failed.m.container, '.chat-facts .f b').includes('hand-over failed'));
      await done(failed.m);
    }));

    tally(await test('session id: a tap copies the full id and says copied, then reverts; a refused clipboard says copy failed', async () => {
      const copied: string[] = [];
      let refuse = false;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (t: string) => { if (refuse) throw new Error('denied'); copied.push(t); } }
      });
      const { m } = await mount(session());
      const sid = () => $(m.container, 'button.sid');
      assert.strictEqual(sid().getAttribute('aria-label'), `Copy session id ${SID}`);
      await click(sid());
      assert.deepStrictEqual(copied, [SID]);
      assert.strictEqual(sid().textContent, 'copied');
      await later(1600);
      assert.strictEqual(sid().textContent, '3f2a9c4e…');
      refuse = true;
      await click(sid());
      assert.strictEqual(sid().textContent, 'copy failed');
      await done(m);
    }));

    tally(await test('a PR the session opened shows as a card in the sidecar', async () => {
      api.pr = { url: 'https://github.com/o/r/pull/7', number: 7, repo: 'o/r', title: 'Add limits', live: null, unavailable: null };
      const { m } = await mount(session());
      assert.ok(m.container.querySelector('.chat-side')!.textContent!.includes('7'));
      await done(m);
    }));

    tally(await test('foot: the live note names the refresh rate', async () => {
      const { m } = await mount(session());
      assert.strictEqual($(m.container, '.chat-live').textContent, ' live · refreshing every 3s');
      await done(m);
    }));
  } finally {
    if (savedRecorder) Object.defineProperty(g, 'MediaRecorder', savedRecorder);
    else delete g.MediaRecorder;
    await dom.restore();
  }

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}
