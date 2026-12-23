/**
 * usage-dir.ts — which folder's history and ledger an audit reads. The recorder keeps one set per account, in `accounts/<uuid>/` of a state folder
 * (`docs/subsystems/accounts.md` §Limits and recording), and the state folder itself then holds none: read as given, it would look like a recorder that lost
 * everything.
 */

import fs from 'node:fs';
import path from 'node:path';

import { takenOverBy } from '../../server/lib/account-state.js';
import { defaultAccount, defaultUsageDir } from '../../server/lib/account-usage.js';
import { dashboardStateDir } from '../../server/lib/paths.js';
import { HISTORY_FILE } from '../../server/lib/usage-history.js';
import { LEDGER_FILE } from '../../server/lib/usage-ledger.js';
import { flagValue } from './cli-args.js';

const recorded = (dir: string): boolean => [LEDGER_FILE, HISTORY_FILE].some(f => fs.existsSync(path.join(dir, f)));

/** The account folders of a state folder that hold recordings; none for a folder that still records for the whole machine. Throws when it cannot tell. */
function accountDirs(dir: string): string[] {
  const at = path.join(dir, 'accounts');
  try {
    return fs.readdirSync(at).map(name => path.join(at, name)).filter(recorded);
  } catch (e) {
    if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return [];
    throw e;
  }
}

/** The folder meant by `dir`: itself, or in a state folder that records per account the one of `uuid`, else of the account its older files went to. */
export function usageDirOf(dir: string, uuid: string | null): { dir: string } | { error: string } {
  let dirs: string[];
  try {
    dirs = accountDirs(dir);
  } catch (e) {
    return { error: `Cannot read the account folders of ${dir}: ${(e as Error).message}` };
  }
  if (dirs.length === 0) return { dir };
  const own = uuid ?? takenOverBy(dir);
  const hit = dirs.find(d => path.basename(d) === own);
  return hit ? { dir: hit } : { error: `${dir} records per account and nothing says which is meant. Pass one with --dir:\n${dirs.map(d => `  ${d}`).join('\n')}` };
}

/**
 * `--dir`, else the default account's folder. That one holds nothing until the first server with accounts has started and handed the older files over, so
 * until then it is the state folder they are still in. Exits 2 naming the account folders when nothing settles on one.
 */
export function usageDir(): string {
  const given = flagValue('dir');
  if (given === undefined) {
    const own = defaultUsageDir();
    if (own && (recorded(own) || !recorded(dashboardStateDir()))) return own;
  }
  const found = usageDirOf(given ?? dashboardStateDir(), given === undefined ? null : defaultAccount()?.accountUuid ?? null);
  if ('dir' in found) return found.dir;
  console.error(found.error);
  process.exit(2);
}
