/**
 * A question form tall enough to hit the pinned layer's cap must leave the drawer's foot alone. The transcript used to carry the form's height as its own
 * bottom padding, which a box cannot shrink below, so it outgrew its slot by ~55px and painted paper over the foot: a half-cut filter under the form. On a
 * phone the foot also goes while the form is open and comes back with the minimised stub. Non-pixel: boxes are read back.
 */
import type { SessionQuestion } from '../../shared/types.js';

import { EPOCH } from './fixtures/epoch.js';
import { FIXTURE_SESSION_ID } from './fixtures/index.js';
import { expect, test } from './harness.js';
import { stage } from './stage.js';

const tallQuestion: SessionQuestion = {
  id: FIXTURE_SESSION_ID,
  pending: {
    questionId: 'q-tall',
    askedAt: new Date(EPOCH).toISOString(),
    headless: true,
    questions: [1, 2, 3].map(n => ({
      header: `Step ${n}`,
      question: 'The merge is resolved and the checks are green. What should happen to the branch now?',
      multiSelect: false,
      options: ['Push and merge', 'Push only', 'Do not push'].map(label => ({
        label, description: 'Push the branch to origin and update the description of its pull request, then stop.'
      }))
    }))
  }
};

for (const { width, footWhileOpen } of [{ width: 375, footWhileOpen: false }, { width: 1280, footWhileOpen: true }]) {
  test(`sessions · daylight · ${width} · a capped question form leaves the transcript in its slot and the foot whole`, async ({ page }) => {
    await stage(page, {
      section: 'sessions', theme: 'daylight', width, contentWidth: 'fixed', query: '?session=' + FIXTURE_SESSION_ID,
      fixtures: { '/api/sessions/:id/question': tallQuestion }
    });
    const foot = page.locator('.chat-foot');
    await expect(page.locator('.qpanel .qp-actions')).toBeAttached();

    const boxes = () => page.evaluate(() => {
      const box = (sel: string) => document.querySelector<HTMLElement>(sel)!;
      const layer = box('.chat-pinned');
      return {
        capped: layer.scrollHeight > layer.clientHeight,
        scrolls: box('.chat-body').scrollHeight > box('.chat-body').clientHeight,
        overrun: box('.chat-body').getBoundingClientRect().bottom - box('.chat-stack').getBoundingClientRect().bottom,
        // The air the newest turn keeps above the panel once the transcript is scrolled to its end.
        air: (() => {
          const body = box('.chat-body');
          body.scrollTop = body.scrollHeight;
          return layer.getBoundingClientRect().top - body.lastElementChild!.getBoundingClientRect().bottom;
        })()
      };
    });

    const open = await boxes();
    expect(open.capped, 'the fixture question must be tall enough to hit the cap').toBe(true);
    expect(open.overrun).toBeLessThan(1);
    expect(open.air).toBeCloseTo(40, 0);
    await expect(foot).toBeVisible({ visible: footWhileOpen });

    await page.getByRole('button', { name: 'Minimise this panel' }).click();
    await expect(foot).toBeVisible();
    // At 1280 the fixture transcript is shorter than the slot the stub leaves, so nothing scrolls and the air is whatever is left over: at least the 40px.
    await expect.poll(async () => {
      const { air, scrolls } = await boxes();
      return scrolls ? Math.round(air) === 40 : air > 40;
    }, { message: 'the pad must follow the stub' }).toBe(true);
  });
}
