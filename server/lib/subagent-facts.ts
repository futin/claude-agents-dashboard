/**
 * subagent-facts.ts — the liveness facts `GET /api/sessions/:id` adds to each subagent row from the subagent's OWN files (#588): its meta file
 * (`agent-<id>.meta.json`) for `background` and `model`, and its transcript (`agent-<id>.jsonl`) for `lastWriteAt`, `lastTool` and `blockedReason`. The
 * parent-transcript facts come from the reducer in `agents.ts`; `session-detail.ts` overlays these on them. The field contracts are on `AgentJob` in
 * `shared/types.ts`.
 *
 * Polled every 3s while a session is selected, so each answer is memoized on the two files' (`size`, `mtimeMs`): a finished subagent's files never change,
 * and a repeat poll then costs two `stat`s and no read. The memo is held per session, every subagent of a session as long as the session itself: a cap over
 * subagents would, for a session with more of them than the cap, miss on each one at each poll (#891).
 *
 * The detail route reads through {@link readSubagentFactsAsync}, a few subagents per event-loop turn; {@link readSubagentFacts} is the same answer for one
 * subagent, and the oracle the tests hold the async one to.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { AgentJob } from '../../shared/types.js';
import { readFault } from './read-fault.js';
import { subagentDirOf } from './subagent-usage.js';
import { describeTool, inSlices, readTailUntil } from './transcript.js';
import { contentText, isInterruptText } from './transcript-text.js';

export interface SubagentFacts {
  /** From meta `requestShape`; null when it says neither `background` nor `foreground`, so the caller keeps the reducer's value. */
  background: boolean | null;
  model: string | null;
  lastWriteAt: string | null;
  lastTool: string | null;
  blockedReason: NonNullable<AgentJob['blockedReason']> | null;
}

/** The first window; it grows while it holds no tool call or no message (`readTailUntil`). */
const TAIL_BYTES = 64 * 1024;
const LABEL_MAX = 80;
/** Sessions the memo holds. Only a selected session is polled, one per open page, so this is far above the pages open at once. */
export const FACTS_SESSIONS_MAX = 32;

/** The subagent's two files at one moment; -1 for a missing one. */
interface Stamp { size: number; mtimeMs: number; metaMtimeMs: number }

interface Memo extends Stamp {
  /** blockedReason as classified, before the `running` mask is applied. */
  facts: SubagentFacts;
}

const NO_FACTS: SubagentFacts = { background: null, model: null, lastWriteAt: null, lastTool: null, blockedReason: null };

/** Session transcript path to its subagents' memos by agentId; a `Map` in least-recently-used order. */
const memo = new Map<string, Map<string, Memo>>();

/** The memos held for the session at `mainPath`, marked used; made, and the least recently used session dropped past the cap, when there are none. */
function memosOf(mainPath: string): Map<string, Memo> {
  const held = memo.get(mainPath) ?? new Map<string, Memo>();
  memo.delete(mainPath);
  memo.set(mainPath, held);
  if (memo.size > FACTS_SESSIONS_MAX) memo.delete(memo.keys().next().value as string);
  return held;
}

/** Test seam: forget every session's facts. */
export function _resetSubagentFactsMemo(): void { memo.clear(); }

function statOrNull(p: string): fs.Stats | null {
  try { return fs.statSync(p); } catch { return null; }
}

type MetaFacts = Pick<SubagentFacts, 'background' | 'model'>;
const NO_META: MetaFacts = { background: null, model: null };

/** What the meta file says; null when it could not be read. */
function readMeta(metaPath: string): MetaFacts | null {
  let meta: any;
  try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (e) { return readFault(e) === 'unusable' ? NO_META : null; }
  if (!meta || typeof meta !== 'object') return NO_META;
  const background = meta.requestShape === 'background' ? true : meta.requestShape === 'foreground' ? false : null;
  const model = typeof meta.model === 'string' ? meta.model
    : typeof meta.pickedEffortModel === 'string' ? meta.pickedEffortModel : null;
  return { background, model };
}

function isAssistant(rec: any): boolean {
  return rec.type === 'assistant' || (!rec.type && rec.message?.role === 'assistant');
}
function isUser(rec: any): boolean {
  return rec.type === 'user' || (!rec.type && rec.message?.role === 'user');
}

function formatTool(block: any): string {
  const name = typeof block.name === 'string' ? block.name : '';
  // One line: a free-form input (a handback's report, a heredoc) keeps its newlines in `describeTool`, and a list row cannot show them.
  const label = describeTool(block).replace(/\s+/g, ' ').trim();
  if (!label) return name;
  const cut = label.length > LABEL_MAX ? label.slice(0, LABEL_MAX - 1) + '…' : label;
  return `${name}(${cut})`;
}

/**
 * Classify the last `user`/`assistant` record (#588 D1). The rate-limit text test only ever applies to an API-error record: an ordinary reply that
 * mentions "rate limit" is not one, and an API error of another kind (`server_error`, `authentication_failed`) has no class here.
 */
function classify(rec: any): SubagentFacts['blockedReason'] {
  const text = contentText(rec.message?.content);
  if (rec.isApiErrorMessage === true) {
    return rec.error === 'rate_limit' || /429|rate limit|usage limit/i.test(text) ? 'rate-limit' : null;
  }
  if (!isUser(rec)) return null;
  const content = rec.message?.content;
  if (Array.isArray(content) && content.some((b: any) => b && b.type === 'tool_result' && contentText([b]).includes('The tool use was rejected'))) {
    return 'rejected';
  }
  if (isInterruptText(text)) return 'interrupted';
  return null;
}

