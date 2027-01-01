/**
 * The chat drawer's panels for a desktop session: the suggested task pinned above the foot (open with a long brief, several at once, started, blocked), and
 * the next-step box left readable with no reply window. One shot per state at a phone and a desktop width, after a check that no panel is wider than the
 * layer holding it.
 */
import type { SessionChat, SessionProposals, SessionsResponse, TaskProposal } from '../../shared/types.js';

import { MIN, agoIso } from './fixtures/epoch.js';
import { FIXTURE_SESSION_ID } from './fixtures/index.js';
import { sessionChat } from './fixtures/session-chat.js';
import { sessions } from './fixtures/sessions.js';
import { expect, test } from './harness.js';
import type { FixtureMap } from './mock-api.js';
import { isReady, stage } from './stage.js';

const task = (over: Partial<TaskProposal> & Pick<TaskProposal, 'taskId' | 'title'>): TaskProposal => ({
  brief: 'Build the invoice export from its plan.',
  proposedAt: agoIso(5 * MIN),
  project: 'billing-api',
  folder: null,
  newWorktree: false,
  baseNote: null,
  state: 'open',
  startedIn: null,
  sessionId: null,
  startError: null,
  blocked: null,
  ...over
});

const longBrief = [
  '/autopilot build docs/plans/invoice-export.md',
  'Work in this worktree, on its branch. The spec and plan are reviewed and committed, so do not review them again. Run all eight tasks in order, then one'
    + ' final review of the whole branch.',
  'Background (from the session that proposed this one):',
  'The export writes one file per ledger and month. The reports job reads those files at 06:00, so a run that stops half way must leave no partial file.',
  'Open the pull request when the review is done, and say in it what was not checked by hand.'
].join('\n\n');

const invoice = task({ taskId: 'task_1a2b3c4d', title: 'Build invoice export from its plan', brief: longBrief, folder: '.worktrees/invoice-export' });

/** Newest first, as the server lists them. */
const STATES: Record<string, TaskProposal[]> = {
  open: [invoice],
  several: [
    invoice,
    task({ taskId: 'task_2b3c4d5e', title: 'Split the importer into modules', project: 'ledger-web' }),
    task({ taskId: 'task_3c4d5e6f', title: 'Fix the two timing-dependent tests', newWorktree: true })
  ],
  started: [
    task({ taskId: 'task_1a2b3c4d', title: 'Build invoice export from its plan', state: 'started', startedIn: 'dashboard',
      sessionId: '11111111-2222-4333-8444-555555555555' }),
    task({ taskId: 'task_2b3c4d5e', title: 'Split the importer into modules', state: 'started', startedIn: 'app',
      sessionId: '66666666-7777-4888-8999-aaaaaaaaaaaa' })
  ],
  blocked: [task({
    taskId: 'task_4d5e6f7a',
    title: 'Move the reports job to the new queue',
    brief: 'Move the reports job to the new queue, keeping the schedule it has now.',
    newWorktree: true,
    baseNote: 'asked to start from `release/2.4`, which the dashboard can’t choose',
    blocked: 'This task runs somewhere else. Start it in the desktop app.'
  })]
};

/** The fixture session as the desktop app's own: only such a row is asked for proposals, or gets the box with no window. */
const asDesktop = (status: 'working' | 'idle'): SessionsResponse => ({
  ...sessions,
  sessions: sessions.sessions.map(s => (s.id === FIXTURE_SESSION_ID ? { ...s, surface: 'local', status } : s))
});

const proposalsFixtures = (proposals: TaskProposal[]): FixtureMap => ({
  '/api/sessions': asDesktop('working'),
  '/api/sessions/:id/proposals': { id: FIXTURE_SESSION_ID, proposals } satisfies SessionProposals
});

const closingChat: SessionChat = {
  ...sessionChat,
  messages: [...sessionChat.messages, {
    uuid: '5a1c0009-0b2d-4c3e-8f4a-6b7c8d9e0f19',
    role: 'assistant',
    ts: agoIso(MIN),
    text: 'The spec and plan are reviewed and committed. Nothing is built or pushed yet.',
    textTruncated: false,
    tools: [{
      name: 'mcp__ccd_turn__wrap_up',
      detail: 'Start the build session?',
      body: 'Start the build session?',
      nextStep: { ask: 'Start the build session?', recommended: false, choices: [{ label: 'Start the build', reply: 'Start the build' }] }
    }]
  }]
};

const expiredFixtures: FixtureMap = {
  '/api/sessions': asDesktop('idle'),
  '/api/sessions/:id/chat': (url: URL) => (url.searchParams.has('after') ? { ...closingChat, messages: [] } : closingChat)
};

const CASES: { state: string; fixtures: FixtureMap; shows: string }[] = [
  ...Object.entries(STATES).map(([state, proposals]) => ({ state, fixtures: proposalsFixtures(proposals), shows: '.qpanel.task' })),
  { state: 'expired-next-step', fixtures: expiredFixtures, shows: '.qpanel.resume .qp-opts' }
];

for (const { state, fixtures, shows } of CASES) {
  for (const width of [375, 1280]) {
    test(`task panel · daylight · ${width} · ${state}`, async ({ page }) => {
      await stage(page, { section: 'sessions', theme: 'daylight', width, contentWidth: 'fixed', query: '?session=' + FIXTURE_SESSION_ID, fixtures });
      // The proposals are asked for only once the row says `local`, which `isReady` can precede.
      await expect(page.locator(shows).first()).toBeVisible();
      await expect.poll(() => isReady(page), { timeout: 5000, message: 'the drawer never settled' }).toBe(true);

      const wide = await page.evaluate(() => {
        const layer = document.querySelector<HTMLElement>('.chat-pinned')!;
        const edge = layer.getBoundingClientRect().right;
        const panels = [...layer.querySelectorAll<HTMLElement>('.qpanel')]
          .filter(p => p.scrollWidth > p.clientWidth || p.getBoundingClientRect().right > edge + 0.5)
          .map(p => p.textContent?.slice(0, 60));
        const page = document.documentElement;
        return { panels, layer: layer.scrollWidth - layer.clientWidth, page: page.scrollWidth - page.clientWidth };
      });
      expect(wide).toEqual({ panels: [], layer: 0, page: 0 });

      await expect(page).toHaveScreenshot(`task-panel-daylight-${width}-${state}.png`);
    });
  }
}
