/**
 * answerWindow.ts — when the Settings answer window outgrows the hook timeout `scripts/install-hooks.sh` installs. Plain TS, no React, so `test/` imports it.
 *
 * The client cannot import `scripts/` at runtime, so `HOOK_TIMEOUT_SECS` is a copy of the installer's 630, pinned to its `ENTRIES` rows for
 * `ask-remote.sh`, `plan-remote.sh` and `stop-notify.sh` by `test/hooks/answer-window.test.ts`.
 */

/** The `timeout` `install-hooks.sh` gives the three holding hooks. */
export const HOOK_TIMEOUT_SECS = 630;

/** The headroom the hooks ask for above the answer window, so the CLI never kills a hook mid-hold. */
export const HOOK_TIMEOUT_MARGIN_SECS = 15;

/** The longest answer window the installed timeout covers: 615 s. */
export const MAX_COVERED_ANSWER_SECS = HOOK_TIMEOUT_SECS - HOOK_TIMEOUT_MARGIN_SECS;

/** True when `answerSecs` plus the margin exceeds the installed hook timeout, i.e. the person must raise the hook's `timeout` by hand. */
export function needsHookTimeoutRaise(answerSecs: number): boolean {
  return answerSecs + HOOK_TIMEOUT_MARGIN_SECS > HOOK_TIMEOUT_SECS;
}

/** The hook `timeout` an answer window of `answerSecs` needs. */
export function requiredHookTimeout(answerSecs: number): number {
  return answerSecs + HOOK_TIMEOUT_MARGIN_SECS;
}
