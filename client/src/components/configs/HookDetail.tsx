import { FileBlock } from './FileBlock';
import type { HookInfo } from '../../../../shared/types';

interface Props {
  hook: HookInfo;
}

/** The label over what the hook runs, by its type. A type not listed here shows no block: the declaring file below holds its details. */
const RUNS: Record<string, string> = { command: 'command', http: 'url', prompt: 'prompt', agent: 'prompt', mcp_tool: 'tool' };

/**
 * Structured hook card — event, matcher, what it runs, and the resolved script's
 * content. The declaring settings/hooks file is no longer behind a bespoke
 * `show file` toggle: it is the same foldable FileBlock every other file on
 * the page gets, so it reads (and folds) like all of them.
 */
export function HookDetail({ hook }: Props) {
  const label = hook.command !== '' && Object.hasOwn(RUNS, hook.type) ? RUNS[hook.type] : null;
  return (
    <>
      <div className="mdetail-head">
        <span className="mitem-name">{hook.event}</span>
        <span className="msrc">{hook.matcher ?? 'all tools'}</span>
        <span className={hook.source.startsWith('plugin:') ? 'msrc plugin' : 'msrc'}>{hook.source}</span>
        {hook.type !== 'command' || label === null ? <span className="msrc">{hook.type}</span> : null}
      </div>
      {label !== null ? (
        <>
          <div className="mdetail-label">{label}</div>
          <pre className="mgmt-file mgmt-cmd">{hook.command}</pre>
        </>
      ) : null}
      {hook.scriptPath !== null ? (
        <>
          <div className="mdetail-label">script</div>
          <FileBlock path={hook.scriptPath} kind="text" />
        </>
      ) : null}
      <div className="mdetail-label">declared in</div>
      <FileBlock path={hook.declaredIn} kind="json" />
    </>
  );
}
