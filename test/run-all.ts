/** Run every test module and exit nonzero if any fail. The modules are found on disk (`listSuites`, `test/suites.ts`): a `*.test.ts` in a feature folder is
 * a suite by existing, with no line to add here. */
// Must stay the first import: it repoints os.tmpdir() before any test module evaluates, and removes every fixture at exit (tmp-root.ts).
import './tmp-root.js';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { clearConfigEnv } from './config-env.js';
import { listSuites, runSuites, type SuiteModule } from './suites.js';

// The server and kaizen read the Claude root from CLAUDE_CONFIG_DIR (`claudeHome`, server/lib/paths.ts): a developer shell that exports it must not
// change results, so it is gone before any suite loads. The hook suites already clear it per spawn.
delete process.env.CLAUDE_CONFIG_DIR;
// The same for every key loadConfig reads: process.env beats the .env file a suite writes (config-env.ts).
clearConfigEnv();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = listSuites(ROOT);

// Every module is imported before the first run(), as the static imports this list replaced did: a suite's top level never sees another suite's run.
const suites: { file: string; mod: SuiteModule }[] = [];
for (const file of files) suites.push({ file, mod: await import(pathToFileURL(path.join(ROOT, file)).href) as SuiteModule });

const failed = await runSuites(suites);

console.log(failed > 0 ? `FAILED (${failed})` : 'ALL PASS');
process.exit(failed > 0 ? 1 : 0);
