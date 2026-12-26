import fs from 'node:fs';
import path from 'node:path';

/** The records of a parent parked on a background subagent at `iso`: its own turn is over, so only a subagent file can say it still works. */
export function parkedParent(iso: string): unknown[] {
  return [
    { type: 'user', cwd: '/x/proj', message: { role: 'user', content: 'go' } },
    { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'bg', name: 'Agent', input: { subagent_type: 'Explore', description: 'look' } }], usage: { input_tokens: 10 } } },
    { type: 'user', toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a0' },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'bg', content: 'launched' }] } },
    { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'waiting' }], usage: { input_tokens: 10 } } }
  ].map(r => ({ ...r, timestamp: iso }));
}

/** Append a finished turn, or one still waiting on a tool, to the subagent transcript `file`; the file is made when absent. */
export function endSubagent(file: string, finished: boolean): void {
  fs.appendFileSync(file, JSON.stringify({ type: 'assistant', isSidechain: true, message: { role: 'assistant', stop_reason: finished ? 'end_turn' : 'tool_use',
    content: [finished ? { type: 'text', text: 'done' } : { type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'sleep 1' } }] } }) + '\n');
}

/** `n` finished subagents of the session at `parentFile`, all written at `writtenMs`; their files in the order a listing gives them. */
export function plantSubagents(parentFile: string, n: number, writtenMs: number): string[] {
  const dir = path.join(parentFile.replace(/\.jsonl$/, ''), 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < n; i++) {
    const file = path.join(dir, `agent-a${i}.jsonl`);
    endSubagent(file, true);
    fs.utimesSync(file, writtenMs / 1000, writtenMs / 1000);
  }
  return fs.readdirSync(dir).map(name => path.join(dir, name));
}
