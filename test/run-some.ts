/** Run only the named test modules (`tsx test/run-some.ts test/a.test.ts …`) and exit nonzero if any fail — `scripts/ci-scope.ts`'s docs-only run. */
// Must stay the first import, as in run-all.ts: it repoints os.tmpdir() before any test module evaluates (tmp-root.ts).
import './tmp-root.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { clearConfigEnv } from './config-env.js';
import { runSuites, type SuiteModule } from './suites.js';

// The server and kaizen read the Claude root from CLAUDE_CONFIG_DIR (`claudeHome`, server/lib/paths.ts): a developer shell that exports it must not
// change results, so it is gone before any suite loads. The hook suites already clear it per spawn.
delete process.env.CLAUDE_CONFIG_DIR;
// The same for every key loadConfig reads: process.env beats the .env file a suite writes (config-env.ts).
clearConfigEnv();

// runSuites, not a bare `failed += await mod.run()`: a run() returning no count would turn the total NaN, and `NaN > 0` reads as ALL PASS.
const suites: { file: string; mod: SuiteModule }[] = [];
for (const file of process.argv.slice(2)) suites.push({ file, mod: await import(pathToFileURL(path.resolve(file)).href) as SuiteModule });

const failed = await runSuites(suites);

console.log(failed > 0 ? `FAILED (${failed})` : 'ALL PASS');
process.exit(failed > 0 ? 1 : 0);
