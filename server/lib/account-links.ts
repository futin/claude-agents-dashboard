/**
 * account-links.ts — give a second login folder the main one's setup: a link into `~/.claude` for each of `SHARED_ITEMS` that is missing. Run before a
 * sign-in (Claude makes its own `plugins/` and `skills/` on first run), at boot, and before each launch. A real file, a real folder or a link to somewhere
 * else is the account's own: it is reported and never replaced.
 */

import fs from 'node:fs';
import path from 'node:path';

import { SHARED_ITEMS, listLoginFolders, plainFolder, sharesItem, sharesProjects } from './account-folders.js';

function present(p: string): boolean {
  try {
    fs.lstatSync(p); // lstat: a dangling link is still something of the user's in that place
    return true;
  } catch {
    return false;
  }
}

/** The shared items a login folder has a file, folder or link of its own for. */
export function ownItems(dir: string, homeDir?: string): string[] {
  const main = plainFolder(homeDir);
  if (dir === main) return [];
  return SHARED_ITEMS.filter(item => fs.existsSync(path.join(main, item)) && present(path.join(dir, item)) && !sharesItem(dir, item, homeDir));
}

/** Create the missing links and say which items are the account's own. Never throws: a folder that cannot be written simply stays unshared. */
export function ensureLinks(dir: string, homeDir?: string): { ownItems: string[]; sharesProjects: boolean } {
  const main = plainFolder(homeDir);
  if (dir === main) return { ownItems: [], sharesProjects: sharesProjects(dir, homeDir) };
  for (const item of SHARED_ITEMS) {
    const source = path.join(main, item);
    if (!fs.existsSync(source)) continue;
    const place = path.join(dir, item);
    if (!present(place)) {
      try { fs.symlinkSync(source, place); } catch { /* unwritable, or another server just made it — `ownItems` tells which */ }
    }
  }
  return { ownItems: ownItems(dir, homeDir), sharesProjects: sharesProjects(dir, homeDir) };
}

/** {@link ensureLinks} for every signed-in folder but the main one, at boot: a link can be lost, and the main setup can have gained an item since. */
export function linkLoginFolders(homeDir?: string, env?: NodeJS.ProcessEnv): void {
  for (const folder of listLoginFolders(homeDir, env)) {
    if (!folder.main) ensureLinks(folder.dir, homeDir);
  }
}
