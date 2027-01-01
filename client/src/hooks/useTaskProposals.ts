import { useCallback, useEffect, useRef, useState } from 'react';

import { useAnswerToken } from './useAnswerToken';
import { useSettings } from './useSettings';
import { createPollSeq, pollFetch } from '../lib/pollSeq';
import { postWrite } from '../lib/postWrite';
import { acceptProposals, afterWrite, taskWriteEnd, type TaskWrite } from '../lib/taskProposals';
import { documentVisibility, startVisiblePoll } from '../lib/visiblePoll';
import { refusalFlags } from '../lib/writeRefusal';
import type { TaskProposal } from '../../../shared/types';

export interface TaskProposalsState {
  /** Newest first. */
  proposals: TaskProposal[];
  /** The write that is out, per task id. */
  busy: ReadonlyMap<string, TaskWrite>;
  /** Why the last write for a task was refused, per task id. */
  refused: Readonly<Record<string, string>>;
  needsToken: boolean;
  /** No token can help on this network. */
  readOnly: boolean;
  /** False when it was refused, so the panel has something to show. */
  start: (taskId: string) => Promise<boolean>;
  hide: (taskId: string) => Promise<boolean>;
  setToken: (t: string) => void;
}

const without = <T,>(rec: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> => {
  if (!(key in rec)) return rec;
  const { [key]: _gone, ...rest } = rec;
  return rest;
};

/**
 * Poll the tasks session `id` proposed while the drawer is open, and start or hide one. `asks` is false for a session that cannot propose any: nothing is
 * fetched then. A network failure keeps what is shown.
 */
export function useTaskProposals(id: string, asks: boolean): TaskProposalsState {
  const [proposals, setProposals] = useState<TaskProposal[]>([]);
  const [busy, setBusy] = useState<ReadonlyMap<string, TaskWrite>>(new Map());
  const [refused, setRefused] = useState<Readonly<Record<string, string>>>({});
  const [needsToken, setNeedsToken] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [token, setToken] = useAnswerToken();
  const { settings: { refreshMs } } = useSettings();

  const idRef = useRef(id);
  idRef.current = id;
  const tokenRef = useRef(token);
  tokenRef.current = token;
  /** Beside the state: a second tap can come before the render that turns the button off. */
  const out = useRef(new Set<string>());
  /** The current poll loop's read. */
  const readRef = useRef<() => void>(() => {});

  // Kept apart from the poll so retuning the refresh rate does not blank a panel already on screen.
  useEffect(() => {
    setProposals([]);
    setRefused({});
  }, [id, asks]);

  useEffect(() => {
    if (!asks) return;
    let live = true;
    // A write forces a read, so an answer the server sent before it can never put the old state back.
    const seq = createPollSeq();

    async function poll(force: boolean): Promise<void> {
      const mine = seq.next(force);
      if (mine === null) return;
      let body: unknown;
      try {
        body = await (await pollFetch(`/api/sessions/${encodeURIComponent(id)}/proposals`)).json();
      } catch {
        seq.settle(mine);
        return; // keep the last list; the next tick retries
      }
      if (!seq.settle(mine) || !live) return;
      setProposals(prev => acceptProposals(idRef.current, body, prev));
    }

    readRef.current = () => void poll(true);
    const stop = startVisiblePoll({ ...documentVisibility(), poll: () => void poll(false), intervalMs: refreshMs });
    return () => {
      live = false;
      readRef.current = () => {};
      stop();
    };
  }, [id, asks, refreshMs]);

  // A refusal belongs to the open task it was about: once that one started or went, a later failure of its own must not read as the old one.
  useEffect(() => {
    setRefused(cur => Object.keys(cur)
      .filter(taskId => !proposals.some(p => p.taskId === taskId && p.state === 'open'))
      .reduce(without, cur));
  }, [proposals]);

  const write = useCallback(async (taskId: string, what: TaskWrite): Promise<boolean> => {
    if (out.current.has(taskId)) return true;
    out.current.add(taskId);
    setBusy(cur => new Map(cur).set(taskId, what));
    setRefused(cur => without(cur, taskId));
    const result = await postWrite(`/api/sessions/${encodeURIComponent(id)}/proposals/${encodeURIComponent(taskId)}/${what}`, { token: tokenRef.current });
    out.current.delete(taskId);
    setBusy(cur => {
      const next = new Map(cur);
      next.delete(taskId);
      return next;
    });
    if (idRef.current !== id) return true;
    const end = taskWriteEnd(what, result);
    // No answer says nothing about the token, so the flags stay.
    if (result.status !== 0) {
      const flags = result.refusal ? refusalFlags(result.refusal) : { needsToken: false, readOnly: false };
      setNeedsToken(flags.needsToken);
      setReadOnly(flags.readOnly);
    }
    setProposals(cur => afterWrite(cur, taskId, end));
    if (end.kind !== 'refused') {
      readRef.current();
      return true;
    }
    const { text, reread } = end;
    if (text) setRefused(cur => ({ ...cur, [taskId]: text }));
    if (reread) readRef.current();
    return false;
  }, [id]);

  const start = useCallback((taskId: string) => write(taskId, 'start'), [write]);
  const hide = useCallback((taskId: string) => write(taskId, 'hide'), [write]);

  return { proposals, busy, refused, needsToken, readOnly, start, hide, setToken };
}
