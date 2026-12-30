/**
 * markdown.ts — a tiny markdown subset parser for chat-drawer message text.
 *
 * Transcript text is markdown, so rendering it raw shows table pipes and
 * asterisks. This parses the subset Claude Code output actually uses — headings,
 * bold, italic, inline code, fenced code, GFM tables, bullet/numbered lists,
 * blockquotes, rules, links — into a small block/inline tree the renderer turns
 * into React elements. Anything it doesn't recognise stays literal text, so the
 * worst case is what we had before.
 *
 * Pure and unit-tested (`test/chat/markdown.test.ts`). Zero deps, and no HTML string
 * ever reaches the DOM (no `dangerouslySetInnerHTML`), so transcript content
 * can't inject markup.
 *
 * Deliberate omissions: `_underscore_` emphasis (transcripts are full of
 * snake_case and `__init__`, where it would fire on identifiers), nested
 * blockquotes, reference links, link titles (`[x](url "title")`), `<…>` link targets, inline HTML, footnotes.
 */

import { closesFence, codeSpanEnd, maskCodeSpans, openFence } from '../../../shared/markdown-fence';

export type Align = 'l' | 'c' | 'r';

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'strong'; kids: Inline[] }
  | { t: 'em'; kids: Inline[] }
  | { t: 'link'; kids: Inline[]; href: string }
  /** `[label](repo/relative/path)` — nothing the dashboard can navigate to, so
   *  it renders as the label with the target on hover instead of a dead link. */
  | { t: 'path'; kids: Inline[]; target: string };

export interface ListItem {
  /** Nesting level, 2 spaces per level. */
  depth: number;
  spans: Inline[];
  /** Numbered (`1.`, `2)`) rather than a bullet. A list block holds both kinds once nested. */
  ordered: boolean;
  /** The number written on an ordered item; null for a bullet. */
  n: number | null;
}

/** One list of a nested list tree (`listTree`): an ordered list numbers on from `start` (CommonMark), a bullet list has none. */
export interface ListNode {
  ordered: boolean;
  start: number | null;
  items: { spans: Inline[]; children: ListNode[] }[];
}

export type Block =
  | { t: 'p'; spans: Inline[] }
  | { t: 'h'; level: number; spans: Inline[] }
  | { t: 'code'; lang: string; text: string }
  | { t: 'list'; ordered: boolean; items: ListItem[] }
  | { t: 'quote'; spans: Inline[] }
  | { t: 'table'; head: Inline[][]; align: (Align | null)[]; rows: Inline[][][] }
  | { t: 'hr' };

/* ------------------------------------------------------------ inline */

/** What a code span is filled with in the masked copy: no mark of any kind, and no whitespace, so it counts as text for the flanking rules. */
const MASK = '_';

// Tried at one position of the masked copy, `**` before `*`. Emphasis runs may not start or end on whitespace (CommonMark flanking), so arithmetic like
// `2 * 3 * 4` stays literal.
const STRONG_RE = /\*\*([^\s](?:[\s\S]*?[^\s])?)\*\*/y;
const EM_RE = /\*([^\s*](?:[^*\n]*[^\s*])?)\*/y;

/** Only linkify schemes that can't execute script. */
function safeHref(href: string): string | null {
  return /^(https?:\/\/|mailto:|#)/i.test(href) ? href : null;
}

/** The closer of each `open` in `mask` that has one, by index, in the order they close. Nothing pairs across a character of `src` that `stop` matches. */
function brackets(src: string, mask: string, open: string, close: string, stop: RegExp): Map<number, number> {
  const pairs = new Map<number, number>();
  let stack: number[] = [];
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] === open) stack.push(i);
    else if (mask[i] === close) {
      const at = stack.pop();
      if (at !== undefined) pairs.set(at, i);
    } else if (stop.test(src[i])) stack = [];
  }
  return pairs;
}

interface LinkSpan { labelEnd: number; end: number }

/** Every `[label](target)` by the index of its `[`: balanced brackets in the label, balanced parentheses and no whitespace in the target. */
function linkSpans(src: string, mask: string): Map<number, LinkSpan> {
  const links = new Map<number, LinkSpan>();
  if (!mask.includes('](')) return links;
  const targets = brackets(src, mask, '(', ')', /\s/);
  let innermost = -1;
  for (const [at, labelEnd] of brackets(src, mask, '[', ']', /\n/)) {
    const close = targets.get(labelEnd + 1);
    if (close === undefined || close === labelEnd + 2) continue;
    if (!src.slice(at + 1, labelEnd).trim()) continue; // no label to show → leave it literal
    // Labels come in the order they close, so a link found earlier that opens later is inside this label, and the inner link wins.
    if (innermost > at) continue;
    innermost = at;
    links.set(at, { labelEnd, end: close + 1 });
  }
  return links;
}