type TailFacts = Pick<SubagentFacts, 'lastTool' | 'blockedReason'>;
const NO_TAIL: TailFacts = { lastTool: null, blockedReason: null };

/** What the transcript's tail says; null when it could not be read. */
function readTailFacts(transcript: string): TailFacts | null {
  const found = readTailUntil(transcript, TAIL_BYTES, factsIn, f => f.lastTool !== null && f.classified);
  return found && { lastTool: found.lastTool, blockedReason: found.blockedReason };
}

/** The facts one window's whole lines hold; `classified` once a message record decided `blockedReason`. */
function factsIn(lines: string[], first: number): TailFacts & { classified: boolean } {
  const recs: any[] = [];
  for (let i = first; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (!t) continue;
    try {
      const r = JSON.parse(t);
      if (r && typeof r === 'object') recs.push(r);
    } catch { /* a torn line */ }
  }
  let lastTool: string | null = null;
  let blockedReason: SubagentFacts['blockedReason'] = null;
  let classified = false;
  for (let i = recs.length - 1; i >= 0 && (lastTool === null || !classified); i--) {
    const rec = recs[i];
    if (!classified && (isUser(rec) || isAssistant(rec))) {
      blockedReason = classify(rec);
      classified = true;
    }
    if (lastTool === null && isAssistant(rec) && Array.isArray(rec.message?.content)) {
      const blocks = rec.message.content;
      for (let j = blocks.length - 1; j >= 0; j--) {
        if (blocks[j] && blocks[j].type === 'tool_use') { lastTool = formatTool(blocks[j]); break; }
      }
    }
  }
  return { lastTool, blockedReason, classified };
}

const transcriptOf = (mainPath: string, agentId: string): string => path.join(subagentDirOf(mainPath), `agent-${agentId}.jsonl`);
const metaOf = (mainPath: string, agentId: string): string => path.join(subagentDirOf(mainPath), `agent-${agentId}.meta.json`);

function stampOf(mainPath: string, agentId: string): Stamp {
  const st = statOrNull(transcriptOf(mainPath, agentId));
  const metaSt = statOrNull(metaOf(mainPath, agentId));
  return { size: st ? st.size : -1, mtimeMs: st ? st.mtimeMs : -1, metaMtimeMs: metaSt ? metaSt.mtimeMs : -1 };
}

function holds(hit: Memo | undefined, now: Stamp): hit is Memo {
  return !!hit && hit.size === now.size && hit.mtimeMs === now.mtimeMs && hit.metaMtimeMs === now.metaMtimeMs;
}

/** The facts of `agentId` as its files were at `now`: from `held`, else read and kept there. A read that fails leaves its fields null, and nothing is kept then. */
function factsAt(held: Map<string, Memo>, mainPath: string, agentId: string, now: Stamp): SubagentFacts {
  const hit = held.get(agentId);
  if (holds(hit, now)) return hit.facts;
  try {
    const meta = now.metaMtimeMs >= 0 ? readMeta(metaOf(mainPath, agentId)) : NO_META;
    const tail = now.size >= 0 ? readTailFacts(transcriptOf(mainPath, agentId)) : NO_TAIL;
    const facts = { ...(meta ?? NO_META), lastWriteAt: now.size >= 0 ? new Date(now.mtimeMs).toISOString() : null, ...(tail ?? NO_TAIL) };
    if (meta && tail) held.set(agentId, { ...now, facts });
    return facts;
  } catch {
    return NO_FACTS;
  }
}

/** A subagent is blocked only while it runs: whatever its last record says, a finished one is not waiting for anything. */
function masked(facts: SubagentFacts, running: boolean): SubagentFacts {
  return { ...facts, blockedReason: running ? facts.blockedReason : null };
}

/**
 * Test seam: the facts for subagent `agentId` of the session whose transcript is `mainPath`. `blockedReason` is null unless `running`. Never throws: whatever
 * cannot be read reads as that field's null. The synchronous form the suites hold {@link readSubagentFactsAsync} to; the two share every part but the reading.
 */
export function readSubagentFacts(mainPath: string, agentId: string, running: boolean): SubagentFacts {
  return masked(factsAt(memosOf(mainPath), mainPath, agentId, stampOf(mainPath, agentId)), running);
}

/**
 * {@link readSubagentFacts} for every row of the session at `mainPath`, in the rows' order, a few files per event-loop turn (#891). `rows` are all the
 * subagents the session lists: the memo of one that is not among them is dropped.
 */
export async function readSubagentFactsAsync(mainPath: string, rows: readonly { agentId: string; running: boolean }[]): Promise<SubagentFacts[]> {
  const held = memosOf(mainPath);
  const out: SubagentFacts[] = [];
  let now: Stamp;
  await inSlices(rows, ({ agentId }) => {
    now = stampOf(mainPath, agentId);
    if (holds(held.get(agentId), now)) return null;
    return now.size >= 0 ? transcriptOf(mainPath, agentId) : now.metaMtimeMs >= 0 ? metaOf(mainPath, agentId) : null;
  }, ({ agentId, running }) => { out.push(masked(factsAt(held, mainPath, agentId, now), running)); });
  const listed = new Set(rows.map(r => r.agentId));
  for (const agentId of held.keys()) if (!listed.has(agentId)) held.delete(agentId);
  return out;
}
