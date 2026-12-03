/**
 * The chat drawer keeps the tail pinned when the phone band above the transcript grows in the same frame as the drawer's own tail scroll (#695). The
 * scroll event that write queues used to land after the band grew, read the shrunk box as 65px off the tail and turn following off, so the resize re-pin
 * skipped and the drawer froze short of the newest turn. Non-pixel: the race is forced in one task, then the gap is read back.
 */
import { FIXTURE_SESSION_ID } from './fixtures/index.js';
import { expect, test } from './harness.js';
import { stage } from './stage.js';

test('sessions · daylight · 375 · chat drawer stays on the tail when the band grows under its own tail scroll', async ({ page }) => {
  await stage(page, { section: 'sessions', theme: 'daylight', width: 375, contentWidth: 'fixed', query: '?session=' + FIXTURE_SESSION_ID });
  await expect(page.locator('.chat-body')).toBeVisible();

  // Settle on the tail through a scroll event of its own, so the drawer has seen this exact position (`lastTop`).
  await page.evaluate(async () => {
    const body = document.querySelector<HTMLElement>('.chat-body')!;
    const frames = () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    body.scrollTop = body.scrollHeight - body.clientHeight - 10;
    await frames();
    body.scrollTop = body.scrollHeight;
    await frames();
  });

  await page.evaluate(() => {
    const body = document.querySelector<HTMLElement>('.chat-body')!;
    const side = document.querySelector<HTMLElement>('.chat-side')!;
    // One task, the drawer's own tail write in the real app: the position leaves and comes back to the tail it last saw, which queues a scroll event
    // carrying that same position, and the band grows before the next rendering update dispatches it.
    body.scrollTop -= 10;
    body.scrollTop = body.scrollHeight;
    side.style.paddingBottom = '65px';
  });

  // Polled, not read after a fixed frame count: Chromium may dispatch the queued scroll event a frame or two late. Without the fix nothing re-pins at
  // all, so the gap stays at the band's growth (55px in this fixture, whose band has already grown to 243px) and the poll times out.
  await expect
    .poll(() => page.evaluate(() => {
      const body = document.querySelector<HTMLElement>('.chat-body')!;
      return body.scrollHeight - body.scrollTop - body.clientHeight;
    }), { timeout: 2000, message: 'the transcript must stay pinned to its tail' })
    .toBeLessThan(1);
});
