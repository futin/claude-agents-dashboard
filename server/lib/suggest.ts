/**
 * Reply suggestions for `claude -p` sessions, which never call the Desktop app's wrap_up. Two pure sources: the marker a spawned session is asked to
 * end its turn with, and an echo of the closing yes/no offer. Zero deps; `chat.ts` runs both on every assistant record.
 */

/** A suggestion is a short reply; this only bounds a malformed or hostile one. */
export const SUGGESTION_CAP = 1000;

const MARKER = '<!--[ \\t]*suggest[ \\t]*:([^\\n]*?)-->';
const MARKER_RE = new RegExp(MARKER, 'gi');
/** A marker alone on its line goes with the line, so it leaves no blank behind and no other blank run in the text is touched. */
const MARKER_LINE_RE = new RegExp(`^[ \\t]*${MARKER}[ \\t]*(?:\\n|$)`, 'gim');

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const SPAN_RE = /(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g;

/** Same-length copy of `text` with fenced blocks (an unclosed one runs to the end) and inline code spans filled with `_`, newlines kept, so no marker inside them matches. */
function maskCode(text: string): string {
  let fence: { ch: string; len: number } | null = null;
  return text.split('\n').map(line => {
    const m = FENCE_RE.exec(line);
    if (fence) {
      if (m && m[1][0] === fence.ch && m[1].length >= fence.len && !line.slice(m[0].length).trim()) fence = null;
      return '_'.repeat(line.length);
    }
    if (m) { fence = { ch: m[1][0], len: m[1].length }; return '_'.repeat(line.length); }
    return line.replace(SPAN_RE, x => '_'.repeat(x.length));
  }).join('\n');
}

/** `text` with the given index ranges cut out. */
function cutRanges(text: string, ranges: Array<[number, number]>): string {
  let out = '', at = 0;
  for (const [from, to] of ranges.sort((x, y) => x[0] - y[0])) {
    if (from < at) continue;
    out += text.slice(at, from);
    at = to;
  }
  return out + text.slice(at);
}

/**
 * The text minus every single-line `<!-- suggest: … -->` (a marker alone on its line goes with the line), and the LAST one's content, or null when none or empty.
 * A marker quoted inside an inline code span or a fenced block is not one: it stays in the text and never counts.
 */
export function extractMarker(text: string): { text: string; marker: string | null } {
  const masked = maskCode(text);
  let marker: string | null = null;
  const ranges: Array<[number, number]> = [];
  for (const m of masked.matchAll(MARKER_LINE_RE)) ranges.push([m.index!, m.index! + m[0].length]);
  for (const m of masked.matchAll(MARKER_RE)) {
    ranges.push([m.index!, m.index! + m[0].length]);
    marker = text.slice(m.index!, m.index! + m[0].length).replace(MARKER_RE, '$1').trim() || null;
  }
  if (!ranges.length) return { text, marker: null };
  return { text: cutRanges(text, ranges).trim(), marker: marker ? marker.slice(0, SUGGESTION_CAP) : null };
}

const TRIGGER_RE = /\b(?:do you want me to|would you like me to|want me to|should i|shall i|do you want to|would you like to)\b/i;
const WH_RE = /\b(?:what|which|where|how|when|who|why)\b/i;
const CHOICE_WORD_RE = /^(?:(?:\w+\s+)?(?:either|both|one|which))$/i;

/** Index of the first of `cuts` outside backticks and parentheses, or -1. */
function topLevelCuts(s: string, cuts: string[]): number {
  let depth = 0, tick = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '`') { tick = !tick; continue; }
    if (tick) continue;
    if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      for (const cut of cuts) if (s.startsWith(cut, i)) return i;
    }
  }
  return -1;
}

/** Swap first and second person on whole words outside backticks. */
function swapPerson(s: string): string {
  const map: Record<string, string> = { you: 'me', me: 'you', your: 'my', my: 'your', yours: 'mine', mine: 'yours' };
  return s.split(/(`[^`]*`)/).map((part, i) => i % 2 ? part : part.replace(/\b(you|me|your|my|yours|mine)\b/gi, w => {
    const to = map[w.toLowerCase()];
    return w[0] === w[0].toUpperCase() ? to[0].toUpperCase() + to.slice(1) : to;
  })).join('');
}

/** The closing offer of an assistant turn as the reply that accepts it (`Should I go ahead?` → `Go ahead`), or null when unsure. */
export function echoSuggestion(text: string): string | null {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1]?.replace(/\*\*/g, '').trim();
  if (!last || !last.endsWith('?')) return null;
  // Same-length mask, so a `?` or sentence stop inside backticks neither counts nor shifts the offsets.
  const bare = last.replace(/`[^`]*`/g, m => '_'.repeat(m.length));
  if ((bare.match(/\?/g) ?? []).length > 1) return null;
  const start = Math.max(bare.lastIndexOf('. '), bare.lastIndexOf('! '), bare.lastIndexOf('? ')) + 1;
  const sentence = last.slice(start).trim();
  const trig = TRIGGER_RE.exec(sentence);
  if (!trig) return null;
  if (WH_RE.test(sentence.slice(0, trig.index))) return null;

  let rem = sentence.slice(trig.index + trig[0].length).replace(/\?\s*$/, '').trim();
  if (!rem || /^[—–-]+$/.test(rem)) return 'Yes';
  if (topLevelCuts(rem, [' or ']) !== -1) {
    const cut = topLevelCuts(rem, [', ', ' or ']);
    if (cut !== -1) rem = rem.slice(0, cut);
  }
  if (CHOICE_WORD_RE.test(rem.trim())) return null;
  rem = swapPerson(rem).replace(/[,.;:—\-\s]+$/, '').trim();
  if (!rem) return null;
  return (rem[0].toUpperCase() + rem.slice(1)).slice(0, SUGGESTION_CAP);
}
