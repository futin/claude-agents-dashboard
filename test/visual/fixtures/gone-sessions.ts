/**
 * `GET /api/sessions` for the gone-folder shots only: the shared four sessions plus two whose folder was removed, both with a name too long for their row.
 * The worktree one shows a list's words; the plain one, with a path that has nowhere to break, is the one the drawer opens.
 */
import type { Session, SessionsResponse } from '../../../shared/types.js';

import { MIN, ago, agoIso } from './epoch.js';
import { HOME, sessions } from './sessions.js';

const idle = sessions.sessions.find((s) => s.status === 'idle')!;

const gone = (id: string, minutes: number, over: Partial<Session>): Session => ({
  ...idle,
  id,
  tasks: null,
  taskPlan: null,
  updatedMs: ago(minutes * MIN),
  lastTimestamp: agoIso(minutes * MIN),
  ...over
});

export const GONE_FOLDER_ID = 'c0ffee00-2222-4222-8333-444455556666';

export const goneSessions: SessionsResponse = {
  ...sessions,
  sessions: [
    ...sessions.sessions,
    gone('c0ffee00-3333-4222-8333-444455556666', 40, {
      sessionName: 'Rework the orders rate limiter so that per-tenant bursts survive a failover',
      folderGone: { path: `${idle.projectPath}/.claude/worktrees/quiet-otter-41`, worktree: true }
    }),
    gone(GONE_FOLDER_ID, 45, {
      sessionName: 'Collect the scratch notes of the last three planning weeks into one page',
      folderGone: { path: `${HOME}/${'averylongfoldernamewithoutanyspaces'.repeat(4)}/scratch`, worktree: false }
    })
  ]
};
