/**
 * The screenshot matrix (spec §4): every `SECTIONS` view at the six daylight breakpoint tiers (`fixed`), the two full-width tiers (`full`) and the four other
 * themes at 1280, plus one Sessions shot with the chat drawer open. Zero tolerance — the config's `maxDiffPixels: 0` and `threshold: 0` — but for the cases
 * that carry their own `threshold`.
 */
import type { Page } from '@playwright/test';

import { SECTIONS, type Section } from '../../client/src/lib/sections.js';
import type { ThemeId } from '../../client/src/lib/settings.js';

import { FIXTURE_SESSION_ID } from './fixtures/index.js';
import { gitSessions } from './fixtures/git-sessions.js';
import { GONE_FOLDER_ID, goneSessions } from './fixtures/gone-sessions.js';
import { pinsWithGone } from './fixtures/pins.js';
import { foldedRuns } from './fixtures/routines.js';
import { expect, test } from './harness.js';
import { isReady, openSwitcher, stage, type StageOpts } from './stage.js';
import { DAYLIGHT_TIERS } from './tiers.js';
import { newAccount, SECOND_ACCOUNT, twoAccounts } from './fixtures/two-accounts.js';

interface ShotCase extends StageOpts {
  kind: 'shot' | 'detail' | 'triage' | 'git-matrix' | 'git-inspector' | 'git-branches' | 'projects-tiles' | 'projects-columns' | 'projects-lists' | 'routines-runs' | 'routines-fold' | 'releases' | 'accounts' | 'accounts-list' | 'accounts-spawn' | 'accounts-switcher' | 'accounts-picked' | 'accounts-new' | 'gone-list' | 'gone-split' | 'gone-detail';
  /** Per-pixel colour tolerance overriding the config's `0`; `maxDiffPixels` stays `0`, so a pixel that really changes colour still fails the shot. */
  threshold?: number;
  /** Selectors painted over before the comparison, for a native control whose glyphs Chromium places a pixel apart at random. */
  mask?: string[];
}

/**
 * Chromium rasterises the top-left rounded corner of the projects filter (`.pj-toolbar .pin-filter`, at a fractional y) two ways at random: the same 7
 * pixels, every channel off by at most 1, in about 60% of runs (#235). Layout is identical in both, and neither an extra settled frame nor a whole-pixel left
 * edge removes it, so the 1280 projects shots accept one-step colour noise — about 0.004 in pixelmatch's YIQ scale, 0.01 leaves a little headroom.
 */
const AA_NOISE = 0.01;

/**
 * Some shots see wider noise from the same quirk, depending on what the shared browser drew before them: the Git Matrix and Inspector at 1280 (rounded corners
 * and status dots) and Configs daylight 1921 (the `↻` refresh glyph, drawn in a system fallback face). Channel differences reach 9, on the Inspector's *needs
 * you* row (2026-12-28); the 8 of the 2026-10-24 git-matrix failure needs a pixelmatch threshold of 0.0227, so 0.03 leaves headroom and still fails a real
 * token change (#282).
 */
const AA_NOISE_WIDE = 0.03;

/**
 * Routines hits the same quirk: its stats band (`.rtn-stats`, rounded and `overflow: hidden`, at a fractional y) shows one-step noise on its corners in
 * some runs, so every Routines shot takes `AA_NOISE`. The phone Runs shot also masks the native job `<select>`: at y 184.69 Chromium draws its label a whole
 * pixel lower in about half the runs, a shift no colour tolerance absorbs. The 1280 Runs shot still pins the select.
 */
const ROUTINES = (c: ShotCase): ShotCase => (c.section === 'routines' ? { ...c, threshold: AA_NOISE } : c);

/**
 * Every Analytics and Configs shot draws the round `.icon-refresh` button, whose right edge shows the same one-step noise (7 pixels, every channel off by at
 * most 1), so they all take `AA_NOISE`; the one Configs shot whose refresh glyph flakes takes `AA_NOISE_WIDE`. React 18 shows it as well (5 of 120 runs), React
 * 19 more often (39 of 120, both measured 2026-12-28 on Chromium 161).
 */
