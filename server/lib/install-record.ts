/**
 * install-record.ts — which record of a plugin counts. `~/.claude/plugins/installed_plugins.json` keeps one list per plugin, with an entry for each scope it
 * was installed at (`user`, `project`, `local`), and each entry names its own install folder. Every reader has to pick the same one (#1011), so the choice
 * lives here; `test/guards/install-record.test.ts` fails on a second copy.
 */

/** The `user` record among one plugin's `entries`, else the first, else null. An entry that is not an object is skipped; `entries` that is no list has none. */
export function pickInstallRecord(entries: unknown): Record<string, unknown> | null {
  if (!Array.isArray(entries)) return null;
  const records = entries.filter((e): e is Record<string, unknown> => typeof e === 'object' && e !== null && !Array.isArray(e));
  return records.find(e => e.scope === 'user') ?? records[0] ?? null;
}
