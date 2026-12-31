/**
 * Pins the rules that keep secrets off `GET /api/configs/file`, the configs payloads and every other reply, because each came back after being fixed for one
 * file kind or one route at a time (#372, #453, #524, #657 for the values; #301, #714 for the links; #851; #1009 for the third):
 *
 * 1. `server/lib/redact.ts` is the only scrubber under `server/`, and every body `readServableFile` serves went through it.
 * 2. Every function in `management.ts` that reads config rows holds them to their own tree with `linkFilter`, or says why it need not.
 * 3. What a child printed, what the routine log or a job file holds, and `NTFY_SERVER` go through a scrubber where they are read, or the function that reads
 *    them is listed with why that is right. The guard cannot follow a value through a variable, so it asks at the read and not at the reply.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findRepoRoot } from './docs-links.test.js';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

const OWNER = 'server/lib/redact.ts';
const MANAGEMENT = 'server/lib/management.ts';

/** Blanks both comment kinds in one pass, so the `/*` of a glob inside a `// …` comment opens nothing. `://` inside a URL string is left alone. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, '');
}

/** A regex literal: a slash where an expression may start, up to the next unescaped slash outside a character class. */
const REGEX_LITERAL = /(?<=(?:^|[=(,:;!&|?{}[\n]|return)\s*)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/g;
const REGEX_CALL = /\bRegExp\([^\n]*/g;
const SECRET_PATTERN = /password|Bearer\|Basic/i;
/** Vendor prefixes nothing but a credential list spells. */
const VENDOR_PREFIX = /ghp_|github_pat_|glpat-|xox[bp]-|\bAKIA/;

/** The files, among `files` (repo-relative path → text), that hold a scrubber pattern outside a comment, the owner excluded, sorted. */
export function scanScrubbers(files: Record<string, string>): string[] {
  return Object.entries(files).filter(([rel, text]) => {
    if (rel === OWNER) return false;
    const src = stripComments(text);
    return VENDOR_PREFIX.test(src) || [...src.matchAll(REGEX_LITERAL), ...src.matchAll(REGEX_CALL)].some(m => SECRET_PATTERN.test(m[0]));
  }).map(([rel]) => rel).sort();
}

/** Top-level functions of `src`, name → text up to the next one, comments blanked. */
function functionsOf(src: string): Map<string, string> {
  const text = stripComments(src);
  const heads = [...text.matchAll(/^(?:export )?(?:async )?function (\w+)/gm)];
  return new Map(heads.map((m, i) => [m[1], text.slice(m.index, heads[i + 1]?.index)]));
}

/** The `content:` expressions of `readServableFile` that no scrubber call stands behind: directly, or through one `const` of the same function. */
export function unscrubbedBodies(src: string): string[] {
  const body = functionsOf(src).get('readServableFile') ?? '';
  const scrubbed = /^(?:Buffer\.from\(JSON\.stringify\()?(?:scrubSecretText|redactSettings)\(/;
  return [...body.matchAll(/\bcontent\s*(?::\s*([^\n]*)|(?=[,}]))/g)].map(m => m[1] ?? 'content').filter(expr => {
    if (scrubbed.test(expr)) return false;
    const source = body.match(new RegExp(`\\bconst ${/^\w*/.exec(expr)![0] || '-'} = ([^\\n]*)`));
    return !source || !scrubbed.test(source[1]);
  });
}

/** The calls that read config rows off disk, and the `links` method that must hold each one to its tree. */
const READERS: Record<string, 'items' | 'hooks' | 'inside'> = {
  readSkillsDir: 'items', readMdDir: 'items', memoryItems: 'items', readHooksConfig: 'hooks', settingsHooks: 'hooks', readMcpJson: 'inside',
  readJsonIfFile: 'inside'
};

/** Callers whose reader calls need no filter, each with why; `calls` is how many. Every other caller is held to its tree. */
const UNFILTERED: Record<string, { calls: number; why: string }> = {
  readGlobalScope: { calls: 7, why: "~/.claude is the user's own, and a dotfiles setup links it out on purpose (#683)" },
  readProjectScope: { calls: 1, why: 'the memory store, which lies under ~/.claude and not in the project' },
  readPlugins: { calls: 1, why: 'the registry of installed plugins, which lies under ~/.claude' },
  readMcpJson: { calls: 1, why: 'a reader itself; its caller gates' },
  readMdDir: { calls: 1, why: 'its own recursion; its callers filter' },
  settingsHooks: { calls: 1, why: 'a reader itself; its callers filter' }
};
/** Every function that calls a reader. A new one must be added here, which is the moment to ask whose tree it reads. */
const CALLERS = ['pluginDeclarations', 'readGlobalScope', 'readMcpJson', 'readMdDir', 'readPlugin', 'readPlugins', 'readProjectScope', 'settingsHooks'];

/** What is wrong with the reader calls of `src`, one line per problem, each naming its function. */
export function linkProblems(src: string): string[] {
  const problems: string[] = [];
  const callers = new Set<string>();
  for (const [name, text] of functionsOf(src)) {
    const body = text.slice(text.indexOf('(') + 1);
    let unfiltered = 0;
    // Each `links.hooks(` vouches for one hooks read: the hooks are often filtered lines after they were read, so the filter cannot be looked for beside the
    // call, but a second read must not ride on the first one's filter.
    let hookFilters = body.split('links.hooks(').length - 1;
    for (const m of body.matchAll(new RegExp(`\\b(${Object.keys(READERS).join('|')})\\(`, 'g'))) {
      callers.add(name);
      const how = READERS[m[1]];
      // Rows are wrapped where they are read, so one bare call shows; a JSON read is gated on its own line (`await links.inside(p) ? readMcpJson(p…`).
      const held = how === 'items' ? body.slice(0, m.index).endsWith('links.items(')
        : how === 'inside' ? body.slice(body.lastIndexOf('\n', m.index) + 1, m.index).includes('links.inside(')
          : hookFilters-- > 0;
      if (!held) unfiltered++;
    }
    const allowed = UNFILTERED[name]?.calls ?? 0;
    if (unfiltered !== allowed) problems.push(`${name}: ${unfiltered} reader calls outside the link filter, ${allowed} expected`);
  }
  for (const name of callers) if (!CALLERS.includes(name)) problems.push(`${name}: a new caller of a config reader; hold it to its tree and list it`);
  for (const name of CALLERS) if (!callers.has(name)) problems.push(`${name}: listed, but calls no config reader any more`);
  return problems;
}

/** The calls that take the secrets out of a text they are given. `said`, `saidTail` and `gitReason` are the log's and the Sync menu's own. */
const CLEANERS = ['scrubSecretText', 'redactUrl', 'serverName', 'publicJob', 'gitReason', 'said', 'saidTail'];
/** Reads of a text that may hold a secret. Every read of a child's output counts, a parsed one too: from the read alone nobody can tell which it is. */
const RAW_READS = [
  /\bconfig\.ntfyServer\b/g,
  /\bstderrTail\b(?!\s*(?:=|\+|:))/g,
  /(?<!child)\.std(?:out|err)\b(?!\?)/g,
  /\{[^{}]*(?<!\.)\bstd(?:out|err)\b[^{}]*\}(?=\s*(?:=[^=>]|:|\)\s*=>))/g,
  /\b(?:rec\.(?:why|tail)|end\.error)\b(?!\s*===)/g
];

/** Reads that need no cleaner, `file#declaration` → how many and why. A known leak is not listed here without the number of the issue that ends it. */
const RAW_ALLOWED: Record<string, { reads: number; why: string }> = {
  'server/lib/child-run.ts#runChildOk': {
    reads: 2,
    why: "hands the text to its caller: the rejection of `open`, `git --exec-path` and `claude plugin list` ends in the server's own console, never in a reply"
  },
  'server/lib/git-fetch.ts#fetchGroup': { reads: 1, why: 'classifyFetchError answers one of a fixed set of words, never the text' },
  'server/lib/git-identity.ts#currentBranch': { reads: 1, why: 'a branch name' },
  'server/lib/git-identity.ts#repoIdentity': { reads: 1, why: "the repo's own folder paths" },
  'server/lib/git-identity.ts#hasOrigin': { reads: 1, why: 'a yes or no: whether a remote is named origin' },
  'server/lib/git-quick.ts#runQuickOp': {
    reads: 4,
    why: 'a path tested for a file, a ref name, two counts, and whether a listing is empty; what git complains of goes through gitReason'
  },
  'server/lib/git-stats.ts#makeGitRunner': { reads: 2, why: 'the runner itself; whoever reads its result is held here' },
  'server/lib/git-stats.ts#trunkOf': { reads: 1, why: 'a branch name' },
  'server/lib/git-stats.ts#readMainWorktree': { reads: 1, why: 'a folder path' },
  'server/lib/git-stats.ts#mainCheckout': { reads: 1, why: 'a folder path' },
  'server/lib/git-stats.ts#gitCalls': {
    reads: 3,
    why: 'commands that only read the local repo, so git names no remote address; the remote url is read apart, in readGitFacts'
  },
  'server/lib/git-stats.ts#readGitFacts': { reads: 2, why: "origin's url: one read tests it for empty, the other goes through stripUserinfo" },
  'server/lib/git-stats.ts#resolveRef': { reads: 2, why: 'a commit id' },
  'server/lib/git-stats.ts#netDiffContained': { reads: 4, why: 'a commit id, a path and a test for one git message; the answer is a yes or no' },
  'server/lib/git-stats.ts#mergeAddsNothing': { reads: 4, why: "a file's content, compared and never sent; the answer is a yes or no" },
  'server/lib/git-stats.ts#treeChanges': { reads: 1, why: 'paths and blob ids for mergeAddsNothing, which answers a yes or no' },
  'server/lib/idle.ts#readIdleSecs': { reads: 1, why: 'a number of seconds' },
  'server/lib/notify.ts#ntfySend': { reads: 1, why: 'the address the push goes to' },
  'server/lib/pr-status.ts#classifyGhFailure': { reads: 1, why: 'a test for a sign-in message; the answer is a fixed text' },
  'server/lib/pr-status.ts#launch': { reads: 1, why: "gh's JSON, of which foldPrView keeps the title, the branches and the state GitHub shows on the PR page" },
  'server/lib/routine-reconcile.ts#realRunner': { reads: 2, why: 'the runner itself; whoever reads its result is held here' },
  'server/lib/routine-reconcile.ts#plan': {
    reads: 4,
    why: "whether pgrep found cron, the user's crontab, compared and written back but never sent, and crontab -l's own complaint, which names a user and no line"
  },
  'server/lib/routine-reconcile.ts#applyMac': { reads: 3, why: 'launchctl complaints, which name a label or a path; a plist holds no job text' },
  'server/lib/routine-reconcile.ts#applyWsl': { reads: 1, why: "crontab's complaint about a line, which gives its number and not its text" },
  'server/lib/scan.ts#usableLsofStdout': { reads: 4, why: 'process ids and folders, read for whether a session is alive' },
  'server/lib/scan.ts#runProbeChild': { reads: 1, why: 'the runner itself, for ps and lsof' },
  'server/lib/scan.ts#probeProcesses': { reads: 3, why: 'process ids and folders, read for whether a session is alive' },
  'server/lib/spawn.ts#launch': { reads: 3, why: 'handed to fail, which redacts it before it keeps it (pinned below)' },
  'server/lib/transcribe.ts#transcribe': { reads: 1, why: 'the words the user has just dictated, sent back to the page they dictated them on' },
  'server/lib/usage.ts#judgeKeychain': { reads: 1, why: "the token itself, for the usage read's own request; no reply holds it" }
};
/** Uses of a job row outside `publicJob`, `file#declaration` → how many and why each is right. A row's `name` and `mtimeMs` hold no text and never count. */
const JOBS_ALLOWED: Record<string, { reads: number; why: string }> = {
  'server/api.ts#serveRoutines': { reads: 4, why: 'whether the job is scheduled and when it fires next: a yes or no and a date' },
  'server/api.ts#serveRoutineRuns': { reads: 1, why: 'which runner each job has, no text' },
  'server/api.ts#serveRoutineRead': {
    reads: 2,
    why: 'the raw file for a peer that may write (pinned below), and the text to validate, whose result goes through publicJob'
  },
  'server/api.ts#serveRoutinePatch': { reads: 2, why: 'a write route: its peer has just passed refuseWrite (pinned below), and may read the raw file' },
  'server/lib/routine-boot.ts#timeoutMsFor': { reads: 2, why: 'reads the timeouts' },
  'server/lib/routine-reconcile.ts#plan': { reads: 2, why: 'renders the schedule for the OS; its report holds names and reasons' }
};

/** Top-level declarations of `src`, name → text up to the next one, comments blanked; what stands before the first is `(top)`. */
function declarationsOf(src: string): Map<string, string> {
  const text = stripComments(src);
  const heads = [...text.matchAll(/^(?:export )?(?:(?:async )?function|const|let|class) (\w+)/gm)];
  const out = new Map([['(top)', text.slice(0, heads[0]?.index)]]);
  heads.forEach((m, i) => out.set(m[1], text.slice(m.index, heads[i + 1]?.index)));
  return out;
}

/** The names of the calls that the character at `at` stands inside. */
function callsAround(text: string, at: number): string[] {
  const names: string[] = [];
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    if (text[i] === ')') depth++;
    else if (text[i] === '(' && depth-- === 0) {
      depth = 0;
      names.push(/(\w*)$/.exec(text.slice(0, i))![1]);
    }
  }
  return names;
}

/** The index just past the bracket that closes the one at `open`. */
function closeOf(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if ('([{'.includes(text[i])) depth++;
    else if (')]}'.includes(text[i]) && --depth === 0) return i + 1;
  }
  return text.length;
}

/**
 * The places in a declaration where a job row read by `readJobs` is used other than through `publicJob`. A row is followed through a `const`, a `for … of` and
 * the parameter of a `.map(`; a row or a list that goes anywhere else (an argument, a spread, another variable) counts where it goes.
 */
function rawRowUses(text: string): string[] {
  const uses: string[] = [];
  const names = new Set<string>();
  const queue: Array<{ from: number; to: number }> = [...text.matchAll(/(?<!function )\breadJobs\(/g)]
    .map(m => ({ from: m.index, to: closeOf(text, m.index + m[0].length - 1) }));
  const cleaned = (at: number): boolean => callsAround(text, at).includes('publicJob');
  const follow = (name: string, after: number): void => {
    if (names.has(name)) return;
    names.add(name);
    for (const m of text.matchAll(new RegExp(`(?<![\\w.'])${name}\\b(?!:|\\s*(?:=>|=[^=]))|(?<=\\.\\.\\.)${name}\\b`, 'g'))) {
      if (m.index >= after) queue.push({ from: m.index, to: m.index + name.length });
    }
  };
  for (let at = queue.shift(); at; at = queue.shift()) {
    const { from } = at;
    let { to } = at;
    if (cleaned(from) || /^\??\.(?:name|mtimeMs)\b/.test(text.slice(to)) || /!$/.test(text.slice(0, from))) continue;
    // Each step of a chain hands the row to its callback; only `map`, `some` and `every` end in something that is no row.
    let ended = false;
    for (let step; !ended && (step = /^\s*\.(map|some|every|find|filter)\(/.exec(text.slice(to))); ) {
      const open = to + step[0].length - 1;
      const param = /^\(\(?(\w+)\)? =>/.exec(text.slice(open));
      if (param) follow(param[1], open + param[0].length);
      ended = !param || !['find', 'filter'].includes(step[1]);
      if (!param) uses.push(text.slice(from, open));
      to = closeOf(text, open);
    }
    if (ended) continue;
    const bound = /\b(?:const|let) (\w+) (?:=|of) (?:[^;\n]*\? )?$/.exec(text.slice(0, from));
    if (bound && /^(?:;|\)|\n| : undefined;)/.test(text.slice(to))) follow(bound[1], to);
    else uses.push(text.slice(from, to) + (/^\??\.\w+/.exec(text.slice(to))?.[0] ?? ''));
  }
  return uses;
}

/** What is wrong with the raw reads in `files` (repo-relative path → text), one line per problem, each naming its file and declaration. */
export function rawTextProblems(files: Record<string, string>, allowed = RAW_ALLOWED, jobsAllowed = JOBS_ALLOWED): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const [rel, src] of Object.entries(files)) {
    if (rel === OWNER) continue;
    for (const [name, text] of declarationsOf(src)) {
      const key = `${rel}#${name}`;
      const raw = RAW_READS.flatMap(re => [...text.matchAll(re)]).filter(m => !callsAround(text, m.index).some(c => CLEANERS.includes(c)));
      if (raw.length > 0) seen.add(key);
      const want = allowed[key]?.reads ?? 0;
      if (raw.length !== want) problems.push(`${key}: ${raw.length} raw reads, ${want} expected: ${raw.map(m => m[0]).join(', ')}`);
      if (!/(?<!function )\breadJobs\(/.test(text)) continue;
      const rows = rawRowUses(text);
      if (rows.length > 0) seen.add(key);
      const wantRows = jobsAllowed[key]?.reads ?? 0;
      if (rows.length !== wantRows) problems.push(`${key}: ${rows.length} job rows used without publicJob, ${wantRows} expected: ${rows.join(', ')}`);
    }
  }
  for (const key of [...Object.keys(allowed), ...Object.keys(jobsAllowed)]) {
    if (!seen.has(key) && !problems.some(l => l.startsWith(`${key}: `))) problems.push(`${key}: listed, but reads no raw text any more`);
  }
  return problems;
}

function tsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) tsFiles(abs, out);
    else if (entry.name.endsWith('.ts')) out.push(abs);
  }
  return out;
}