const REFRESH_BUTTON = (c: ShotCase): ShotCase => {
  if (c.section !== 'analytics' && c.section !== 'configs') return c;
  const wide = c.section === 'configs' && c.theme === 'daylight' && c.width === 1921 && c.kind === 'shot';
  return { ...c, threshold: wide ? AA_NOISE_WIDE : AA_NOISE };
};

const OTHER_THEMES: ThemeId[] = ['midnight', 'amber', 'graphite', 'nightshift'];

function casesFor(section: Section): ShotCase[] {
  return [
    ...DAYLIGHT_TIERS.map((t) => ({ section, theme: 'daylight' as ThemeId, ...t, kind: 'shot' as const })),
    ...OTHER_THEMES.map((theme) => ({ section, theme, width: 1280, contentWidth: 'fixed' as const, kind: 'shot' as const }))
  ];
}

const GIT = {
  section: 'management' as Section,
  theme: 'daylight' as ThemeId,
  contentWidth: 'fixed' as const,
  fixtures: { '/api/sessions': gitSessions }
};
const PROJ = {
  section: 'management' as Section,
  theme: 'daylight' as ThemeId,
  contentWidth: 'fixed' as const,
  managementTab: 'projects' as const,
  fixtures: { '/api/pins': pinsWithGone }
};
const GONE = {
  section: 'sessions' as Section,
  theme: 'daylight' as ThemeId,
  contentWidth: 'fixed' as const,
  fixtures: { '/api/sessions': goneSessions }
};
const FOLD = {
  section: 'routines' as Section,
  theme: 'daylight' as ThemeId,
  contentWidth: 'fixed' as const,
  fixtures: { '/api/routines/runs': foldedRuns },
  kind: 'routines-fold' as const,
  threshold: AA_NOISE
};
const ACCOUNTS = { theme: 'daylight' as ThemeId, contentWidth: 'fixed' as const, fixtures: twoAccounts };

