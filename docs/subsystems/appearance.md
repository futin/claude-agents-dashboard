# Appearance — width, default view, themes, density and text scale

The Display settings that change how the board looks rather than what it does. Where each setting is stored, and every other group, is in
[settings.md](settings.md).

## Content width and the default session view

Two Display rows that change what the *board* does rather than what this page does.

**Content width** (`contentWidth`, `fixed` | `full`, default `fixed`) is stamped as
`data-width` on `<html>` next to `data-theme` and `data-density`, so it is one CSS block
(`:root[data-width="full"] .wrap{max-width:none}`) and no component re-renders when it
flips. `fixed` is the drawn measure — 820px, or the 1248px `.wide`/`.broad` sections get;
`full` drops the cap and every section spans the window, keeping its own internal layout
(from `2xl` the sessions aside is a 320px column — 380px from `3xl`, full width only — and
the list takes the rest; see [breakpoints](breakpoints.md)). It rides the same
pre-paint stamp in `client/index.html` as the theme, for the same reason: applied at mount
instead, a fullscreen board would visibly snap out from the fixed measure on every load.

**Default session view** (`defaultLayout`, `last` or one of the five `LAYOUTS`, default
**`last`**) is the shape the sessions list *opens* in. The shape used to be a field of the
persisted `View`, which meant one click in the toolbar's switcher was the shape every
future load opened in; it is a setting now, and the switcher's own choice is remembered
under its own key (`dashboard.layout`) which only the `last` sentinel reads back. It is the
exact pair **Opens on** makes with `dashboard.section` in the row above, down to the default:
two sibling rows that behaved differently would read as a bug.

`resolveLayout(defaultLayout, stored)` in `client/src/lib/settings.ts` is the whole rule,
pure and unit-tested: a concrete shape wins outright, `last` replays the stored shape, and
`last` with nothing (or junk) stored lands on `DEFAULT_LAYOUT` — the same fail-open
`isSection` gives `landing`. `SessionsView` calls it in the `useState` initializer, so
there is no flash of the wrong shape.

⚠️ **The switcher writes `dashboard.layout` even while a concrete shape is pinned.** That
is the point, not an oversight: switching the setting back to `Last used` then resumes from
the shape you were actually using rather than from a value frozen when you pinned one.

⚠️ **`LAYOUTS` is the switcher's button list, and `last` is not in it.** The picker's
options are a *separate derived list* — `LAYOUT_OPTIONS` = `last` prepended to `LAYOUTS`,
the same shape `LANDING_OPTIONS` has — and `clampSettings`'s accepted set derives from
*that*. So the picker and the validator still cannot drift from the switcher, and the
toolbar stays five buttons. Adding `'last'` to `LAYOUTS` would ship a sixth button that
draws nothing; a test asserts both lists literally. See
[view-persistence](view-persistence.md).

## Themes

`client/src/styles.css` was already fully tokenized: ~20 custom properties on `:root` and every
rule below consuming them. So a theme is one override block and nothing else — no component
churn, no JS, no bundle cost.

In `THEMES` order, which is the order the Settings picker lists them. **Daylight is the default** (`DEFAULT_SETTINGS.theme`) and comes first; a
browser with a stored theme keeps it, only one with none (fresh, cleared, or a blob that never held a theme) opens on Daylight.

| id | look | scheme |
|---|---|---|
| `daylight` | manila paper, dark ink — the actual thing the strip metaphor comes from | light |
| `midnight` | the original deep-navy scope room | dark |
| `graphite` | neutral dark, blue cast removed | dark |
| `amber` | black glass, amber phosphor (statuses become amber tints, not hues) | dark |
| `nightshift` | deep green radar scope | dark |

Adding one means: copy a `[data-theme=…]` block, set `color-scheme`, and add the id to `THEMES` in
`client/src/lib/settings.ts`; `test/settings/client-settings.test.ts` pins how many there are, so its count moves too. The two contrast guards
(`test/guards/account-contrast.test.ts` and `test/guards/daylight-contrast.test.ts`) read `THEMES`, so they check the new theme by themselves.
`daylight-contrast` takes it to be dark: a second light theme would need its own rules there. One more list is typed by hand, `OTHER_THEMES` in
`test/visual/views.spec.ts`: extend it for screenshots of the new theme, which need new macOS baselines ([visual tests](visual-tests.md)).
The picker needs no edit: a swatch carries its theme's `data-theme` itself, so its three bars read `--board`, `--strip` and
`--cyan` from that theme's block. `test/guards/theme-colours.test.ts` fails on a six- or eight-digit hex color in any `.ts` or `.tsx` file under
`client/src` (a shorter one reads like an issue number, so it passes), and on a theme whose block does not set those three.

Four tokens exist purely so the light theme works: `--on-accent` (ink on a filled accent —
the amber Send button), `--scrim` (drawer backdrop), and `--shadow` / `--shadow2` (a lift that
reads as depth on black reads as dirt on paper). **No color or shadow may be hardcoded below the
token block** — that is the invariant the whole theme system rests on.

**Anti-flash:** an inline script in `client/index.html` stamps `data-theme` / `data-density` /
`--font-scale` from localStorage before first paint. The `:root` token block (no `data-theme`) still holds
Midnight, so without the stamp every load renders in Midnight until React mounts. The script therefore sets
`data-theme="daylight"` *before* it reads storage, so a fresh browser, a corrupt blob or no storage paints the
default; a stored theme then overrides it. That literal must equal `DEFAULT_SETTINGS.theme` —
`test/settings/client-settings.test.ts` pins the two. It duplicates a few lines of `useSettings.tsx` on purpose — it has
to run before the module graph loads, so it cannot be one.

## Density and text scale

`[data-density="compact"]` retunes four spacing variables and nothing else — never a color,
never a font size — so it composes with every theme. The text scale is `.shell { zoom: … }`, not
on `body`: how `zoom` meets `position:sticky` descendants depends on the engine, and on `.shell` the sticky rail is a direct child of the zoomed element.
Everything in the page flow is inside `.shell`, so it scales. Two components portal fixed boxes, placed in viewport pixels, to `body`, outside the
zoom, so these do not scale: the Git Sync menu (`GitQuickMenu.tsx`) and the pin-drag ghost and drop mark (`ProjectsView.tsx`). This
stylesheet is px throughout, so a root font-size would do nothing, and `zoom` is the only
one-line option that scales the page. Verified against the fixed-position chat drawer at
110%: the backdrop still covers the viewport and the drawer stays flush right.

<!-- docs-sync:
  sources:
    - client/src/lib/settings.ts
    - client/src/hooks/useSettings.tsx
    - client/src/components/settings/
    - client/index.html
  kind: subsystem
  verified: 38e605b3770208499442089fc8d5b93b3d28dc8a
-->
