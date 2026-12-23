/**
 * The drawer's task list stays centred on the running task whichever order the sidecar's cards land in. Tokens spent and the PR card answer their own requests
 * and take their height from the list, so a list centred once on open kept the scroll position of a taller box and cut the running row off; which answer won
 * the race then decided the 1280 detail shot. Non-pixel: the order is forced by holding answers back, and the offset is read back.
 */
import type { Page } from '@playwright/test';

import { FIXTURE_SESSION_ID, fixtures } from './fixtures/index.js';
import { expect, test } from './harness.js';
import { stage } from './stage.js';

/** Resolved by the test once the list has drawn without the card, so the order never depends on a delay. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open = () => {};
  const opened = new Promise<void>((done) => { open = done; });
  return { opened, open };
}

const answer = (path: string, url: URL): unknown => {
  const body = fixtures[path];
  return typeof body === 'function' ? (body as (url: URL) => unknown)(url) : body;
};

/** How far the running row's middle sits from the list's middle, in px. */
const offCentre = (page: Page): Promise<number> => page.evaluate(() => {
  const list = document.querySelector<HTMLElement>('.task-list')!;
  const li = list.querySelector<HTMLElement>('li.live')!;
  return Math.abs(li.offsetTop + li.offsetHeight / 2 - list.scrollTop - list.clientHeight / 2);
});

const listHeight = (page: Page): Promise<number> => page.evaluate(() => document.querySelector('.task-list')!.clientHeight);

const SPEND = '/api/spend';
const PR = '/api/sessions/:id/pr';

// Both are held, never just one: whichever lands first takes the list down to its floor, so a free-running other card would leave the held one nothing to take.
for (const [first, second] of [[SPEND, PR], [PR, SPEND]]) {
  test(`sessions · daylight · 1280 · task list stays centred when ${first} answers before ${second}`, async ({ page }) => {
    const gates = { [first]: gate(), [second]: gate() };
    const hold = (path: string) => async (url: URL): Promise<unknown> => { await gates[path].opened; return answer(path, url); };
    const staged = stage(page, {
      section: 'sessions', theme: 'daylight', width: 1280, contentWidth: 'fixed', query: '?session=' + FIXTURE_SESSION_ID,
      fixtures: { [first]: hold(first), [second]: hold(second) }
    });
    await expect(page.locator('.task-list li.live')).toBeVisible();
    await expect.poll(() => offCentre(page), { message: 'centred on open' }).toBeLessThanOrEqual(1);
    const before = await listHeight(page);

    gates[first].open();
    await expect.poll(() => listHeight(page), { message: 'the first card must take height from the list, or this case proves nothing' }).toBeLessThan(before);
    await expect.poll(() => offCentre(page), { timeout: 2000, message: 'centred again after the first card' }).toBeLessThanOrEqual(1);

    gates[second].open();
    await staged;
    await expect(page.locator('.pr-kv')).toBeVisible();
    await expect(page.locator('.chat-side .kv', { hasText: 'Tokens spent' })).toBeVisible();
    await expect.poll(() => offCentre(page), { timeout: 2000, message: 'centred again after both cards' }).toBeLessThanOrEqual(1);
  });
}
