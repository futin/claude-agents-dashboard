/**
 * Guards the one mechanism that keeps a pinned wait panel from swallowing the newest turn: a spacer at the transcript's end tracks the
 * pinned layer's live height (`--pinned-h`), so the tail can always be scrolled out from under a composer.
 *
 * Text assertions on `client/src/styles.css` rather than a rendered check, because there is no layout in this suite (`test/visual/chat-question.spec.ts`
 * measures the boxes), and because `.chat-body` is declared three times (base, phone, the `min-width:768px` restore): a fix that misses one looks fixed at
 * one width and is broken at the other.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function test(name: string, fn: () => void): boolean {
  try { fn(); console.log('  ✓ ' + name); return true; }
  catch (e) { console.log('  ✗ ' + name); console.log('    ' + (e as Error).message); return false; }
}

/** Nearest ancestor of `from` that holds a `package.json`. */
function findRepoRoot(from: string): string {
  let dir = from;
  for (;;) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`no package.json above ${from}`);
    dir = parent;
  }
}

const ROOT = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
const CSS = fs.readFileSync(path.join(ROOT, 'client', 'src', 'styles.css'), 'utf8');
const DRAWER = fs.readFileSync(path.join(ROOT, 'client', 'src', 'components', 'ChatDrawer.tsx'), 'utf8');

/** The declaration body of every rule in the stylesheet whose selector is exactly `selector`, in source order. */
function rulesOf(selector: string): string[] {
  const out: string[] = [];
  const head = selector + '{';
  for (let i = CSS.indexOf(head); i !== -1; i = CSS.indexOf(head, i + 1)) {
    const open = i + head.length;
    out.push(CSS.slice(open, CSS.indexOf('}', open)));
  }
  return out;
}

export function run(): number {
  console.log('\n=== chat pinned padding ===\n');
  let p = 0, f = 0;

  if (test('one spacer carries the pinned layer\'s height, with 40px of air on top', () => {
    const spacer = rulesOf('.chat-body::after');
    assert.strictEqual(spacer.length, 1);
    assert.match(spacer[0], /content:""/);
    assert.match(spacer[0], /flex:none/);
    assert.match(spacer[0], /height:calc\(40px - var\(--chat-gap\) \+ var\(--pinned-h,0px\)\)/);
  })) p++; else f++;

  // A box never shrinks below its own padding: with the height in `padding`, a panel at its cap made the transcript taller than its slot and it painted over
  // the foot. Each width re-declares `padding` in full, so all three are read.
  if (test('no .chat-body padding carries the pinned height, and the bottom one is zero', () => {
    const padded = rulesOf('.chat-body').filter(r => /padding:/.test(r));
    assert.strictEqual(padded.length, 3);
    for (const rule of padded) assert.match(rule, /padding:\d+px \d+px 0(?![\d.])/);
  })) p++; else f++;

  // The spacer is a flex item, so the row gap lands above it too and its height subtracts it. A literal gap at one width would break the 40px there.
  if (test('every .chat-body gap goes through --chat-gap', () => {
    const bodies = rulesOf('.chat-body');
    assert.ok(bodies.some(r => /(^|[;\s])gap:var\(--chat-gap\)/.test(r)), 'the gap no longer reads --chat-gap');
    for (const rule of bodies) assert.doesNotMatch(rule, /(^|[;\s])gap:\d/);
  })) p++; else f++;

  // Nothing else writes the property, so if the drawer stops measuring, every
  // rule above silently falls back to its 0px default and the bug is back.
  if (test('ChatDrawer measures the pinned layer and writes --pinned-h', () => {
    assert.match(DRAWER, /className="chat-pinned" ref=\{pinnedRef\}/);
    assert.match(DRAWER, /new ResizeObserver\(measure\)/);
    assert.match(DRAWER, /setProperty\('--pinned-h'/);
  })) p++; else f++;

  // `.shell{zoom}` multiplies getBoundingClientRect but not the layout box, and
  // what the drawer writes back is a style px — the rect would be wrong at any
  // text scale but 100%.
  if (test('the measurement is offsetHeight, not a bounding rect', () => {
    assert.match(DRAWER, /pinned\.offsetHeight/);
    assert.ok(
      !/pinned\.getBoundingClientRect/.test(DRAWER),
      'the pinned layer is measured by rect — that is zoom-scaled, offsetHeight is not'
    );
  })) p++; else f++;

  console.log(`\n${p} passed, ${f} failed`);
  return f;
}
