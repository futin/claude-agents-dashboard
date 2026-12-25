/**
 * stop-signals.ts — the signals that stop the server. Node ends on each of them without an `exit` event, so whatever hooks `exit` (the routine owner claim,
 * a sign-in in progress, the git children of `git-fetch.ts`) runs only because the handler here calls `process.exit`. SIGHUP is the closed terminal window.
 */

/** On each stop signal: `stop`, then exit with the code a shell reports for that signal. */
export function hookStopSignals(stop: () => void): void {
  const onSignal = (code: number) => (): void => {
    stop();
    process.exit(code);
  };
  process.once('SIGINT', onSignal(130));
  process.once('SIGTERM', onSignal(143));
  process.once('SIGHUP', onSignal(129));
}
