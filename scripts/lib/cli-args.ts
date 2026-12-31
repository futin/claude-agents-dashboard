/**
 * Command-line argument parsing shared by the `scripts/` audits. Every flag those scripts read goes through here, so the "a flag needs a value, and another
 * `--flag` is not one" rule lives once: a hand-copied reader used to return whatever token followed the flag, so `--root --days 7` set the root to
 * `"--days"` and a trailing `--root` silently fell back to the real `~/.claude/projects`. So does the check that every argument is one the script knows
 * (`argProblem`): a mistyped `--day 7` used to run on the default without a word.
 */

/** The arguments a script takes. A flag is spelled with its dashes; `repeatable` names those of `values` that may be given more than once. */
export interface ArgSpec {
  /** Flags that take the token after them as their value. */
  values: readonly string[];
  repeatable?: readonly string[];
  /** Flags that stand alone. */
  switches?: readonly string[];
  /** How many bare words, a subcommand say, may be given: none unless told. */
  words?: number;
}

/** The token after `--<name>` when it is a value: present and not itself a `--flag`. `null` when it is not; `argv[i]` must be the flag. */
function valueAt(argv: readonly string[], i: number): string | null {
  const raw: string | undefined = argv[i + 1];
  return raw === undefined || raw.startsWith('--') ? null : raw;
}

/**
 * Why `args` (without node and the script path) are not what `spec` allows: `unknown argument <x>` for a flag it does not name or a word too many, `<flag>
 * given more than once`, or null. A lone `--` is skipped, since `pnpm <script> -- …` may pass it through. A value flag with no value is no problem here:
 * the readers below refuse it in their own words.
 */
export function argProblem(args: readonly string[], spec: ArgSpec): string | null {
  const seen = new Set<string>();
  let words = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') continue;
    const takesValue = spec.values.includes(arg);
    if (!takesValue && !spec.switches?.includes(arg)) {
      if (arg.startsWith('--') || ++words > (spec.words ?? 0)) return `unknown argument ${arg}`;
      continue;
    }
    if (seen.has(arg) && !spec.repeatable?.includes(arg)) return `${arg} given more than once`;
    seen.add(arg);
    if (takesValue && valueAt(args, i) !== null) i++;
  }
  return null;
}

/** Refuse what `argProblem` finds in this process's arguments: the reason on stderr, exit 2. Only for a script that is the entry point, never on import. */
export function checkArgs(spec: ArgSpec): void {
  const problem = argProblem(process.argv.slice(2), spec);
  if (problem === null) return;
  console.error(problem);
  process.exit(2);
}

function needsValue(name: string): never {
  console.error(`--${name} needs a value, got nothing`);
  process.exit(2);
}

/**
 * The value of `--<name>`, `undefined` when the flag is absent. The flag with nothing after it, or followed by another `--flag`, prints why on stderr and
 * exits 2.
 */
export function flagValue(name: string, argv: readonly string[] = process.argv): string | undefined {
  const i = argv.indexOf('--' + name);
  if (i === -1) return undefined;
  return valueAt(argv, i) ?? needsValue(name);
}

/** Every value of a repeatable `--<name>`, in order; `[]` when absent. One occurrence without a value exits 2, as `flagValue` does. */
export function flagValues(name: string, argv: readonly string[] = process.argv): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--' + name) out.push(valueAt(argv, i) ?? needsValue(name));
  return out;
}

/**
 * `--days` as a positive whole number, `fallback` when the flag is absent. Anything else — `7d`, `0`, `-3`, `1.5`, the flag with no value, or the flag
 * followed by another `--flag` — prints why on stderr and exits 2 before the caller reads a transcript: `Number('7d')` is NaN, every window test against
 * NaN is false, and a run used to scan the whole history under a "NaN days" header with an unchanged exit code.
 */
export function parseDays(fallback: number, argv: readonly string[] = process.argv): number {
  const i = argv.indexOf('--days');
  if (i === -1) return fallback;
  const raw = valueAt(argv, i);
  if (raw !== null && /^[1-9]\d*$/.test(raw)) return Number(raw);
  console.error(`--days must be a positive whole number, ${raw === null ? 'got nothing' : `got "${raw}"`}`);
  process.exit(2);
}
