/**
 * pin-rows.ts — the stored pins joined to `management.ts`'s pin rules, read once the startup warms have settled: the one entry point for a reader that wants
 * pin rows and has no options of its own. Apart from management.ts because that module takes its pins as an argument and never reads settings.
 */

import type { Config } from './config.js';
import { listPinRows, readyPinListOptions } from './management.js';
import type { ProjectsOptions } from './management.js';
import { getPinnedProjects } from './settings.js';
import type { PinRow } from '../../shared/types.js';

/** The pins as rows, as `GET /api/pins` builds its `pinned`, so a pin resolves to the same path for every reader. Rejects when the listing throws. */
export async function readReadyPinRows(config: Partial<Config>, pins: readonly string[] = getPinnedProjects()): Promise<PinRow[]> {
  return listPinRows(config, pins, await readyPinListOptions(pins));
}

/** The listing options over the stored pins, for a reader that builds more than the pin rows from one listing. */
export function readyStoredPinOptions(): Promise<ProjectsOptions> {
  return readyPinListOptions(getPinnedProjects());
}
