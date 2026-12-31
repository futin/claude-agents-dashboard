/**
 * What the dashboard tells the user about where a question goes: held here, or left to the terminal dialog. One home, because the rule has an exception
 * that is easy to leave out (#1046): a session this dashboard started has no terminal dialog, so its question is held at the desk too, and no dialog takes
 * over when nobody answers. The mechanism: `docs/subsystems/remote-answer.md` §Sessions with no dialog.
 *
 * `test/guards/at-desk-text.test.ts` keeps every such sentence in this file, and fails on one here that does not name the exception.
 */

/** The exception, in the one wording every sentence below uses. The guard looks for it. */
export const DASHBOARD_SESSION = 'a session this dashboard started';

/** The switch is on: the plate switch's title, and the hint of Settings › Remote answers. */
export const REMOTE_ON_TEXT = 'On: a question asked while you are away from the keyboard waits here instead of the terminal. At your desk it goes straight '
  + `to the terminal, except from ${DASHBOARD_SESSION}: it has no terminal, so its question waits here too.`;

/** The switch is off: the plate switch's title. */
export const REMOTE_OFF_TEXT = `Off: every question goes to the terminal dialog, except from ${DASHBOARD_SESSION}: it has no terminal, so its question fails `
  + 'and it goes on without an answer.';

/** The hint of Settings › Away after. */
export const AWAY_AFTER_TEXT = 'Keyboard and mouse idle before you count as away from the desk. Below it a question goes straight to the terminal dialog, and '
  + `no question or plan push is sent, whatever the push switches say. The exception is a question from ${DASHBOARD_SESSION}: it waits here, and can push, at `
  + 'the desk too. 0 skips the check entirely.';

/** The hint of Settings › Answer window. */
export const ANSWER_WINDOW_TEXT = 'How long a question or plan stays answerable here, from the moment it is asked. After that the terminal dialog appears '
  + `instead; ${DASHBOARD_SESSION} has none, and is told that nobody answered.`;

/** Why question and plan pushes still wait with "Only when I'm away" off. Settings draws it inside the warning `afkStillGatesRemote` decides on. */
export const AT_DESK_PUSH_TEXT = 'At the desk the remote-answer hooks hand nothing to this dashboard, so there is nothing here to push about. The one exception '
  + `is a question from ${DASHBOARD_SESSION}: it waits here, and pushes, at the desk too.`;
