/**
 * session-detail.ts — composes `GET /api/sessions/:id` (#588): the reducer's rows from the parent transcript (`readAgentsCachedAsync`), each overlaid with
 * its subagent's own file facts (`subagent-facts.ts`, read in slices, #891), plus whether the parent process lives (`session-registry.ts`). The rows the
 * cache returns are its live state, so every row is copied, never written through; the list is taken once, so rows and facts stay of one moment however
 * many turns the facts take.
 */

import type { AgentJob, SessionDetail } from '../../shared/types.js';
import { readAgentsCachedAsync } from './agents-cache.js';
import type { ProcProbe } from './scan.js';
import { parentLiveOf } from './session-registry.js';
import { readSubagentFactsAsync, type SubagentFacts } from './subagent-facts.js';

export interface SessionDetailDeps {
  probe: ProcProbe | null;
  registry: Map<string, string[]> | null;
}

function overlay(job: AgentJob, f: SubagentFacts | undefined): AgentJob {
  if (!f) return { ...job, lastWriteAt: null, lastTool: null, blockedReason: null };
  return {
    ...job,
    // A resumed run is background whatever the meta file says about the original launch.
    background: job.resumed ? true : f.background ?? job.background,
    model: f.model ?? job.model ?? null,
    lastWriteAt: f.lastWriteAt,
    lastTool: f.lastTool,
    blockedReason: f.blockedReason
  };
}

/** The detail body for session `id` whose transcript is `file`; null when the transcript cannot be read. */
export async function buildSessionDetail(id: string, file: string, deps: SessionDetailDeps): Promise<SessionDetail | null> {
  const jobs = await readAgentsCachedAsync(file);
  if (!jobs) return null;
  const known = jobs.flatMap(j => j.agentId ? [{ job: j, agentId: j.agentId, running: j.status === 'running' }] : []);
  const facts = await readSubagentFactsAsync(file, known);
  const factsOf = new Map(known.map(({ job }, i) => [job, facts[i]]));
  const agents = jobs.map(j => overlay(j, factsOf.get(j)));
  return {
    id,
    agents,
    running: agents.filter(a => a.status === 'running').length,
    finished: agents.filter(a => a.status === 'done').length,
    parentLive: parentLiveOf(id, deps.probe, deps.registry)
  };
}
