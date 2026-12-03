/**
 * The external tools the hook suites need, probed once per suite. The hooks themselves exit before deciding without `jq` (and the remote ones without
 * `curl`), so a machine missing either cannot run the hooks or their cases. A suite reports that as a failure, never a skip: a skipped suite returned 0, and
 * `run-all` printed `ALL PASS` over cases that never ran.
 */
import { spawnSync } from 'node:child_process';

/** Runs `<tool> --version`; only the exit status is read. `null` (a spawn error, e.g. ENOENT) counts as missing. */
export type ToolProbe = (tool: string) => { status: number | null };

const spawnProbe: ToolProbe = (tool) => spawnSync(tool, ['--version']);

/** The tools whose `--version` does not exit 0, in the order given. */
export function missingTools(tools: readonly string[], probe: ToolProbe = spawnProbe): string[] {
  return tools.filter((tool) => probe(tool).status !== 0);
}

/** Prints one `✗` line naming the missing tools and why the suite's cases cannot run, and returns the suite's failure count: 1. */
export function failMissingTools(missing: readonly string[], why: string): number {
  console.log(`  ✗ ${missing.join(' and ')} not installed — ${why}. These cases cannot run.`);
  return 1;
}
