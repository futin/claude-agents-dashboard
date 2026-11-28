/**
 * The CodeGraph clock chip's rules, client side — the twin of `gitClock.ts`: what the WATCHERS meter reads and the Sync all key's state. Pure — no React, no
 * DOM — so every rule is a plain test. Words come from `codegraphText.ts`; none is built here.
 */
import type { WriteAccess } from '../../../shared/types';
import type { CodegraphAssessed } from './codegraphLevels';
import { ROW_SYNC_ALL_NEEDS_TOKEN_SUB, ROW_SYNC_ALL_NONE_SUB, rowSyncAllSub, watchersValue } from './codegraphText';
import type { MeterReading } from './gitClock';
import { READ_ONLY_TEXT } from './writeRefusal';

/** WATCHERS: indexed repos with a watcher over all indexed repos; amber while a Worth a look repo has none to catch its changes up. */
export function watchersReading(ranked: readonly CodegraphAssessed[]): MeterReading {
  const indexed = ranked.filter(a => a.level !== 'none');
  const watching = indexed.filter(a => a.repo.watching).length;
  const amber = ranked.some(a => a.level === 'look' && !a.repo.watching);
  return { value: watchersValue(watching, indexed.length), fraction: indexed.length === 0 ? 0 : watching / indexed.length, tone: amber ? 'amber' : 'green' };
}

/**
 * The Sync all key. Its own ranking, not Git's Fetch all one (`fetchKeyState`): nothing behind outranks everything, then a read-only network, then a missing
 * token. `pending` is a run this tab already started, which only disables the key.
 */
export function syncAllKeyState(s: {
  behindCount: number; writeAccess: WriteAccess | undefined; tokenMissing: boolean; pending: boolean;
}): { sub: string; warn: boolean; disabled: boolean } {
  const none = s.behindCount === 0;
  const readOnly = s.writeAccess === 'none';
  return {
    sub: none ? ROW_SYNC_ALL_NONE_SUB : readOnly ? READ_ONLY_TEXT : s.tokenMissing ? ROW_SYNC_ALL_NEEDS_TOKEN_SUB : rowSyncAllSub(s.behindCount),
    warn: !none && (readOnly || s.tokenMissing),
    disabled: none || readOnly || s.tokenMissing || s.pending,
  };
}