export function run(): number {
  console.log('\n=== config secrets: one scrubber, one link filter ===\n');
  let p = 0, f = 0;
  const tally = (ok: boolean) => { if (ok) p++; else f++; };
  const root = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
  const management = fs.readFileSync(path.join(root, MANAGEMENT), 'utf8');

  const serverFiles = (): Record<string, string> => Object.fromEntries(
    tsFiles(path.join(root, 'server')).map(abs => [path.relative(root, abs).split(path.sep).join('/'), fs.readFileSync(abs, 'utf8')]));

  const cases: [string, Record<string, string>, string[]][] = [
    ['a second name pattern counts', { 'server/api.ts': 'const R = /password|token/i;' }, ['server/api.ts']],
    ['an inline one counts', { 'server/api.ts': 'if (/passwd|PASSWORD/.test(k)) x();' }, ['server/api.ts']],
    ['one built with RegExp counts', { 'server/api.ts': "const R = new RegExp('password', 'i');" }, ['server/api.ts']],
    ['a second auth-scheme pattern counts', { 'server/api.ts': 'const R = /\\b(Bearer|Basic)\\s/;' }, ['server/api.ts']],
    ['a second prefix list counts', { 'server/api.ts': "const P = ['ghp_', 'xoxb-'];" }, ['server/api.ts']],
    ['the owner does not count', { [OWNER]: 'const R = /password/;' }, []],
    ['a glob in a line comment hides nothing after it', { 'server/api.ts': '// memory/*.md\nconst R = /password/;\n/* x */' }, ['server/api.ts']],
    ['a comment, a property and a string do not count', { 'server/api.ts': "// was /password/\nu.password = '';\nrun(['find-generic-password', '-a']);" }, []]
  ];
  for (const [name, files, want] of cases) tally(test(`scanner: ${name}`, () => { assert.deepStrictEqual(scanScrubbers(files), want); }));

  tally(test('under server/, only redact.ts holds a scrubber pattern', () => {
    const copies = scanScrubbers(serverFiles());
    assert.deepStrictEqual(copies, [], `use ${OWNER} instead: ${copies.join(', ')}`);
  }));

  tally(test('redact.ts still holds them: the guard watches live patterns', () => {
    assert.deepStrictEqual(scanScrubbers({ copy: fs.readFileSync(path.join(root, OWNER), 'utf8') }), ['copy']);
  }));

  tally(test('scanner: a body served without a scrubber call is reported', () => {
    const fn = (lines: string) => `export async function readServableFile(p: string) {\n${lines}\n}\n`;
    assert.deepStrictEqual(unscrubbedBodies(fn("  return { content: await fsp.readFile(p, 'utf8'), size };")), ["await fsp.readFile(p, 'utf8'), size };"]);
    assert.deepStrictEqual(unscrubbedBodies(fn('  const text = read(p);\n  return { content: text.slice(0, 9) };')), ['text.slice(0, 9) };']);
    assert.deepStrictEqual(unscrubbedBodies(fn('  const content = read(p);\n  return { path: p, content, size };')), ['content']);
    assert.deepStrictEqual(unscrubbedBodies(fn('  const text = scrubSecretText(read(p));\n  return { content: text.slice(0, 9) };')), []);
  }));

  tally(test('every body readServableFile serves went through redact.ts', () => {
    assert.ok((functionsOf(management).get('readServableFile') ?? '').match(/\bcontent:/g)!.length >= 3, 'the guard found the served bodies');
    assert.deepStrictEqual(unscrubbedBodies(management), []);
  }));

  tally(test('every config reader call in management.ts goes through the link filter, or is listed with why', () => {
    assert.deepStrictEqual(linkProblems(management), []);
  }));

  tally(test('scanner: a dropped filter, a new caller and a stale entry are each reported by name', () => {
    const names = (src: string) => [...new Set(linkProblems(src).map(s => s.split(':')[0]))];
    assert.deepStrictEqual(names(management.replace("links.items(readMdDir(path.join(installPath, 'rules'), source, 1))", "readMdDir(path.join(installPath, 'rules'), source, 1)")), ['readPlugin']);
    assert.deepStrictEqual(names(management + "\nasync function readExtras(d: string) {\n  return readSkillsDir(d, 'x');\n}\n"), ['readExtras']);
    assert.deepStrictEqual(names(management.replace('links.inside(file) ? await readJsonIfFile(file) : null', 'readJsonIfFile(file)')), ['pluginDeclarations']);
  }));

  tally(test('scanner: a second read that rides on another read\'s filter is reported by name', () => {
    const names = (src: string) => [...new Set(linkProblems(src).map(s => s.split(':')[0]))];
    const mcp = 'const json = await links.inside(file)';
    assert.ok(management.includes(mcp), 'the pluginDeclarations fixture still matches');
    assert.deepStrictEqual(names(management.replace(mcp, "const extra = await readJsonIfFile(path.join(installPath, 'x.json'));\n    " + mcp)), ['pluginDeclarations']);
    const hooks = "settingsHooks(dir, 'project', [dir]),";
    assert.ok(management.includes(hooks), 'the readProjectScope fixture still matches');
    assert.deepStrictEqual(names(management.replace(hooks, `${hooks}\n    settingsHooks(projectPath, 'project', [projectPath]),`)), ['readProjectScope']);
  }));

  const rawCases: [string, string, string[]][] = [
    ['the ntfy address in a text is reported', 'export function a(config: Config) {\n  return `sent to ${config.ntfyServer}`;\n}', ['server/x.ts#a']],
    ['its origin alone is not', 'export function a(config: Config) {\n  const s = serverName(config.ntfyServer);\n  return `sent to ${s}`;\n}', []],
    ['stderr put in a reply is reported', 'function a(r: R) {\n  return { detail: r.stderr.trim() };\n}', ['server/x.ts#a']],
    ['stderr through a variable, or taken apart, is reported',
      'function a(r: R) {\n  const why = r.stderr;\n  return why;\n}\nfunction b(r: R) {\n  const { stderr } = r;\n  return stderr;\n}', ['server/x.ts#a', 'server/x.ts#b']],
    ['a scrubber beside it does not vouch for it', 'function a(r: R) {\n  return scrubSecretText(r.name) + r.stderr;\n}', ['server/x.ts#a']],
    ['redacted stderr is not', 'function a(r: R) {\n  return { detail: scrubSecretText(lastLine(r.stderr)) };\n}', []],
    ['stdout in a text, or added to one, is reported',
      'function a(r: R) {\n  return `${r.stdout}`;\n}\nfunction b(r: R) {\n  return "git: " + r.stdout;\n}', ['server/x.ts#a', 'server/x.ts#b']],
    ['stdout through a variable is reported', 'function a(r: R) {\n  const why = r.stdout;\n  return { why };\n}', ['server/x.ts#a']],
    ['stdout taken apart is reported, in a statement and in a parameter',
      'function a(r: R) {\n  const { stdout } = r;\n  return stdout;\n}\nfunction b({ stdout }: R) {\n  return stdout;\n}\nconst c = ({ stdout }) => stdout;',
      ['server/x.ts#a', 'server/x.ts#b', 'server/x.ts#c']],
    ['stdout given to a call is reported, a parser included',
      'function a(r: R) {\n  sendJson(res, 200, lastLine(r.stdout));\n}\nfunction b(r: R) {\n  return Number(r.stdout);\n}', ['server/x.ts#a', 'server/x.ts#b']],
    ['redacted stdout is not', 'function a(r: R) {\n  return { detail: scrubSecretText(lastLine(r.stdout)) };\n}', []],
    ['a log field is reported, and redacted it is not', 'function a(rec: Rec) {\n  s.tail = str(rec.tail);\n  s.why = said(rec.why);\n}', ['server/x.ts#a']],
    ['a job row sent as read is reported, and through publicJob it is not',
      'function a() {\n  send(readJobs(d, m));\n}\nfunction b() {\n  send(readJobs(d, m).map(s => ({ ...publicJob(s) })));\n}', ['server/x.ts#a']],
    ['a raw row spread beside a publicJob is reported',
      'function a() {\n  send(readJobs(d, m).map(s => ({ ...s, job: publicJob(s).job })));\n}', ['server/x.ts#a']],
    ['a raw field beside a publicJob is reported',
      'function a() {\n  send(readJobs(d, m).map(s => ({ ...publicJob(s), text: s.text })));\n}', ['server/x.ts#a']],
    ['a raw row sent before a redacted one is reported',
      'function a() {\n  const s = readJobs(d, m).find(j => j.name === n);\n  if (!s) return;\n  send(s);\n  send(publicJob(s));\n}', ['server/x.ts#a']],
    ['a row under another name, taken apart or found in a list is reported',
      'function a() {\n  const all = readJobs(d, m);\n  const t = all[0];\n  send(t);\n}\nfunction b() {\n  send(readJobs(d, m).map(({ text }) => text));\n}\n'
        + 'function c() {\n  const all = readJobs(d, m);\n  send(all.find(j => j.name === n));\n}', ['server/x.ts#a', 'server/x.ts#b', 'server/x.ts#c']],
    ['a name, and a row only through publicJob, is not',
      'function a() {\n  const all = readJobs(d, m);\n  for (const s of all) send(s.name, publicJob(s));\n  return all.some(s => s.name === n);\n}', []]
  ];
  for (const [name, src, want] of rawCases) {
    tally(test(`raw text: ${name}`, () => { assert.deepStrictEqual(rawTextProblems({ 'server/x.ts': src }, {}, {}).map(l => l.split(':')[0]), want); }));
  }

  tally(test('raw text: a stale entry is reported by name', () => {
    assert.deepStrictEqual(rawTextProblems({ 'server/x.ts': '' }, { 'server/x.ts#gone': { reads: 1, why: '' } }, {}).map(l => l.split(':')[0]), ['server/x.ts#gone']);
  }));

  tally(test('what the cleaners rest on: said, saidTail, gitReason and publicJob redact with redact.ts themselves', () => {
    const files = serverFiles();
    const body = (rel: string, name: string): string => declarationsOf(files[rel]).get(name) ?? '';
    assert.match(body('server/lib/routine-log.ts', 'said'), /: scrubSecretText\(text\);/, 'server/lib/routine-log.ts#said');
    assert.match(body('server/lib/routine-log.ts', 'saidTail'), /const line = said\(raw\)/, 'server/lib/routine-log.ts#saidTail');
    assert.match(body('server/lib/git-quick.ts', 'gitReason'), /return scrubSecretText\(reasonLine\(/, 'server/lib/git-quick.ts#gitReason');
    assert.match(body('server/api.ts', 'publicJob'), /text: scrubSecretText\(stored\.text\)/, 'server/api.ts#publicJob');
  }));

  tally(test('what the exceptions rest on: fail in spawn.ts keeps no text that it did not redact', () => {
    const kept = [...(declarationsOf(serverFiles()['server/lib/spawn.ts']).get('fail') ?? '').matchAll(/\bentry\.error = ([^\n]*)/g)].map(m => m[1]);
    assert.ok(kept.length > 0 && kept.every(v => v.startsWith('scrubSecretText(error)')), kept.join(' | '));
  }));

  tally(test('what the exceptions rest on: a raw job row is sent only to a peer that may write', () => {
    const src = serverFiles()['server/api.ts'];
    const api = declarationsOf(src);
    /** The lines of `serveRoutineRead` that use the whole row, its own `const` and the `!stored` test aside. */
    const sends = (text: string): string[] =>
      [...(declarationsOf(text).get('serveRoutineRead') ?? '').matchAll(/^.*(?<!!)\bstored\b(?!\.| = ).*$/gm)].map(m => m[0].trim());
    const gated = 'if (mayWrite(config, req)) return sendJson(res, 200, stored satisfies RoutineFile);';
    assert.deepStrictEqual(sends(src), [gated]);
    for (const bare of ['return sendJson(res, 200, stored);', 'if (true) return sendJson(res, 200, stored satisfies RoutineFile);']) {
      assert.deepStrictEqual(sends(src.replace(gated, bare)), [bare], 'a send without the gate is seen');
      assert.deepStrictEqual(sends(src.replace(gated, `${bare}\n  ${gated}`)), [bare, gated], 'and so is one beside the gated one');
    }
    const patch = api.get('serveRoutinePatch') ?? '';
    const gate = patch.indexOf('if (refuseWrite(config, req, res)) return;');
    assert.ok(gate !== -1 && gate < patch.indexOf('readJobs('), 'serveRoutinePatch reads the job after refuseWrite');
  }));

  tally(test('raw text: the job routes themselves, changed to send a raw part, are each reported by name', () => {
    const file = 'server/api.ts';
    const src = serverFiles()[file];
    const allowed = Object.fromEntries(Object.entries(RAW_ALLOWED).filter(([k]) => k.startsWith(`${file}#`)));
    const jobs = Object.fromEntries(Object.entries(JOBS_ALLOWED).filter(([k]) => k.startsWith(`${file}#`)));
    const names = (from: string, to: string): string[] => {
      assert.strictEqual(src.split(from).length, 2, `the fixture still matches once: ${from}`);
      return rawTextProblems({ [file]: src.replace(from, to) }, allowed, jobs).map(l => l.split(':')[0]);
    };
    assert.deepStrictEqual(rawTextProblems({ [file]: src }, allowed, jobs), []);
    assert.deepStrictEqual(names('        ...publicJob(s),', '        ...publicJob(s), text: s.text,'), [`${file}#serveRoutines`]);
    assert.deepStrictEqual(names('        ...publicJob(s),', '        ...s,'), [`${file}#serveRoutines`]);
    assert.deepStrictEqual(
      names('...publicJob({ name, text: stored.text, mtimeMs: 0, ...checked })', 'name, text: stored.text, mtimeMs: 0, ...checked'), [`${file}#serveRoutineRead`]);
  }));

  tally(test('every raw text read under server/ goes through a scrubber, or is listed with why', () => {
    assert.deepStrictEqual(rawTextProblems(serverFiles()), []);
  }));

  console.log(`\n  ${p} passed, ${f} failed`);
  return f;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(run() > 0 ? 1 : 0);
