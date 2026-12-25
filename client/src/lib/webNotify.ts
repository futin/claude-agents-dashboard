/**
 * webNotify.ts — the pure half of "tell this browser a headless session needs me".
 *
 * A session spawned from the dashboard has no CLI in front of it, so nothing at
 * the desk announces it: the notification an ordinary session would duplicate
 * does not exist for this one. That scope gate is the whole reason this layer
 * came back after `6a05998` deleted its predecessor, so it lives in
 * `notifyKind` where a test can hold it down.
 *
 * See `docs/subsystems/push-notify.md`.
 */

import { holdKind } from './holds';
import type { Session } from '../../../shared/types';

/**
 * The holds worth a banner. `permission` is deliberately not one: a headless
 * run has no TTY, so there is no permission dialog to answer and a banner would
 * be asking for something impossible.
 */
export type NotifyKind = 'question' | 'plan' | 'reply';

/** One announcement, reduced to what the banner needs. */
export interface NotifyTarget {
  id: string;
  label: string;
  kind: NotifyKind;
}

export const NOTIFY_TITLE = 'Claude Sessions';

/** What this session should announce, or `null` — including for every non-headless row. */
export function notifyKind(s: Session): NotifyKind | null {
  if (s.surface !== 'dashboard') return null;
  const kind = holdKind(s);
  return kind === null || kind === 'permission' ? null : kind;
}

/** The baseline one poll leaves behind for the next one to diff against. */
export function kindMap(sessions: readonly Session[]): Map<string, NotifyKind> {
  const out = new Map<string, NotifyKind>();
  for (const s of sessions) {
    const kind = notifyKind(s);
    if (kind) out.set(s.id, kind);
  }
  return out;
}

/**
 * Sessions that just *became* something worth announcing.
 *
 * A pure diff: an empty `prev` yields the whole waiting set, and skipping that
 * first snapshot is the caller's job, not this function's.
 */
export function diffNeeds(
  prev: ReadonlyMap<string, NotifyKind>,
  next: readonly Session[]
): NotifyTarget[] {
  const out: NotifyTarget[] = [];
  for (const s of next) {
    const kind = notifyKind(s);
    if (!kind) continue;
    if (prev.get(s.id) === kind) continue; // still waiting on the same thing — already said
    out.push({ id: s.id, label: s.sessionName || s.project, kind });
  }
  return out;
}

/**
 * One poll's step: the baseline to keep for the next poll, and what to announce now. `baseline` always advances; `targets` is empty on the first snapshot
 * (`prev` null), so a page load never replays every already-waiting session, and while `enabled` is off, so switching it on cannot replay a backlog.
 */
export function notifyStep(
  prev: ReadonlyMap<string, NotifyKind> | null,
  sessions: readonly Session[],
  enabled: boolean
): { baseline: Map<string, NotifyKind>; targets: NotifyTarget[] } {
  const baseline = kindMap(sessions);
  if (prev === null || !enabled) return { baseline, targets: [] };
  return { baseline, targets: diffNeeds(prev, sessions) };
}

/** Identity of one announcement. The same session under a different hold is still news. */
export function notifyKey(t: NotifyTarget): string {
  return `${t.id}:${t.kind}`;
}

/**
 * Drop targets already announced within `ttlMs`, and record the survivors.
 *
 * Mutates `seen`, which is the point — it is the ledger a long-lived tab shares
 * across polls. Entries older than the window are evicted on the way through so
 * it cannot grow without bound. With `touchSeen` run every poll, an entry's
 * stamp is the last poll its hold was seen, so the window runs from then, not
 * from the announcement, and only while the session is missing from the payload.
 */
export function dedupe(
  targets: readonly NotifyTarget[],
  seen: Map<string, number>,
  now: number,
  ttlMs: number
): NotifyTarget[] {
  for (const [key, at] of seen) {
    if (now - at > ttlMs) seen.delete(key);
  }
  const out: NotifyTarget[] = [];
  for (const t of targets) {
    const key = notifyKey(t);
    if (seen.has(key)) continue;
    seen.set(key, now);
    out.push(t);
  }
  return out;
}

const NOTIFY_KINDS: readonly NotifyKind[] = ['question', 'plan', 'reply'];

/**
 * Keep the ledger in step with one poll (#596). Every hold still in `baseline` is re-stamped, so a session that keeps waiting keeps its entry alive and
 * one missing payload (a scan hiccup) cannot read as a new hold on its return. A session in the payload (`present`) without a hold loses that hold's
 * entry instead: it has left the hold, so coming back to it — a reply window reopening after a follow-up — is news however soon. Only a session absent
 * from the payload keeps its old stamp. Run it after `dedupe` in the same poll — before, it would mark a brand-new hold as already announced — and
 * whether or not announcing is switched on.
 */
export function touchSeen(
  seen: Map<string, number>,
  baseline: ReadonlyMap<string, NotifyKind>,
  present: Iterable<string>,
  now: number
): void {
  for (const id of present) {
    for (const kind of NOTIFY_KINDS) {
      if (baseline.get(id) !== kind) seen.delete(notifyKey({ id, label: '', kind }));
    }
  }
  for (const [id, kind] of baseline) seen.set(notifyKey({ id, label: '', kind }), now);
}

/** The event wording of `PHRASE` in `server/lib/notify.ts`, with the label inline: this banner's title is the fixed `NOTIFY_TITLE`, not the repo. */
export function notifyBody(t: NotifyTarget): string {
  if (t.kind === 'question') return `${t.label} — question waiting`;
  if (t.kind === 'plan') return `${t.label} — plan waiting for review`;
  return `${t.label} — finished — reply window open`;
}

/** Settings' line under "Notify this browser" when the switch is on and no banner can fire, or null when nothing needs saying. */
export function webNotifyWarning(on: boolean, permission: NotificationPermission | 'unsupported'): string | null {
  if (!on) return null;
  if (permission === 'denied') {
    return 'Notifications are blocked for this site in your browser settings, so only the beep will fire. Allow them for this site to get the banner back — ' +
      'the browser won’t ask again while it is blocked.';
  }
  if (permission === 'default') {
    return 'This browser has not been allowed to show notifications, so only the beep will fire. Turn the switch off and on to be asked again.';
  }
  return null;
}

/**
 * The *name* of the theme token this kind's icon is painted in. Resolving and
 * painting it needs a live document, so that stays in the hook and this module
 * stays pure.
 */
export function iconColorVar(kind: NotifyKind): string {
  if (kind === 'question') return '--amber-solid';
  if (kind === 'plan') return '--cyan';
  return '--mustard';
}
