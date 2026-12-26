/**
 * Takes the config keys out of `process.env`, so a developer's shell decides no test.
 *
 * `loadConfig` lets `process.env` beat the `.env` file, so a shell that exports `ANSWER_TOKEN` changed the config every API case was built with (#918). The
 * runners clear the keys before any suite loads; `withServer` (`test/api-harness.ts`) clears them again around each server, for a suite that leaves one set.
 *
 * The keys are read from the source of `server/lib/config.ts`, not from `DEFAULTS`: `DEFAULTS` lacks `SKIP_PROC_SCAN` and the names from before Schedules
 * became Routines, and a key added to `loadConfig` is covered with no edit here.
 */
import fs from 'node:fs';

const CONFIG_SOURCE = new URL('../server/lib/config.ts', import.meta.url);

/** Every key `loadConfig` reads: each `src('KEY')` call in its source. */
export const CONFIG_KEYS: readonly string[] =
  [...new Set([...fs.readFileSync(CONFIG_SOURCE, 'utf8').matchAll(/\bsrc\('([A-Z][A-Z0-9_]*)'\)/g)].map((m) => m[1]))].sort();

/** Remove every config key from `process.env`. Returns a function that puts each back as it was: its old value, or unset. */
export function clearConfigEnv(): () => void {
  const saved = CONFIG_KEYS.map((key) => [key, process.env[key]] as const);
  for (const key of CONFIG_KEYS) delete process.env[key];
  return () => {
    // Never assign undefined: process.env would hold the text 'undefined'.
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  };
}