/** The text of a whole code span. Per CommonMark, one space at both ends is padding, unless the span is nothing but spaces. */
function codeText(span: string): string {
  const run = /^`+/.exec(span)![0].length;
  const v = span.slice(run, -run);
  return v.startsWith(' ') && v.endsWith(' ') && /[^ ]/.test(v) ? v.slice(1, -1) : v;
}

/** Parse emphasis / code / links out of one run of text. */
export function parseInline(src: string): Inline[] {
  return inlineSpans(src, maskCodeSpans(src, MASK));
}

/** `mask` is `src` with its code spans filled: marks are looked for there, so code wins over everything, and content is taken from `src`. */
function inlineSpans(src: string, mask: string): Inline[] {
  const out: Inline[] = [];
  const links = linkSpans(src, mask);
  const kids = (from: number, to: number) => inlineSpans(src.slice(from, to), mask.slice(from, to));
  let done = 0;

  /** The inline that starts at `i` and the index after it, or null when that character is text. */
  const at = (i: number): [Inline, number] | null => {
    // The two differ only inside a code span, and the walk never stops within one, so this is a span's first backtick.
    if (mask[i] !== src[i]) {
      const end = codeSpanEnd(src, i);
      return [{ t: 'code', v: codeText(src.slice(i, end)) }, end];
    }
    if (mask[i] === '*') {
      for (const [re, t, width] of [[STRONG_RE, 'strong', 2], [EM_RE, 'em', 1]] as const) {
        re.lastIndex = i;
        if (re.test(mask)) {
          const end = re.lastIndex;
          return [{ t, kids: kids(i + width, end - width) }, end];
        }
      }
    }
    const link = links.get(i);
    if (!link) return null;
    const label = kids(i + 1, link.labelEnd);
    const target = src.slice(link.labelEnd + 2, link.end - 1);
    const href = safeHref(target);
    return [href ? { t: 'link', kids: label, href } : { t: 'path', kids: label, target }, link.end];
  };

  for (let i = 0; i < src.length;) {
    const found = at(i);
    if (!found) { i++; continue; }
    if (i > done) out.push({ t: 'text', v: src.slice(done, i) });
    out.push(found[0]);
    i = done = found[1];
  }
  if (done < src.length) out.push({ t: 'text', v: src.slice(done) });
  return out;
}

/* ------------------------------------------------------------ blocks */

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const HR_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const ITEM_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

/** A list item line, or null — a rule such as `* * *` or `- - -` also matches `ITEM_RE`, and it is a rule, not a bullet. */
function itemMatch(line: string): RegExpExecArray | null {
  return HR_RE.test(line) ? null : ITEM_RE.exec(line);
}

/** An `ITEM_RE` match as a flat list item, its written number kept. */
function listItem(m: RegExpExecArray): ListItem {
  const ordered = /\d/.test(m[2]);
  return { depth: Math.floor(m[1].length / 2), spans: parseInline(m[3]), ordered, n: ordered ? parseInt(m[2], 10) : null };
}

/**
 * A list block's flat items as nested lists. A deeper item opens a child list under the item before it (one level down, however much deeper it is
 * indented — no empty lists in between); a shallower one closes back to its level; an item of the other kind at the same level starts a sibling list
 * there. Each ordered list starts at its first item's written number.
 */
export function listTree(items: ListItem[]): ListNode {
  const open = (it: ListItem): ListNode => ({ ordered: it.ordered, start: it.ordered ? it.n : null, items: [] });
  const root = open(items[0] ?? { depth: 0, spans: [], ordered: false, n: null });
  const stack: { list: ListNode; depth: number }[] = [{ list: root, depth: items[0]?.depth ?? 0 }];
  const top = () => stack[stack.length - 1];
  for (const it of items) {
    // Close deeper lists until this item's level — but never past a list whose parent sits shallower than the item.
    while (stack.length > 1 && it.depth < top().depth && it.depth <= stack[stack.length - 2].depth) stack.pop();
    const cur = top();
    if (it.depth > cur.depth && cur.list.items.length) {
      const child = open(it);
      cur.list.items[cur.list.items.length - 1].children.push(child);
      stack.push({ list: child, depth: it.depth });
    } else if (it.ordered !== cur.list.ordered && stack.length > 1) {
      const sibling = open(it);
      const parent = stack[stack.length - 2].list;
      parent.items[parent.items.length - 1].children.push(sibling);
      stack[stack.length - 1] = { list: sibling, depth: cur.depth };
    }
    top().list.items.push({ spans: it.spans, children: [] });
  }
  return root;
}
const QUOTE_RE = /^\s*>\s?(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** The delimiter cells of the table whose header is `line`, or null when `next` makes it none. One column needs a pipe (`---` is a rule) and a one-cell header. */
function tableDelimiters(line: string, next: string | undefined): string[] | null {
  if (next === undefined || !line.includes('|') || !next.includes('|') || !TABLE_SEP_RE.test(next)) return null;
  const cells = splitRow(next);
  return cells.length > 1 || splitRow(line).length === 1 ? cells : null;
}

/**
 * Split a table row on unescaped pipes outside code spans, dropping the leading/trailing ones. `\|` becomes a literal `|`, inside a code span too:
 * the escape belongs to the table, so it is read from the row, while the splits are read from the mask.
 */
function splitRow(line: string): string[] {
  const s = line.trim();
  const mask = maskCodeSpans(s, MASK);
  const cells: string[] = [];
  let cur = '';
  let endedOnPipe = false;
  for (let i = 0; i < s.length; i++) {
    endedOnPipe = false;
    if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (mask[i] === '|') { cells.push(cur); cur = ''; endedOnPipe = true; continue; }
    cur += s[i];
  }
  cells.push(cur);
  if (s.startsWith('|')) cells.shift();
  if (endedOnPipe && cells.length) cells.pop();
  return cells.map(c => c.trim());
}

function alignOf(spec: string): Align | null {
  const s = spec.trim();
  const left = s.startsWith(':');
  const right = s.endsWith(':');
  if (left && right) return 'c';
  if (right) return 'r';
  if (left) return 'l';
  return null;
}

/** Markdown source → blocks. Never throws; unknown syntax stays literal text. */
export function parseMarkdown(src: string): Block[] {
  const lines = src.split('\n');
  const blocks: Block[] = [];
  let para: string[] = [];

  const flushPara = () => {
    if (!para.length) return;
    blocks.push({ t: 'p', spans: parseInline(para.join('\n')) });
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // fenced code — takes precedence over everything, including blank lines
    const fence = openFence(line);
    if (fence) {
      flushPara();
      const body: string[] = [];
      i++;
      for (; i < lines.length; i++) {
        if (closesFence(lines[i], fence)) break;
        body.push(lines[i]);
      }
      blocks.push({ t: 'code', lang: fence.lang, text: body.join('\n') });
      continue;
    }

    if (!line.trim()) { flushPara(); continue; }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      flushPara();
      blocks.push({ t: 'h', level: heading[1].length, spans: parseInline(heading[2].trim()) });
      continue;
    }

    if (HR_RE.test(line)) { flushPara(); blocks.push({ t: 'hr' }); continue; }

    // table: a pipe row immediately followed by a delimiter row
    const delimiters = tableDelimiters(line, lines[i + 1]);
    if (delimiters) {
      flushPara();
      const head = splitRow(line).map(parseInline);
      const align = delimiters.map(alignOf);
      const rows: Inline[][][] = [];
      i += 2;
      for (; i < lines.length && lines[i].includes('|') && !openFence(lines[i]); i++) {
        rows.push(splitRow(lines[i]).map(parseInline));
      }
      i--; // the loop above stopped on a non-row line, a fence opener included
      blocks.push({ t: 'table', head, align, rows });
      continue;
    }

    const item = ITEM_RE.exec(line);
    if (item) {
      flushPara();
      const ordered = /\d/.test(item[2]);
      const base = listItem(item).depth;
      // A list of the other kind at this list's own level is a separate block; nested deeper, it is a sub-list of this one (#519).
      const ends = (it: ListItem) => it.depth <= base && it.ordered !== ordered;
      const items: ListItem[] = [];
      for (; i < lines.length; i++) {
        if (!lines[i].trim()) {
          // Blank lines inside a list keep it going when an item follows them, so `1. a`, blank, `2. b` stays one list numbered 1, 2.
          let j = i + 1;
          while (j < lines.length && !lines[j].trim()) j++;
          const next = j < lines.length ? itemMatch(lines[j]) : null;
          if (!next || ends(listItem(next))) break;
          i = j - 1;
          continue;
        }
        const it = itemMatch(lines[i]);
        if (!it) break;
        const li = listItem(it);
        if (ends(li)) break;
        items.push(li);
      }
      i--;
      blocks.push({ t: 'list', ordered, items });
      continue;
    }

    const quote = QUOTE_RE.exec(line);
    if (quote) {
      flushPara();
      const body: string[] = [];
      for (; i < lines.length; i++) {
        const q = QUOTE_RE.exec(lines[i]);
        if (!q) break;
        body.push(q[1]);
      }
      i--;
      blocks.push({ t: 'quote', spans: parseInline(body.join('\n')) });
      continue;
    }

    para.push(line);
  }

  flushPara();
  return blocks;
}
