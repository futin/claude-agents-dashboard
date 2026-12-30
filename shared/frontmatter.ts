/**
 * frontmatter.ts — tolerant YAML-frontmatter subset parser (zero deps).
 *
 * Handles what SKILL.md / agent .md files use in practice: top-level `key: value` pairs; plain and quoted values, each of which may go on over
 * indented lines or start on the line after its key; the escapes inside quotes; and folded (`>`) / literal (`|`) block scalars with any indent digit
 * or chomping sign. Nested maps and lists are skipped silently. Fails open: a missing or unclosed fence yields `{ data: {}, body: <whole text> }`, and
 * a quoted value that is not valid is read as a plain one — never throws.
 */

export interface Frontmatter {
  data: Record<string, string>;
  body: string;
}

const KEY_RE = /^([A-Za-z0-9_-]+):\s*(.*)$/;

/** A block scalar's header: `>` or `|`, an indent digit and a chomping sign in either order, then an optional comment. */
const BLOCK_RE = /^[>|](?:[1-9][+-]?|[+-][1-9]?)?(?:\s+#.*)?$/;

/** The first line of a nested list or map, as opposed to a value that starts on the line after its key. */
const NESTED_RE = /^(?:-|[A-Za-z0-9_-]+:)(?:\s|$)/;

/**
 * Strip one pair of matching single/double quotes: the one body, which `routine-file.ts` re-exports. It decodes no escapes: the routine form writes its
 * values raw between quotes, so a decode here would change a job's `cwd` on the next save. `parseFrontmatter` decodes with `quotedValue`.
 */
export function unquote(v: string): string {
  if (v.length >= 2 && ((v[0] === '"' && v[v.length - 1] === '"') || (v[0] === "'" && v[v.length - 1] === "'"))) {
    return v.slice(1, -1);
  }
  return v;
}

/** Index of the quote that closes the one `s` starts with, or -1: `\"` does not close double quotes, `''` does not close single ones. */
function closingQuote(s: string): number {
  const q = s[0];
  for (let i = 1; i < s.length; i++) {
    if (q === '"' && s[i] === '\\') i++;
    else if (s[i] === q) {
      if (q === '"' || s[i + 1] !== q) return i;
      i++;
    }
  }
  return -1;
}

const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', n: '\n', t: '\t', r: '\r' };

/** The decoded text of a quoted value, or null when `s` is not one: no opening or closing quote, or more than a comment after the closing one. */
function quotedValue(s: string): string | null {
  if (s[0] !== '"' && s[0] !== "'") return null;
  const close = closingQuote(s);
  if (close === -1 || !/^(?:\s+#|\s*$)/.test(s.slice(close + 1))) return null;
  const inner = s.slice(1, close);
  if (s[0] === "'") return inner.replace(/''/g, "'");
  return inner.replace(/\\(?:x([0-9A-Fa-f]{2})|u([0-9A-Fa-f]{4})|([^]))/g, (pair: string, x?: string, u?: string, c?: string) =>
    c === undefined ? String.fromCharCode(parseInt((x ?? u)!, 16)) : ESCAPES[c] ?? pair);
}

/** The value that starts with `first` and goes on over `rest`, its indented lines, trimmed and with the blank ones dropped. */
function readScalar(first: string, rest: string[]): string {
  if (BLOCK_RE.test(first)) return rest.join(first[0] === '>' ? ' ' : '\n');
  return quotedValue([first, ...rest].join(' ')) ?? [unquote(first), ...rest].join(' ');
}

export function parseFrontmatter(text: string): Frontmatter {
  const src = String(text ?? '').replace(/^﻿/, '');
  const none: Frontmatter = { data: {}, body: src };

  const lines = src.split(/\r?\n/);
  if (lines[0] !== '---') return none;

  const end = lines.indexOf('---', 1);
  if (end === -1) return none;

  const data: Record<string, string> = {};
  let i = 1;
  while (i < end) {
    const m = lines[i].match(KEY_RE);
    if (!m) { i++; continue; }
    const key = m[1];
    const raw = m[2].trim();
    const below: string[] = [];
    for (i++; i < end && (lines[i].trim() === '' || /^\s/.test(lines[i])); i++) {
      if (lines[i].trim() !== '') below.push(lines[i].trim());
    }
    if (raw !== '') { data[key] = readScalar(raw, below); continue; }
    // Nothing beside the key: the lines below are its value unless they open a nested map or list. A comment above them is neither.
    while (below[0]?.startsWith('#')) below.shift();
    if (below.length > 0 && !NESTED_RE.test(below[0])) data[key] = readScalar(below[0], below.slice(1));
  }

  return { data, body: lines.slice(end + 1).join('\n') };
}

/**
 * Length of the value in `s` (the text after `key:` with its leading blanks dropped): a quoted value runs to its closing quote, an unquoted one stops
 * before a ` #` comment, and trailing blanks are never part of it. Shared by `writeFrontmatterLine` and the routine-file parser so both read one
 * value the same way. `parseFrontmatter` above does not use it: there a ` #` in an unquoted value is text, because a description may say `fix #12`.
 */
export function scalarEnd(s: string): number {
  const q = s[0];
  if (q === '"' || q === "'") {
    const close = s.indexOf(q, 1);
    if (close !== -1 && (/^\s*(#.*)?$/.test(s.slice(close + 1)))) return close + 1;
  }
  let end = s.length;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '#' && (i === 0 || /\s/.test(s[i - 1]))) { end = i; break; }
  }
  return s.slice(0, end).trimEnd().length;
}

/** A routine-style frontmatter block, found the one way every reader and writer of a job file finds it. */
export interface FrontmatterFence {
  /** The text split on `\n`; each line keeps its `\r`, so a caller that writes back preserves the file's bytes. */
  lines: string[];
  /** Index of the closing `---` line, or -1 when the block opens but never closes. */
  close: number;
  /** The file's line ending, read off the opening fence. */
  nl: '\n' | '\r\n';
}

const stripCr = (l: string): string => l.replace(/\r$/, '');

/** The frontmatter fence of `text`: null unless line 0, less one leading BOM and a trailing `\r`, is exactly `---`. */
export function frontmatterFence(text: string): FrontmatterFence | null {
  const lines = text.split('\n');
  if (stripCr(lines[0]).replace(/^\uFEFF/, '') !== '---') return null;
  const close = lines.findIndex((l, i) => i >= 1 && stripCr(l) === '---');
  return { lines, close, nl: lines[0].endsWith('\r') ? '\r\n' : '\n' };
}

/**
 * Index of the first top-level `key:` line inside the fence — no leading whitespace, no space before the colon, which is how the routine parser reads a
 * key — or -1 when there is none or the fence never closes.
 */
export function frontmatterKeyIndex(fence: FrontmatterFence, key: string): number {
  const prefix = `${key}:`;
  for (let i = 1; i < fence.close; i++) if (fence.lines[i].startsWith(prefix)) return i;
  return -1;
}

/**
 * Set `key: value` in the frontmatter, touching nothing else: an existing top-level line has only its value replaced (spacing and a trailing comment
 * stay), an absent key is inserted after `afterKey`'s line or, failing that, just before the closing fence. Text without a closed frontmatter block is
 * returned unchanged. The edited line keeps the file's own line ending.
 */
export function writeFrontmatterLine(text: string, key: string, value: string, afterKey?: string): string {
  const fence = frontmatterFence(text);
  if (!fence || fence.close === -1) return text;
  const { lines } = fence;

  const at = frontmatterKeyIndex(fence, key);
  if (at !== -1) {
    const cr = lines[at].endsWith('\r') ? '\r' : '';
    const line = lines[at].slice(0, lines[at].length - cr.length);
    const head = line.slice(0, key.length + 1);
    const rest = line.slice(head.length);
    const body = rest.trimStart();
    const pad = rest.slice(0, rest.length - body.length);
    const end = scalarEnd(body);
    // An empty value may still be followed by a comment; keep it a space away from the new value.
    lines[at] = end === 0
      ? `${head}${pad || ' '}${value}${body ? ' ' + body : ''}${cr}`
      : `${head}${pad}${value}${body.slice(end)}${cr}`;
    return lines.join('\n');
  }

  const cr = fence.nl === '\r\n' ? '\r' : '';
  const after = afterKey === undefined ? -1 : frontmatterKeyIndex(fence, afterKey);
  lines.splice(after === -1 ? fence.close : after + 1, 0, `${key}: ${value}${cr}`);
  return lines.join('\n');
}