const CASES: ShotCase[] = [
  ...SECTIONS.flatMap((s) => casesFor(s.id)).map(ROUTINES).map(REFRESH_BUTTON),
  { section: 'sessions', theme: 'daylight', width: 1280, contentWidth: 'fixed', query: '?session=' + FIXTURE_SESSION_ID, kind: 'detail' },
  // The phone drawer folds the fixture plan's card to one `Plan 7/13 · …` line; the 1280 detail above pins its ellipsised `Plan · …` head.
  { section: 'sessions', theme: 'daylight', width: 375, contentWidth: 'fixed', query: '?session=' + FIXTURE_SESSION_ID, kind: 'detail' },
  // Triage draws its Working and Idle rows without `Tags`, so the task pill there has its own render site to pin.
  { section: 'sessions', theme: 'daylight', width: 375, contentWidth: 'fixed', layout: 'triage', kind: 'triage' },
  { section: 'sessions', theme: 'daylight', width: 1280, contentWidth: 'fixed', layout: 'triage', kind: 'triage' },
  // A gone folder's pill beside a name too long for its row: it takes its own line in List and Split, and a second head line in the phone drawer, whose note
  // must also break a path that has no place to; from `md` that head is one line again. jsdom sees none of it.
  { ...GONE, width: 1280, layout: 'list', kind: 'gone-list' },
  { ...GONE, width: 1280, layout: 'split', kind: 'gone-split' },
  { ...GONE, width: 375, query: '?session=' + GONE_FOLDER_ID, kind: 'gone-detail' },
  { ...GONE, width: 1280, query: '?session=' + GONE_FOLDER_ID, kind: 'gone-detail' },
  // Git's default layout (Inbox) is what the management shots above show; the other layouts are seeded through the persisted key. The sessions fixture adds
  // an idle session on lumen-cli so the join draws all three chips.
  { ...GIT, width: 1280, storage: { 'management.gitLayout': 'matrix' }, kind: 'git-matrix', threshold: AA_NOISE_WIDE },
  { ...GIT, width: 375, storage: { 'management.gitLayout': 'inspector' }, kind: 'git-inspector' },
  { ...GIT, width: 1280, storage: { 'management.gitLayout': 'inspector' }, kind: 'git-inspector', threshold: AA_NOISE_WIDE },
  { ...GIT, width: 375, storage: { 'management.gitLayout': 'branches' }, kind: 'git-branches' },
  { ...GIT, width: 1280, storage: { 'management.gitLayout': 'branches' }, kind: 'git-branches' },
  // Projects with a pinned folder that is gone, so every layout shows the `Folder gone` chip.
  { ...PROJ, width: 1280, storage: { 'management.projectsLayout': 'tiles' }, kind: 'projects-tiles', threshold: AA_NOISE },
  { ...PROJ, width: 1280, storage: { 'management.projectsLayout': 'columns' }, kind: 'projects-columns', threshold: AA_NOISE },
  { ...PROJ, width: 375, storage: { 'management.projectsLayout': 'lists' }, kind: 'projects-lists' },
  // Routines' default page (Jobs) is what the matrix above shows; Runs is the rail's other sub-item.
  { section: 'routines', theme: 'daylight', width: 375, contentWidth: 'fixed', routinesTab: 'runs', kind: 'routines-runs', threshold: AA_NOISE, mask: ['.rtn-select'] },
  { section: 'routines', theme: 'daylight', width: 1280, contentWidth: 'fixed', routinesTab: 'runs', kind: 'routines-runs', threshold: AA_NOISE },
  // A job row folded open: its run log, with a fold, a failure that opens by itself and a URL with no place to break. No other shot draws an open row.
  { ...FOLD, width: 375 },
  { ...FOLD, width: 1280 },
  // What's new, opened from the version chip: full screen on the phone (reached through the menu, whose last row the chip is), the 400px panel from `md`.
  { section: 'sessions', theme: 'daylight', width: 375, contentWidth: 'fixed', kind: 'releases' },
  { section: 'sessions', theme: 'daylight', width: 1280, contentWidth: 'fixed', kind: 'releases' },
  // Several accounts: the badges and *Continue* on the board's cards and the list's rows, the start panel's field, and the Settings card on a phone, at
  // The start panel's rounded fields see the corner noise above (channel differences up to 7, 2026-12-23), so it takes the wide tolerance.
  // The Settings card stands at lg in one column, and at xl, where two cards stand side by side and each is hardly wider than on the phone.
  { ...ACCOUNTS, section: 'sessions', width: 375, kind: 'accounts' },
  { ...ACCOUNTS, section: 'sessions', width: 1280, layout: 'list', kind: 'accounts-list' },
  { ...ACCOUNTS, section: 'sessions', width: 1280, kind: 'accounts-spawn', threshold: AA_NOISE_WIDE },
  { ...ACCOUNTS, section: 'settings', width: 375, settingsTab: 'shared', kind: 'accounts' },
  { ...ACCOUNTS, section: 'settings', width: 1024, settingsTab: 'shared', kind: 'accounts' },
  { ...ACCOUNTS, section: 'settings', width: 1280, settingsTab: 'shared', kind: 'accounts' },
  // The header switcher with its list open: all accounts, and one picked, which adds its gauges and leaves only its sessions on the board.
  { ...ACCOUNTS, section: 'sessions', width: 375, kind: 'accounts-switcher' },
  { ...ACCOUNTS, section: 'sessions', width: 1280, kind: 'accounts-switcher' },
  { ...ACCOUNTS, section: 'sessions', width: 1280, storage: { 'dashboard.account': SECOND_ACCOUNT }, kind: 'accounts-picked' },
  // Usage: the comparison, the page that asks for an account first (Token value; History's differs by one sentence), one account's forecast, and a new one's.
  { ...ACCOUNTS, section: 'usage', width: 375, kind: 'accounts' },
  { ...ACCOUNTS, section: 'usage', width: 1280, kind: 'accounts' },
  { ...ACCOUNTS, section: 'usage', width: 1280, usageTab: 'rates', kind: 'accounts-list' },
  { ...ACCOUNTS, section: 'usage', width: 1280, storage: { 'dashboard.account': SECOND_ACCOUNT }, kind: 'accounts-picked' },
  { ...ACCOUNTS, section: 'usage', width: 375, storage: { 'dashboard.account': SECOND_ACCOUNT }, fixtures: newAccount, kind: 'accounts-new' }
];
/** Shots of something `position: fixed` or opened over the page: the viewport, as a full-page shot would append the board scrolled out beneath. */
const viewportOnly = (c: ShotCase): boolean =>
  ['releases', 'accounts-spawn', 'accounts-switcher'].includes(c.kind) || (c.kind === 'accounts-picked' && c.section === 'sessions');

