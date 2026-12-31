/**
 * redact.ts — the one scrubber behind the Claude Configs payloads and `GET /api/configs/file`: free text, URLs, CLI args and settings-shaped JSON, each with
 * its secret-shaped values replaced by `[redacted]`. Display only, so it errs toward redacting. Zero imports; which files it is applied to is
 * `management.ts`'s business, and `test/guards/config-secrets.test.ts` keeps a second copy of these patterns out of `server/`.
 */

/** Keys of a served settings file or plugin manifest whose values never leave the server, at any depth. */
const REDACTED_KEYS = new Set(['env', 'headers', 'apiKeyHelper']);
const REDACTED = '[redacted]';

/* ----------------------------------------------------------------- names */

const SECRET_NAME = /key|token|secret|password|passwd|passphrase|pwd|auth|bearer|credential|cookie|session/i;
/** `pass` as a word of its own: `pass`, `DB_PASS`, `dbPass`, but not `bypass` or `passed`. */
const PASS_WORD = /(?<![A-Za-z])(?:[Pp]ass(?![a-z])|PASS(?![A-Za-z]))|(?<=[a-z0-9])Pass(?![a-z])/;
/** Everyday words {@link SECRET_NAME} would read as secret. Spelled per case so `authOrigin` keeps its `auth`; `Author(iz|is)…` is `Authorization`. */
const INNOCENT_WORDS = /(?:[Aa]uthor(?!i[sz])|AUTHOR(?!I[SZ])|[Kk]eyword|KEYWORD|[Kk]eyboard|KEYBOARD|[Kk]ey[Bb]inding|KEYBINDING)/g;

/**
 * Whether a name marks the value beside it as secret: `--api-key`, `X_AUTH_TOKEN`, `dbPass` do; `--port`, `author`, `keywords` do not. The only place that
 * decides, for free text, the cap cut, CLI flags and JSON keys alike (#851).
 */
export function isSecretName(name: string): boolean {
  return PASS_WORD.test(name) || (SECRET_NAME.test(name) && SECRET_NAME.test(name.replace(INNOCENT_WORDS, ' ')));
}

/* ------------------------------------------------- `name <separator> value` */

/** A whole name run. The lookbehind starts it only at the head of the run, so one long run is scanned once, not once per position (#628). */
const NAME = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]+/g;
/**
 * After a name: the closing quote of a quoted key (escaped or not), a subscript's `]`, a TypeScript `?`/`!`, then the operator. The `?`/`!` is never the
 * first character of an operator, or `if(token!=null)` read as `token!` `=` `null` and blanked the `null` the spaced form keeps.
 */
