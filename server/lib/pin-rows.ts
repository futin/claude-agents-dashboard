/**
 * pin-rows.ts — the stored pins joined to `management.ts`'s pin rules, read once the startup warms have settled: the one entry point for a reader that wants
 * pin rows and has no options of its own. Apart from management.ts because that module takes its pins as an argument and never reads settings.
 */

import type { Config } from './config.js';
import { listPinRows, pinResolveOptions, readyPinListOptions, resolvableDirNames } from './management.js';
import type { ProjectsOptions } from './management.js';
import { getPinnedProjects } from './settings.js';
import type { PinRow } from '../../shared/types.js';

/** The pins as rows, as `GET /api/pins` builds its `pinned`, so a pin resolves to the same path for every reader. Rejects when the listing throws. */
export async function readReadyPinRows(config: Partial<Config>, pins: readonly string[] = getPinnedProjects()): Promise<PinRow[]> {
  return listPinRows(config, pins, await readyPinListOptions(pins));
}

/** A pin row plus whether `POST /api/spawn` takes the pin. Server-only: the Git reader's fact, not part of `GET /api/pins`. */
export interface SpawnPinRow extends PinRow {
  /**
   * Whether the pin's own dirName resolves by the spawn route's lookup. Not `listed`, which is also true when another project dir lists the same folder, and
   * which hides archived sessions where the spawn route does not.
   */
  spawnable: boolean;
}

/** {@link readReadyPinRows} with `spawnable` on each row. */
export async function readSpawnPinRows(config: Partial<Config>, pins: readonly string[] = getPinnedProjects()): Promise<SpawnPinRow[]> {
  const rows = await readReadyPinRows(config, pins);
  const resolvable = resolvableDirNames(config, await pinResolveOptions(pins));
  return rows.map(row => ({ ...row, spawnable: resolvable.has(row.dirName) }));
}

/** The listing options over the stored pins, for a reader that builds more than the pin rows from one listing. */
export function readyStoredPinOptions(): Promise<ProjectsOptions> {
  return readyPinListOptions(getPinnedProjects());
}
