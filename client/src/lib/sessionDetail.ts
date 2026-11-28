/**
 * sessionDetail.ts — the subagent-detail poll's accept/keep rule, apart from React so `test/sessions/session-detail-poll.test.ts` can drive it, and the
 * detail panel's timeline maths (range, per-agent bar, metrics line), tested by `test/sessions/session-timeline.test.ts`.
 */
import type { AgentJob, SessionDetail } from '../../../shared/types';
import { fmtDuration, fmtTok } from './format';

/** What `useSessionDetail` holds: the last good snapshot, and whether the id's first answer failed with none to keep. */
export interface DetailState {
  detail: SessionDetail | null;
  failed: boolean;
}

export const EMPTY_DETAIL: DetailState = { detail: null, failed: false };

function isGood(ok: boolean, body: unknown): body is SessionDetail {
  if (!ok || !body || typeof body !== 'object') return false;
  const b = body as Partial<SessionDetail>;
  return b.error !== true && Array.isArray(b.agents);
}

/**
 * The state after one poll answer. A good one replaces the snapshot. Anything else — a non-2xx status, the server's `{ error: true }` body, an unreadable
 * one, a fetch that never answered (`ok` false, `body` null) — keeps the last good snapshot, returned as the same object so React re-renders nothing, and
 * reads as failed only while there is no snapshot to keep.
 */
export function nextDetail(prev: DetailState, ok: boolean, body: unknown): DetailState {
  if (isGood(ok, body)) return { detail: body, failed: false };
  return prev.detail ? prev : { detail: null, failed: true };
}

/**
 * Timeline math: one shared range across all agents (earliest launch → latest end, or "now" for running agents), each bar positioned by % of that span.
 * Overlapping bars = agents that ran in parallel. `now` is taken per render — the 3s detail poll re-renders, so running bars grow on their own. `null` when no
 * agent has a parseable `startedAt`; the span floors at 1s.
 */
export function timeRange(agents: AgentJob[], now: number): { min: number; span: number } | null {
  let min = Infinity;
  let max = -Infinity;
  for (const a of agents) {
    const start = a.startedAt ? Date.parse(a.startedAt) : NaN;
    if (!Number.isFinite(start)) continue;
    const end = a.endedAt ? Date.parse(a.endedAt) : now;
    if (start < min) min = start;
    if (end > max) max = end;
  }
  if (!Number.isFinite(min)) return null;
  return { min, span: Math.max(max - min, 1000) };
}

/** One agent's bar on that range, as % `left` and `width` (never negative); `null` with no range or no parseable start. */
export function agentBar(a: AgentJob, range: { min: number; span: number } | null, now: number): { left: number; width: number } | null {
  const start = a.startedAt ? Date.parse(a.startedAt) : NaN;
  if (!range || !Number.isFinite(start)) return null;
  const end = a.endedAt ? Date.parse(a.endedAt) : now;
  return { left: ((start - range.min) / range.span) * 100, width: Math.max(((end - start) / range.span) * 100, 0) };
}

/** Right-aligned metrics: tokens · tool count · duration (live while running). */
export function agentMeta(a: AgentJob, now: number): string {
  const parts: string[] = [];
  if (a.tokens != null) parts.push(fmtTok(a.tokens) + ' tok');
  if (a.toolUses != null) parts.push(a.toolUses + ' tools');
  if (a.status === 'done' && a.durationMs != null) {
    parts.push(fmtDuration(a.durationMs));
  } else if (a.status === 'running' && a.startedAt) {
    const start = Date.parse(a.startedAt);
    if (Number.isFinite(start)) parts.push(fmtDuration(now - start));
  }
  return parts.join(' · ');
}
