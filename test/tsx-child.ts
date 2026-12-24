/**
 * Run a TypeScript script in a child process the way the `scripts/` audits are run by hand, minus npm.
 *
 * The suites used to spawn `npx tsx <script>`, which puts npm in front of every child. npm writes its own notices to the child's stderr, and under
 * `pnpm test` it always checks for one: `test/tmp-root.ts` gives the run a fresh `$HOME`, so npm finds no record of its last update check, asks the
 * registry, and prints "New major version of npm available!" whenever the installed npm is behind. A case that pins stderr byte for byte then fails on
 * that machine and passes in CI, where npm skips the check. Node with tsx's loader runs the same script with nothing in between.
 * `test/guards/no-npx-spawn.test.ts` keeps `npx` out of the suites.
 */
import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The repo's own tsx loader, resolved from this file, so the child finds it whatever `cwd` it is given. */
const TSX_LOADER = import.meta.resolve('tsx');

/** `node --import tsx <args…>`, synchronously, in the repo root with utf8 output unless `opts` says otherwise. */
export function runTsx(args: readonly string[], opts: Partial<SpawnSyncOptionsWithStringEncoding> = {}): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ['--import', TSX_LOADER, ...args], { cwd: REPO, ...opts, encoding: 'utf8' });
}