/**
 * 12 per view × 7 views + 2 drawer details + 2 triage + 4 gone folders + 5 git layouts + 3 projects layouts + 2 routines runs + 2 open routine rows + 2 What's new drawers + 14 with several
 * accounts. A changed `SECTIONS` fails here until the
 * matrix (and its baselines) are reconsidered.
 */
const EXPECTED_SHOTS = 120;

/** Click the version chip — through the phone menu below `md`, where the rail is folded away — and wait until the drawer is drawn and settled. */
async function openReleases(page: Page): Promise<void> {
  const menu = page.getByRole('button', { name: 'Open menu' });
  if (await menu.isVisible()) await menu.click();
  await page.locator('.rel-chip .uk-chip').click();
  await expect(page.locator('.uk-drawer')).toBeVisible();
  await expect.poll(() => isReady(page), { timeout: 5000, message: 'the releases drawer never settled' }).toBe(true);
}

/** Open `nightly-sync`'s row and wait for its runs. Sideways overflow is asserted here, as a full-page shot does not show a `.main` that scrolls sideways. */
async function openFold(page: Page): Promise<void> {
  await page.locator('.rtn-name', { hasText: 'nightly-sync' }).click();
  await expect(page.locator('.rtn-log')).toBeVisible();
  // Off the row, so the shot has no hover state.
  await page.mouse.move(0, 0);
  await expect.poll(() => isReady(page), { timeout: 5000, message: 'the opened row never settled' }).toBe(true);
  const over = await page.evaluate(() => [document.documentElement, document.querySelector('.main')!].map((el) => el.scrollWidth - el.clientWidth));
  expect(over, 'sideways overflow of the document and of .main').toEqual([0, 0]);
}

const title = (c: ShotCase): string => `${c.section} · ${c.theme} · ${c.width} · ${c.kind}`;

test('the matrix holds the expected number of shots', () => {
  expect(CASES.length).toBe(EXPECTED_SHOTS);
});

for (const c of CASES) {
  test(title(c), async ({ page }) => {
    await stage(page, c);
    if (c.kind === 'releases') await openReleases(page);
    if (c.kind === 'routines-fold') await openFold(page);
    if (c.kind === 'accounts-spawn') {
      await page.locator('.newbtn').click();
      await expect(page.locator('.spawn')).toBeVisible();
      await expect.poll(() => isReady(page), { timeout: 5000, message: 'the start panel never settled' }).toBe(true);
    }
    if (c.kind === 'accounts-switcher' || (c.kind === 'accounts-picked' && c.section === 'sessions')) await openSwitcher(page);
    // `isReady` can hold while the board still shows, before the drawer has opened (#695): wait for the thing the shot photographs.
    if (c.kind === 'detail' || c.kind === 'gone-detail') {
      await expect(page.locator('.chat-body')).toBeVisible();
      await expect.poll(() => isReady(page), { timeout: 5000, message: 'the chat drawer never settled' }).toBe(true);
    }
    await expect(page).toHaveScreenshot(title(c).replaceAll(' · ', '-') + '.png', {
      fullPage: !viewportOnly(c),
      ...(c.threshold !== undefined && { threshold: c.threshold }),
      ...(c.mask && { mask: c.mask.map((s) => page.locator(s)) })
    });
  });
}
