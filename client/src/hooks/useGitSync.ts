import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';

import type { RepoGitStats, Session, SessionsResponse, SuggestionSource, WriteAccess } from '../../../shared/types';
import {
  SYNC_NEEDS_TOKEN, canSync, parseSyncRuns, runFor, syncFailedText, syncLaunchErrorText, syncOffText, syncPhase, syncRequest,
  type OkRepo, type SyncPhase,
} from '../lib/gitSync';
import { beginSyncLaunch, endSyncLaunch, reconcileRuns, syncLaunching, takeSyncNote, watchSyncLaunch, withSyncRun } from '../lib/gitSyncRuns';
import type { SpawnOutcome } from '../lib/spawnResponse';
import { READ_ONLY_TEXT } from '../lib/writeRefusal';
import { usePersistedState } from './usePersistedState';
import { useRemoteAnswer } from './useRemoteAnswer';
import { useSettings } from './useSettings';
import { useSpawn } from './useSpawn';

export interface GitSyncControl {
  /** The host can spawn (`HealthResponse.spawnAvailable`); no button draws until it says so. */
  available: boolean;
  /** The host can open the desktop app (`HealthResponse.desktopAvailable`); the drawer a sync's chat opens gates its hand-over button on it. */
  desktopAvailable: boolean;
  /** `HealthResponse.suggestionSource`, passed on to the drawer a sync's chat opens. */
  suggestionSource: SuggestionSource | undefined;
  /** The server wants an Answer token on writes (`HealthResponse.tokenRequired`); undefined until health answers or on an older server. The chip's Fetch all key reads it. */
  tokenRequired: boolean | undefined;
  /** This browser's write access (`HealthResponse.writeAccess`); `'none'` disables the Fetch all key. Undefined as `tokenRequired` is. */
  writeAccess: WriteAccess | undefined;
  /** The repo's remembered run as it stands now; null when it has none. */
  phaseFor(repo: RepoGitStats): SyncPhase | null;
  start(repo: OkRepo): void;
  /** A launch is in flight, one sent before this page was opened included. Shared by every button: one launch at a time. */
  pending: boolean;
  /** The toplevel whose launch is in flight, so only its button reads "Starting…"; null otherwise. */
  starting: string | null;
  /** The one line under the band: a launch that was refused or failed to start. */
  note: string | null;
  /** The drawer's session: the live row while the payload has it, else the last row seen for the opened id. */
  chat: Session | null;
  openChat(id: string): void;
  closeChat(): void;
}

/** The amber line a launch leaves, null for one that started. */
function launchNote(name: string, o: SpawnOutcome): string | null {
  if (o.readOnly) return READ_ONLY_TEXT;
  if (o.needsToken) return SYNC_NEEDS_TOKEN;
  return o.error ? syncLaunchErrorText(name, o.error, o.mayHaveRun) : null;
}

/**
 * Management › Git's Sync button (git-stats spec §9). Runs are remembered per device under their repo's toplevel; the hook polls nothing itself but reads
 * the sessions payload `GitView` already polls at the server's row cap (`SYNC_SCAN_LIMIT`), so a sync parked on its question rarely falls off the list and
 * the view makes one `/api/sessions` request per tick. A run that ends is forgotten and `onEnded` re-polls git stats, once per payload however many ended.
 * A launch belongs to `gitSyncRuns.ts`, not to this mount: the page may be left before the answer, and the run is stored and a refusal's note shown all the
 * same, on the next page if none is open.
 */
export function useGitSync(onEnded: () => void, sessions: SessionsResponse | null): GitSyncControl {
  const { settings } = useSettings();
  const remote = useRemoteAnswer();
  const { launchOutcome, pending: posting } = useSpawn();
  // The literal key, not SYNC_RUNS_KEY: the Reset sweep in test/settings/client-settings.test.ts reads keys off the source.
  const [stored, setStored] = usePersistedState<unknown>('management.syncRuns', {});
  const runs = parseSyncRuns(stored);
  const [chatId, setChatId] = useState<string | null>(null);
  const [lastChat, setLastChat] = useState<Session | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const data = sessions;

  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;
  useEffect(() => {
    if (!data) return;
    const now = Date.now();
    const cur = parseSyncRuns(stored);
    const r = reconcileRuns(cur, data, now);
    if (r.runs === cur) return;
    // Functional, so a launch recorded since this render is reconciled too rather than overwritten.
    setStored((latest: unknown) => reconcileRuns(parseSyncRuns(latest), data, now).runs);
    if (r.failed.length > 0) setNote(syncFailedText(r.failed[0].name, r.failed[0].error));
    if (r.ended.length > 0 || r.failed.length > 0) onEndedRef.current();
    // `stored` is read, not watched: a new payload is what can change a run, and the write above would otherwise re-run this on its own result.
  }, [data]);

  const liveChat = chatId && data ? data.sessions.find(s => s.id === chatId) ?? null : null;
  useEffect(() => {
    if (liveChat) setLastChat(liveChat);
  }, [liveChat]);

  const starting = useSyncExternalStore(watchSyncLaunch, syncLaunching);
  const pending = starting !== null;
  // A layout effect, so no answer lands between the first render's read of storage and this.
  useLayoutEffect(() => {
    const missed = takeSyncNote();
    if (missed !== null) setNote(missed);
    return watchSyncLaunch((toplevel, run, said) => {
      setStored((cur: unknown) => withSyncRun(parseSyncRuns(cur), toplevel, run));
      // A launch that started says nothing: the line may be another repo's failure, reported while this one was out. `start` does the clearing.
      if (said !== null) setNote(said);
    });
  }, [setStored]);

  const available = remote.state?.spawnAvailable === true;
  const desktopAvailable = remote.state?.desktopAvailable === true;
  const syncPermissionMode = remote.state?.syncPermissionMode;
  const remoteAnswer = remote.state?.remoteAnswer;

  const start = useCallback((repo: OkRepo): void => {
    if (syncLaunching() !== null || posting || !available || !canSync(repo) || syncOffText(repo) !== null || runFor(runs, repo)) return;
    setNote(null);
    beginSyncLaunch(repo);
    void launchOutcome(syncRequest(repo, settings, { syncPermissionMode, remoteAnswer })).then(o => {
      // A sync request sends no `surface`, so only a headless answer can come back; it alone carries the id the run is tracked by.
      endSyncLaunch({
        sessionId: o.response?.surface === 'dashboard' ? o.response.sessionId : null,
        mayHaveRun: o.mayHaveRun === true,
        note: launchNote(repo.name, o),
      });
    });
  }, [posting, available, runs, launchOutcome, settings, syncPermissionMode, remoteAnswer]);

  const phaseFor = (repo: RepoGitStats): SyncPhase | null => {
    const run = runFor(runs, repo);
    return run ? syncPhase(run, data, Date.now()) : null;
  };

  return {
    available,
    desktopAvailable,
    suggestionSource: remote.state?.suggestionSource,
    tokenRequired: remote.state?.tokenRequired,
    writeAccess: remote.state?.writeAccess,
    phaseFor,
    start,
    pending,
    starting,
    note,
    chat: chatId ? liveChat ?? (lastChat?.id === chatId ? lastChat : null) : null,
    openChat: setChatId,
    closeChat: () => { setChatId(null); setLastChat(null); },
  };
}