const SEPARATOR = /(\\*["'])?\]?(?:[?!](?!=))?([ \t]*)(={2,3}|!==?|=>|:=|(?:\?\?|\|\||[?+])?=|:)/y;
/** An opening quote, with an optional Python/C#/shell string prefix and the backslashes of a string inside a string. */
const OPENER = /(?:(?:[bBrRuUfF]{1,2}|[@$])(?=\\*["']))?(\\*)(["'`])/y;
/** The text of a template literal up to its next backtick or the end of its line, whichever is first. */
const TEMPLATE_TEXT = /[^`\n]*/y;
const WORD = /[^\s"')]+/y;
const ARRAY_WORD = /[^\s,[\]{}"'`]+/y;
/** Left to {@link BEARER}, which keeps the scheme readable. */
const AUTH_SCHEME = /(?:Bearer|Basic)\s/y;
/** The start of a flag whose name has dots or colons, up to its last part: the `--spring.datasource.` of `--spring.datasource.password v` (#1009). */
const FLAG_HEAD = /(?<![\w.:-])--?[A-Za-z0-9][\w.:-]*[.:]$/;
/** The longest {@link FLAG_HEAD} looked for, so a long dotted run is not read again from each of its names. */
const FLAG_HEAD_MAX = 80;
/** What stands between a flag and its value: blanks, or a shell line continuation. */
const FLAG_GAP = /(?:[ \t]|\\\r?\n)+/y;
/** The rest of a type annotation up to its `=`, right after the annotation's first word: `TOKEN: str = "v"`. */
const ANNOTATION_REST = /[\w.[\],|<>? \t]{0,80}(?<=[ \t])=(?![=>])/y;
const SPACES = /\s*/y;
const BLANKS = /[^\S\n]*/y;
/** Brackets and punctuation, and one `name:` behind them if there is one. */
const BRACKETS = /^[[\]{},;.]*(?:([A-Za-z0-9_-]+):)?$/;

/** Run a sticky pattern at `at`. */
function matchAt(re: RegExp, text: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(text);
}

function skip(re: RegExp, text: string, at: number): number {
  return at + (matchAt(re, text, at)?.[0].length ?? 0);
}

/** Whether a run holds no value: only brackets, or brackets and a secret `name:`, which marks a value of its own (`{password:`). */
function holdsNoValue(run: string): boolean {
  const m = BRACKETS.exec(run);
  return m !== null && (m[1] === undefined || isSecretName(m[1]));
}

function lineEnd(text: string, at: number): number {
  const i = text.indexOf('\n', at);
  return i === -1 ? text.length : i;
}

/** A quoted value: its text runs from `body` to `end`, and `next` is past the closing quote. No closing quote → `open`, and `end`
 * is the end of its line, or the first escaped quote where that is further on. `glued`: an unquoted value may run on behind the closing quote. */
interface Quoted { kind: 'quoted'; body: number; end: number; next: number; open: boolean; glued?: boolean }
interface Word { kind: 'word'; body: number; end: number }
interface List { kind: 'list'; at: number; words: boolean; keyQuoted: boolean }
type Value = Quoted | Word | List;

/**
 * Where the last search for a closing quote ended, per kind of quote, for the one text being walked. Whether a quote closes a string depends only on the
 * backslashes right in front of it, never on where the string opened: the character before a body is always its opening quote, so no run of backslashes
 * reaches past it. A search from `from` that found its close at `at` therefore answers every later search that starts in `[from, at]`, and one that found
 * none (`at` -1) answers every search that starts at or after `from`. Without it a list whose every line holds an escaped quote (`key: [` and then `a\"` on
 * each line) searched past every later quote once per line: 42 s on a 256 KB body (#851). Template literals stop at the end of their line and are not kept.
 */
let closes: { text: string; byKind: Map<string, { from: number; at: number }> } | null = null;

/** Runs `fn` with {@link closes} kept for `text`, and puts back the one before. */
function withCloses<T>(text: string, fn: () => T): T {
  const outer = closes;
  closes = { text, byKind: new Map() };
  try { return fn(); } finally { closes = outer; }
}

function quotedAt(text: string, at: number): Quoted | null {
  const m = matchAt(OPENER, text, at);
  if (!m) return null;
  const depth = m[1].length;
  const quote = m[2];
  let body = at + m[0].length;
  const triple = depth === 0 && quote !== '`' && text.startsWith(quote + quote, body);
  const delimiter = triple ? quote.repeat(3) : quote;
  if (triple) body += 2;
  // A template literal is held to its line: in Markdown a lone backtick, or a ``` fence, would otherwise swallow the text after it. The search stops at the
  // first backtick and does not look for the line's end up front, which would read a long line again for every literal on it.
  const nextDelimiter = (from: number): number => {
    if (quote !== '`') return text.indexOf(delimiter, from);
    const i = skip(TEMPLATE_TEXT, text, from);
    return text[i] === '`' ? i : -1;
  };
  const slashesBefore = (i: number): number => {
    let slashes = 0;
    while (i - slashes > body && text[i - slashes - 1] === '\\') slashes++;
    return slashes;
  };
  // Unescaped inside a plain string; inside `\"…\"` the closing quote carries no more backslashes than the opening one did.
  const closesAt = (i: number): boolean => (depth === 0 ? slashesBefore(i) % 2 === 0 : slashesBefore(i) <= depth);
  const first = nextDelimiter(body);
  const kept = quote !== '`' && closes?.text === text ? closes.byKind : null;
  const key = depth + delimiter;
  const last = kept?.get(key);
  let close = -1;
  if (last && body >= last.from && (last.at === -1 || body <= last.at)) close = last.at;
  else {
    for (let i = first; i !== -1; i = nextDelimiter(i + 1)) if (closesAt(i)) { close = i; break; }
    kept?.set(key, { from: body, at: close });
  }
  if (close !== -1) return { kind: 'quoted', body, end: depth === 0 ? close : close - slashesBefore(close), next: close + delimiter.length, open: false };
  const end = quote === '`' ? lineEnd(text, body) : Math.max(lineEnd(text, body), first);
  return { kind: 'quoted', body, end, next: end, open: quote !== '`' };
}

/** An unquoted value at `at`, or null for one that is no value: a bare bracket or brace, an auth scheme, or a JSON literal under a quoted key. */
function wordAt(text: string, at: number, keyQuoted: boolean): Word | null {
  if ((text[at] === '[' && !text.startsWith(REDACTED, at)) || matchAt(AUTH_SCHEME, text, at)) return null;
  let end = skip(WORD, text, at);
  if (text[at] === '{' && holdsNoValue(text.slice(at, end))) return null;
  if (keyQuoted) while (end > at && ',}]'.includes(text[end - 1])) end--;
  if (end === at || (keyQuoted && isJsonLiteral(text.slice(at, end)))) return null;
  return { kind: 'word', body: at, end };
}

function isJsonLiteral(s: string): boolean {
  return s === 'true' || s === 'false' || s === 'null';
}

function isQuotedName(text: string, { body, end }: Quoted): boolean {
  const s = text.slice(body, end);
  return /^[A-Za-z0-9_-]+$/.test(s) && isSecretName(s);
}

/** The value that starts after a separator ending at `from`. `words`: whether an unquoted one counts here. */
function valueFrom(text: string, from: number, words: boolean, keyQuoted: boolean): Value | null {
  const sameLine = skip(BLANKS, text, from);
  const anyLine = skip(SPACES, text, sameLine);
  const quoted = quotedAt(text, anyLine);
  // A template literal is no quote to a shell or in prose, so the word it stands in runs on behind it.
  if (quoted && anyLine === sameLine) return { ...quoted, glued: words && text[quoted.next - 1] === '`' };
  // On a later line only a real string counts: not a Markdown fence, and not a secret name as the quoted key of a nested mapping.
  if (quoted && text[anyLine] !== '`' && !(matchAt(/[ \t]*[:=]/y, text, quoted.next) && isQuotedName(text, quoted))) return quoted;
  if (text[sameLine] === '[' && !text.startsWith(REDACTED, sameLine)) return { kind: 'list', at: sameLine, words, keyQuoted };
  return words ? wordAt(text, sameLine, keyQuoted) : null;
}

/** Whether only an indent, an `export` and an opening quote stand between the start of a line and the name at `at`. */
function startsLine(text: string, at: number, firstIsLineStart: boolean): boolean {
  let i = at;
  if (text[i - 1] === '"' || text[i - 1] === "'") i--;
  const back = () => { while (text[i - 1] === ' ' || text[i - 1] === '\t') i--; };
  back();
  if (i < at && text.startsWith('export', i - 6)) { i -= 6; back(); }
  return i <= 0 ? firstIsLineStart : text[i - 1] === '\n';
}

/** Whether the name at `start` is a flag, whole (`--password`) or as the last part of one ({@link FLAG_HEAD}). */
function isFlagAt(text: string, start: number): boolean {
  return /^--?[A-Za-z0-9]/.test(text.slice(start, start + 3))
    || (/[.:]/.test(text[start - 1] ?? '') && FLAG_HEAD.test(text.slice(Math.max(0, start - FLAG_HEAD_MAX), start)));
}

/** The value a secret name at `[start, nameEnd)` marks, or null. `quotedOnly` never reads an unquoted one, which can run to the end of the text. */
function valueOf(text: string, start: number, nameEnd: number, firstIsLineStart: boolean, quotedOnly = false): { value: Value; annotated: boolean } | null {
  const sep = matchAt(SEPARATOR, text, nameEnd);
  if (!sep) {
    const gap = isFlagAt(text, start) ? skip(FLAG_GAP, text, nameEnd) : nameEnd;
    if (gap === nameEnd) return null;
    const value = quotedAt(text, gap) ?? (quotedOnly || /[-|&;<>\\[{]/.test(text[gap] ?? '-') ? null : wordAt(text, gap, false));
    return value && { value, annotated: false };
  }
  const [whole, keyQuote, before, op] = sep;
  const from = nameEnd + whole.length;
  const tightBefore = before === '';
  const tightAfter = !/\s/.test(text[from] ?? ' ');
  // Where an unquoted value counts. A spaced `=` counts only at the start of a line: elsewhere it is code, and `const key = …` would be blanked.
  let words: boolean;
  if (op === ':' && keyQuote) words = true;
  else if (op === ':' && tightBefore) words = !tightAfter;
  else if (op[0] === '!') words = false;
  else if (op === '=>' || op === '==' || op === '===') words = tightBefore && tightAfter;
  else words = (op !== ':' && op !== ':=' && tightBefore && tightAfter) || startsLine(text, start, firstIsLineStart);
  const value = valueFrom(text, from, words && !quotedOnly, keyQuote !== undefined);
  return value && { value, annotated: op === ':' && !keyQuote && value.kind === 'word' };
}

/**
 * The quoted value right behind a value that ends in `NAME=` (`--secret DB_PASSWORD="v"`), and where that name starts, or null. Behind a name that is not
 * secret the quote may as well close the string around the word (`"X-Api-Key: YWJjZGU="`), so there it counts only with text straight after it. Behind a
 * quoted value (`'DB_PASSWORD='v'`) only a secret name counts, and `NAME: ` does too.
 */
function quotedBehind(text: string, { kind, body, end }: Word | Quoted): { quoted: Quoted; nameStart: number } | null {
  let from = end;
  while (from > body && text[from - 1] === '\\') from--;
  let sep = from - 1;
  if (kind === 'quoted' && text[sep] !== '=') {
    while (sep > body && /\s/.test(text[sep])) sep--;
    if (sep === from - 1 || text[sep] !== ':') return null;
  } else if (text[sep] !== '=') return null;
  let start = sep;
  while (start > body && /[A-Za-z0-9_-]/.test(text[start - 1])) start--;
  if (start === sep) return null;
  const quoted = quotedAt(text, from);
  if (!quoted) return null;
  const counts = isSecretName(text.slice(start, sep)) || (kind === 'word' && /[^\s"'`)\]},;:|&\\]/.test(text[quoted.body] ?? ' '));
  return counts ? { quoted, nameStart: start } : null;
}

/** Whether a secret name in `[from, to)` marks a value of its own. Only that slice is searched: {@link NAME} would run on to the next name, however far. */
function marksValue(text: string, from: number, to: number, firstIsLineStart: boolean): boolean {
  const run = text.slice(from, to);
  for (let m = matchAt(NAME, run, 0); m; m = matchAt(NAME, run, m.index + m[0].length)) {
    const start = from + m.index;
    if (isSecretName(m[0]) && valueOf(text, start, start + m[0].length, firstIsLineStart)) return true;
  }
  return false;
}

/**
 * Walk `text` once and report the span of every secret value, quotes excluded, in order. Returns where the first name whose quoted value never closes
 * starts, or -1. To stay linear, a step resumes past what it read, or reads no further than the word, line or closing quote it was asked about; a search that
 * may run on to the end of the text must not be started again for each word, quote or bracket.
 */
function walkSecrets(text: string, firstIsLineStart: boolean, onSpan: (start: number, end: number) => void): number {
  if (closes?.text !== text) return withCloses(text, () => walkSecrets(text, firstIsLineStart, onSpan));
  let openAt = -1;
  let commentEnd = -1;
  /** The end of the line at `at`, read once per line: one long line can open a list and a comment many times. The walk only moves forward. */
  const endOfComment = (at: number): number => (commentEnd < at ? (commentEnd = lineEnd(text, at)) : commentEnd);
  const report = (start: number, end: number) => { if (end > start) onSpan(start, end); };
  /** Reports one value, and what stands behind a word that turns out to be a name itself; returns where to go on. */
  const take = (first: Value, firstName: number): number => {
    let value = first;
    let nameStart = firstName;
    for (;;) {
      if (value.kind === 'list') {
        const after = takeList(value, nameStart);
        if (typeof after === 'number') return after;
        value = after;
        continue;
      }
      if (value.kind === 'quoted') {
        if (text.slice(value.body, value.end) !== REDACTED) report(value.body, value.end);
        if (value.open && openAt === -1) openAt = nameStart;
        const nested = value.open ? null : quotedBehind(text, value);
        if (nested) { value = nested.quoted; nameStart = nested.nameStart; continue; }
        const wordEnd = value.glued ? skip(WORD, text, value.next) : value.next;
        if (holdsNoValue(text.slice(value.next, wordEnd))) return value.next;
        value = { kind: 'word', body: value.next, end: wordEnd };
        continue;
      }
      const glued = quotedBehind(text, value);
      // The backslashes of an escaped quote belong to the quote, not to the word.
      const end = glued ? text.lastIndexOf('=', value.end) + 1 : value.end;
      // Behind an earlier `[redacted]` only real text counts, so a scrubbed text scrubs to itself.
      const from = text.startsWith(REDACTED, value.body) ? value.body + REDACTED.length : value.body;
      if (from === value.body || /\w/.test(text.slice(from, end))) report(from, end);
      const behind = glued?.quoted ?? (text[end - 1] === ':' ? valueFrom(text, end, true, false) : null);
      if (!behind) return end;
      if (glued) nameStart = glued.nameStart;
      value = behind;
    }
  };
  /**
   * The strings and words of a list, nested lists included. Whatever is passed over without a report must not hide a name that marks a value, so the walk
   * stops, and the main one goes on, at an object, at a word or comment with such a name in it, and at a bare word past the first line of an unquoted
   * key's list, which is more likely prose after a stray `[`. Returns where to go on, or a word glued to the end of the list for `take` to go on with:
   * calling it from here would recurse once per list.
   */
  const takeList = ({ at, words, keyQuoted }: List, nameStart: number): number | Word => {
    let depth = 0;
    let onFirstLine = true;
    let i = at;
    /** The list ends at `i`: an unquoted value runs on to the next blank, so what is glued to the bracket or brace goes as well. */
    const finish = (): number | Word => {
      if (!words || !(keyQuoted || onFirstLine)) return i;
      const end = skip(WORD, text, i);
      return holdsNoValue(text.slice(i, end)) ? i : { kind: 'word', body: i, end };
    };
    while (i < text.length) {
      const c = text[i];
      if (c === '{' || c === '}') return finish();
      if (c === ']') { i++; if (--depth === 0) return finish(); continue; }
      if (c === '[' && !text.startsWith(REDACTED, i)) { depth++; i++; continue; }
      if (c === '[') { i += REDACTED.length; continue; }
      if (c === ',' || /\s/.test(c)) { if (c === '\n') onFirstLine = false; i++; continue; }
      const quoted = quotedAt(text, i);
      if (quoted) { i = take(quoted, nameStart); continue; }
      let end = skip(ARRAY_WORD, text, i);
      if (words && (keyQuoted || onFirstLine)) {
        if (!(keyQuoted && isJsonLiteral(text.slice(i, end)))) report(i, end);
      } else {
        const comment = c === '#' || text.startsWith('//', i);
        if (comment) end = endOfComment(i);
        if ((!comment && !onFirstLine) || marksValue(text, i, end, firstIsLineStart)) return i;
      }
      i = end;
    }
    return i;
  };

  let pos = 0;
  for (let m = matchAt(NAME, text, pos); m; m = matchAt(NAME, text, pos)) {
    pos = m.index + m[0].length;
    if (!isSecretName(m[0])) continue;
    const found = valueOf(text, m.index, pos, firstIsLineStart);
    if (!found) continue;
    pos = take(found.value, m.index);
    // What read as the value may be a type (`TOKEN: str = "v"`), so the value behind it goes as well.
    if (!found.annotated || text[pos - 1] === ':') continue;
    const rest = matchAt(ANNOTATION_REST, text, pos);
    const behind = rest && valueFrom(text, pos + rest[0].length, true, false);
    if (behind) pos = take(behind, m.index);
  }
  return openAt;
}

/* ------------------------------------------------------------- free text */

const BEARER = /\b(Bearer|Basic)(\s+)(?!\[redacted\])[^\s"')]+/gi;
/** A private key block, named or not. Without its END line, everything to the end of the text. */
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
/**
 * Any `scheme://…` — http(s), but also `postgresql://user:pw@…`, `redis://:pw@…`, `ws://…` connection strings. Anchored at the first letter of a scheme-char
 * run, the same place the unanchored match began (`1https://…` still matches from `h`), so a long run is scanned once, not once per position (#628).
 * It stops at a character that usually closes something around the URL; {@link redactUrlAt} decides whether the URL ends there.
 */
const URL_IN_TEXT = /(?=[A-Za-z])(?<![A-Za-z][0-9+.-]*)[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>)]+/g;
/** What {@link URL_IN_TEXT} takes of a URL behind its `scheme://`. */
const URL_REST = /[^\s"'<>)]*/y;
const NEXT_SPACE = /\s/g;
/** What closes the quote or bracket a URL stands right behind. */
const URL_CLOSERS: Record<string, string> = { '"': '"', "'": "'", '`': '`', '<': '>', '(': ')' };
const TOKEN_RUN = /[A-Za-z0-9_.-]+/g;
const KNOWN_PREFIXES = ['sk-', 'ghp_', 'gho_', 'ghs_', 'ghu_', 'ghr_', 'github_pat_', 'glpat-', 'xoxb-', 'xoxp-', 'AKIA', 'ASIA'];

/** A whole token shaped like a raw credential: ≥ 32 chars with a letter and a digit, or a known vendor prefix plus ≥ 10 chars. */
function isRawCredential(tok: string): boolean {
  if (!/^[A-Za-z0-9_.-]+$/.test(tok)) return false;
  if (KNOWN_PREFIXES.some(pre => tok.startsWith(pre) && tok.length - pre.length >= 10)) return true;
  return tok.length >= 32 && /[A-Za-z]/.test(tok) && /[0-9]/.test(tok);
}

/** A stretch of a text that is not shown: `[start, end)`. */
interface Span { start: number; end: number }

/**
 * What the non-URL rules hide of `s`, in order: Bearer/Basic values, secret-named values, raw credentials. `firstIsLineStart`: whether `s` begins at the start
 * of a line. `inPath` is for a segment of a URL's path, where 20 letters and digits with one of each are a credential already.
 */
function secretSpans(s: string, firstIsLineStart: boolean, inPath = false): Span[] {
  const bearer: Span[] = [];
  const text = s.replace(BEARER, (m: string, scheme: string, ws: string, at: number) => {
    bearer.push({ start: at + scheme.length + ws.length, end: at + m.length });
    return `${scheme}${ws}${REDACTED}`;
  });
  // The walk reads the text with the Bearer values replaced. It reports from left to right, so one pass over `bearer` turns its positions back into those
  // of `s`.
  let k = 0;
  let shift = 0;
  const inSource = (at: number, edge: keyof Span): number => {
    for (; k < bearer.length && bearer[k].start - shift + REDACTED.length <= at; k++) shift += bearer[k].end - bearer[k].start - REDACTED.length;
    return k < bearer.length && at > bearer[k].start - shift ? bearer[k][edge] : at + shift;
  };
  const named: Span[] = [];
  walkSecrets(text, firstIsLineStart, (start, end) => { named.push({ start: inSource(start, 'start'), end: inSource(end, 'end') }); });

  const spans: Span[] = [];
  let last = 0;
  const credentials = (to: number) => {
    for (const run of s.slice(last, to).matchAll(TOKEN_RUN)) {
      const start = last + run.index;
      if (isRawCredential(run[0])) spans.push({ start, end: start + run[0].length });
      else if (inPath) {
        for (const part of run[0].matchAll(/[A-Za-z0-9]{20,}/g)) {
          if (/[A-Za-z]/.test(part[0]) && /[0-9]/.test(part[0])) spans.push({ start: start + part.index, end: start + part.index + part[0].length });
        }
      }
    }
  };
  for (const span of [...bearer, ...named].sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (span.start < last) {
      const before = spans[spans.length - 1];
      before.end = last = Math.max(before.end, span.end);
      continue;
    }
    credentials(span.start);
    spans.push({ ...span });
    last = span.end;
  }
  credentials(s.length);
  return spans;
}

/** `text` from `from` to `to`, each of `spans` (in order) shown as `[redacted]`. */
function hide(text: string, spans: Span[], from = 0, to = text.length): string {
  let out = '';
  let last = from;
  for (const { start, end } of spans) {
    out += text.slice(last, Math.max(last, start)) + REDACTED;
    last = Math.min(end, to);
  }
  return out + text.slice(last, to);
}

/**
 * Free text with secret-shaped values replaced by `[redacted]` and everything else untouched, so a command still reads as itself. Heuristic: a secret with
 * no secret-ish name, under 32 chars and outside a URL (`--k abc`) passes through. The other known gaps:
 * - under a secret name: a YAML list item or block scalar, an unquoted value on the line below the name, the words after the first in an unquoted value
 *   (`password: correct horse`), what follows a URL inside a quoted value, and an unquoted item past the first line of an unquoted key's list;
 * - in a URL's path: a secret with no digit, or with no run of 20 letters and digits (a `-` or `_` ends a run) and no secret name in its own segment
 *   (`/key/abc`), and a private topic or page name (`https://ntfy.sh/<topic>`);
 * - a URL without its scheme, which is plain text here, and the part of a URL's password behind a space, or behind the character that closes the quote or
 *   bracket right in front of the URL.
 * Settings-shaped JSON has one more ({@link redactNamed}).
 */
export function scrubSecretText(s: string): string {
  const text = s.replace(PRIVATE_KEY, REDACTED);
  // A URL gets only the URL rules and the text between two only the plain ones, so a query value is never redacted twice. Both are read off the text before any
  // URL takes what is glued behind it: a secret name in there still marks its value, and a cut inside a secret goes on to that secret's end (#941).
  const urls: Span[] = [];
  const secrets: Span[] = [];
  let last = 0;
  const plainUpTo = (to: number) => {
    for (const { start, end } of secretSpans(text.slice(last, to), last === 0)) secrets.push({ start: last + start, end: last + end });
  };
  for (const m of text.matchAll(URL_IN_TEXT)) {
    plainUpTo(m.index);
    last = m.index + m[0].length;
    urls.push({ start: m.index, end: last });
  }
  plainUpTo(text.length);

  const limitAt = urlLimits(text);
  let out = '';
  /** Everything before it is shown or dropped. */
  let pos = 0;
  let nextSecret = 0;
  const showUpTo = (to: number) => {
    for (; nextSecret < secrets.length && secrets[nextSecret].start < to; nextSecret++) {
      const { start, end } = secrets[nextSecret];
      if (start >= pos) out += text.slice(pos, start) + REDACTED;
      pos = Math.max(pos, end);
    }
    if (to > pos) {
      out += text.slice(pos, to);
      pos = to;
    }
  };
  for (const [i, url] of urls.entries()) {
    showUpTo(url.start);
    if (url.start < pos) {
      // Glued behind an earlier URL and dropped with it.
      pos = Math.max(pos, url.end);
      continue;
    }
    /** What is hidden in `[from, to)`, a URL in there included: its own values are redacted when it stands alone. */
    const hiddenIn = (from: number, to: number): Span[] => {
      const found: Span[] = [];
      for (const [list, first] of [[secrets, nextSecret], [urls, i + 1]] as const) {
        for (let n = first; n < list.length && list[n].start < to; n++) if (list[n].end > from) found.push(list[n]);
      }
      return found.sort((a, b) => a.start - b.start);
    };
    const { shown, end } = redactUrlAt(text, url.start, url.end, limitAt(url.start, url.end), hiddenIn);
    out += shown;
    pos = end;
  }
  showUpTo(text.length);
  return out;
}

/** How far a URL in text can reach (`end`), and the last `@` between where its pattern stopped and there, or -1. */
interface UrlLimit { end: number; at: number }

/**
 * The {@link UrlLimit} of each URL of `text`, asked for from left to right: the next whitespace, or before it the closer of the quote or bracket right in front
 * of the scheme. What a search found is kept until the walk is past it, so text with no whitespace is not searched to its end again for every URL.
 */
function urlLimits(text: string): (start: number, stop: number) => UrlLimit {
  const found = new Map<string, number>();
  const next = (what: string, from: number, search: () => number): number => {
    let i = found.get(what) ?? -1;
    if (i < from) {
      i = search();
      if (i === -1) i = text.length;
      found.set(what, i);
    }
    return i;
  };
  const lastAt = new Map<string, UrlLimit>();
  return (start, stop) => {
    const closer = URL_CLOSERS[text[start - 1]] ?? '';
    const space = next('', stop, () => matchAt(NEXT_SPACE, text, stop)?.index ?? -1);
    const end = closer ? Math.min(space, next(closer, stop, () => text.indexOf(closer, stop))) : space;
    // Kept per closer: the ends of one kind only move forward, so each stretch of text is searched once per kind.
    let limit = lastAt.get(closer);
    if (limit?.end !== end) {
      let at = end - 1;
      while (at >= stop && text[at] !== '@') at--;
      limit = { end, at: at < stop ? -1 : at };
      lastAt.set(closer, limit);
    }
    return limit.at < stop ? { end, at: -1 } : limit;
  };
}

/** Where the brackets, quotes and punctuation at the very end of `[from, end)` start. */
function closingRun(text: string, from: number, end: number): number {
  let i = end;
  while (i > from && ')]}>"\'`.,;:!?'.includes(text[i - 1])) i--;
  return i;
}

/**
 * The URL at `start`, whose pattern stopped at `stop`, as it may be shown, and where the text behind it goes on. A password or a value may hold the closing
 * character the pattern stops at, so what is glued behind it counts as userinfo when an `@` follows, and as part of the value when something was
 * redacted; the brackets, quotes and punctuation at its very end stay. Otherwise the URL ends where the pattern did (#941).
 */
function redactUrlAt(
  text: string, start: number, stop: number, { end, at }: UrlLimit, hiddenIn: (from: number, to: number) => Span[]
): { shown: string; end: number } {
  const url = text.slice(start, stop);
  const authority = url.indexOf('://') + 3;
  let shown = redactUrl(url);
  let from = stop;
  if (at !== -1 && !/[/?#]/.test(url.slice(authority))) {
    // A backtick can end the surroundings, but not the pattern.
    from = Math.min(skip(URL_REST, text, at + 1), end);
    // The `@` may stand in a secret of its own (`https://h.com","password":"p@ss"`), so what is hidden behind it stays hidden.
    const host = redactUrl(url.slice(0, authority) + hide(text, hiddenIn(at + 1, from), at + 1, from));
    shown = host === REDACTED ? REDACTED : `${url.slice(0, authority)}${REDACTED}@${host.slice(host.indexOf('://') + 3)}`;
  } else if (shown === url) {
    // Cut right behind a separator, the value is all in what follows: `?)secret`, `/token=)secret`.
    if (!/[?#=]$/.test(url) || closingRun(text, stop, end) === stop) return { shown, end: stop };
    shown += REDACTED;
  }
  return { shown, end: closingRun(text, from, end) };
}

/**
 * A capped body cut back to before a secret-named quoted value the cap left open: with its closing quote gone the scrubber can only guess where the value
 * ends, so `DB_PASSWORD="correct horse ` or a key's base64 lines could be served in clear (#628). A non-secret name's open quote is kept.
 */
export function cutOpenSecretQuote(head: string): string {
  // The walk and the second pass below read the same quotes, so they share one record of where each search for a close ended.
  if (closes?.text !== head) return withCloses(head, () => cutOpenSecretQuote(head));
  let cut = walkSecrets(head, true, () => {});
  // Every name once more on its own: a stray quote earlier in the text can make the walk step over the name whose value is open.
  for (const m of head.matchAll(NAME)) {
    if (cut !== -1 && m.index >= cut) break;
    if (!isSecretName(m[0])) continue;
    const value = valueOf(head, m.index, m.index + m[0].length, true, true)?.value;
    if (value?.kind === 'quoted' && value.open) cut = m.index;
  }
  return cut === -1 ? head : head.slice(0, cut);
}

/**
 * One segment of a URL's path by the plain-text rules, each run between `:`, `=`, `;` or `@` judged by itself, and by a shorter limit ({@link secretSpans}): a
 * Slack webhook's secret has 24 letters and digits, where in prose as many may be an id. No list of webhook hosts: it would know only the providers somebody
 * thought of. The rules read the segment percent-decoded, escape by escape, so one that is not valid UTF-8 cannot keep the others from being read. What is
 * shown keeps its spelling.
 */
function redactSegment(seg: string): string {
  if (!seg.includes('%')) return hide(seg, secretSpans(seg, false, true));
  let text = '';
  /** Where each character of `text` stands in `seg`. */
  const source: number[] = [];
  for (const m of seg.matchAll(/%([0-9A-Fa-f]{2})|[^]/g)) {
    const code = m[1] ? parseInt(m[1], 16) : -1;
    source.push(m.index);
    // No rule asks which character beyond ASCII it is, so each byte of one stands for itself.
    text += code === -1 ? m[0] : code < 0x80 ? String.fromCharCode(code) : '\uFFFD';
  }
  source.push(seg.length);
  return hide(seg, secretSpans(text, false, true).map(({ start, end }) => ({ start: source[start], end: source[end] })));
}

/**
 * A URL keeping scheme, host, port and ordinary path segments; userinfo, credentials in a path segment ({@link redactSegment}) and every query value become
 * `[redacted]`, and a fragment is dropped. Returned byte-identical when none of those is present; unparseable → `[redacted]` (fails closed).
 */
export function redactUrl(u: string): string {
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    return REDACTED;
  }
  const segments = parsed.pathname.split('/');
  const redactedSegments = segments.map(redactSegment);
  const pathChanged = redactedSegments.some((seg, i) => seg !== segments[i]);
  const hasUserinfo = parsed.username !== '' || parsed.password !== '';
  if (!pathChanged && !hasUserinfo && !parsed.search && !parsed.hash) return u;
  const query = parsed.search
    .slice(1)
    .split('&')
    .filter(Boolean)
    .map(pair => (pair.includes('=') ? `${pair.slice(0, pair.indexOf('='))}=${REDACTED}` : REDACTED))
    .join('&');
  return `${parsed.protocol}//${hasUserinfo ? `${REDACTED}@` : ''}${parsed.host}${redactedSegments.join('/')}${query ? `?${query}` : ''}`;
}

/**
 * MCP/CLI args: a secret-named flag with no `=` (`--api-key`, `-token`, `--db.password`) redacts the next arg whole, then every arg goes through {@link scrubSecretText}.
 * The next arg is hidden also when it looks like a flag, since a value may start with `-`; when it is itself a secret-named flag, the one after it goes too,
 * because nothing says which of the two took the value (`--oauth --token v`, #1009).
 */
export function redactArgs(args: string[]): string[] {
  let redactNext = false;
  return args.map(arg => {
    const hidden = redactNext;
    redactNext = /^-[^\s=]+$/.test(arg) && isSecretName(arg);
    return hidden ? REDACTED : scrubSecretText(arg);
  });
}

/* -------------------------------------------------- settings-shaped JSON */

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** One `mcpServers` entry: `args` through {@link redactArgs}, `url` through {@link redactUrl}, every other key as {@link redactEntry} has it. */
function redactMcpServer(server: unknown): unknown {
  if (!isObject(server)) return redactSettings(server);
  return Object.fromEntries(Object.entries(server).map(([k, val]) => {
    if (k === 'args' && Array.isArray(val)) return [k, redactArgsMixed(val)];
    if (k === 'url' && typeof val === 'string') return [k, val ? redactUrl(val) : val];
    return [k, redactEntry(k, val)];
  }));
}

/** A map of servers by name, or the array of paths and such maps that a plugin manifest may hold instead (#955). */
function redactMcpServers(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(v => (isObject(v) ? redactMcpServers(v) : redactSettings(v)));
  return isObject(val) ? Object.fromEntries(Object.entries(val).map(([name, s]) => [name, redactMcpServer(s)])) : redactSettings(val);
}

/**
 * An entry with a `command` or `url` outside `mcpServers`, as in a flat plugin file or a hook handler (#955): its `args` and `url` are redacted as a
 * server's; else `val`. A `url` that does not parse and has no query stays for {@link scrubSecretText}: a manifest's `repository` may hold
 * `git@github.com:x/y.git`.
 */
function redactServerFields<T>(val: T): T {
  if (!isObject(val) || (typeof val.command !== 'string' && typeof val.url !== 'string')) return val;
  return {
    ...val,
    ...(Array.isArray(val.args) ? { args: redactArgsMixed(val.args) } : {}),
    ...(typeof val.url === 'string' && (URL.canParse(val.url) || val.url.includes('?')) ? { url: redactUrl(val.url) } : {})
  };
}

/** One object entry's value, decided by its key. */
function redactEntry(k: string, val: unknown): unknown {
  if (REDACTED_KEYS.has(k)) return isObject(val) ? Object.fromEntries(Object.keys(val).map(name => [name, REDACTED])) : REDACTED;
  if (k === 'mcpServers') return redactMcpServers(val);
  return isSecretName(k) ? redactNamed(redactServerFields(val)) : redactSettings(val);
}

/**
 * The value of a secret-named key. What goes: a string or number, those in a list (or a list in it), and an object's direct ones. An empty string, a boolean
 * and null stay. An object inside a list, and an object or list inside an object, is walked as if the secret name were not there: its own keys decide, so
 * `hooks.SessionStart` keeps its commands, and `{"credentials": {"github": {"value": "v"}}}` and `{"tokens": [{"value": "v"}]}` keep `v`, a known gap.
 */
function redactNamed(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(v => (isObject(v) ? redactSettings(v) : redactNamed(v)));
  if (isObject(val)) return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, typeof v === 'object' ? redactEntry(k, v) : redactNamed(v)]));
  return (typeof val === 'string' && val !== '') || typeof val === 'number' ? REDACTED : val;
}

/** A file's raw `args`: the strings go through {@link redactArgs} as one sequence (flag/value pairs intact), anything else is walked. */
function redactArgsMixed(val: unknown[]): unknown[] {
  const strings = redactArgs(val.filter((a): a is string => typeof a === 'string'));
  let i = 0;
  return val.map(a => (typeof a === 'string' ? strings[i++] : redactSettings(a)));
}

/**
 * Copy of a parsed settings file or plugin manifest with every secret-shaped value replaced, at any depth: `env`, `headers` and `apiKeyHelper` values whole
 * (an object keeps its key names so the file still reads as itself), `args`/`url` of an `mcpServers` entry, or of any entry shaped like one, through the arg
 * and URL redactors, the direct values of any other secret-named key by {@link redactNamed}, and every other string through {@link scrubSecretText}.
 * Object keys are never altered.
 */
export function redactSettings(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redactSettings);
  if (typeof v === 'string') return scrubSecretText(v);
  if (!isObject(v)) return v;
  return Object.fromEntries(Object.entries(redactServerFields(v)).map(([k, val]) => [k, redactEntry(k, val)]));
}

