import { useEffect, useMemo, useRef, useState } from 'react';

import { DetailPane } from './DetailPane';
import { ItemList } from './ItemList';
import { TypeColumn } from './TypeColumn';
import { useProjectScope } from '../../hooks/useConfigs';
import { scopeLabel, useConfigsScope } from '../../hooks/useConfigsScope';
import { useNarrow } from '../../hooks/useNarrow';
import { usePersistedState } from '../../hooks/usePersistedState';
import { buildEntries, filterEntries } from '../../lib/configsEntries';
import { revealPane } from '../../lib/revealPane';

/**
 * Claude Configs section — read-only browser over Claude config, drawn as the three
 * columns of DESIGN.md §8.5: type | item | file.
 *
 * The scope is *not* here: it is the rail's sub-nav (`SideRail`), and this view
 * reads it — plus the one `/api/configs` fetch that feeds both — out of
 * `ConfigsScopeProvider`. The band names the scope and spells out its path,
 * since the rail only carries the label.
 *
 * Everything that can go stale resolves during render rather than in an effect:
 * a persisted scope whose project aged out (in the provider), a selection whose
 * key is not in this scope, and a picked type the filter emptied. Default
 * export: loaded via React.lazy so the sessions bundle stays unchanged.
 */
export default function ConfigsView() {
  const { index, loading, error, projects, scope, refreshKey, refresh } = useConfigsScope();
  // The open item persists beside the scope and type, so a reload reopens its file column; a key the scope no longer holds resolves to nothing below.
  const [selectedKey, setSelectedKey] = usePersistedState<string | null>('configs.item', null);
  const [filter, setFilter] = useState('');
  const grid = useRef<HTMLDivElement>(null);
  // Set by a pick in the list, spent by the effect that scrolls to it.
  const revealPick = useRef(false);
  const narrow = useNarrow();
  // Which type the columns are showing — persisted like the section's other
  // state, resolved below so a filter that empties it cannot strand the page.
  const [typeSel, setTypeSel] = usePersistedState<string>('configs.type', 'Skills');

  const projectScope = useProjectScope(scope === 'global' ? null : scope, refreshKey);
  const config = scope === 'global' ? (index !== null ? index.global : null) : projectScope;

  const allGroups = useMemo(() => (config !== null ? buildEntries(config) : []), [config]);
  // One list drives both list columns: the type column's counts are the
  // filter's counts, and the item card draws whichever of these is picked.
  // `filterEntries` returns the groups unchanged for an empty query, so the
  // only extra job here is dropping types with nothing in them.
  const groups = useMemo(
    () => filterEntries(allGroups, filter).filter(g => g.entries.length > 0),
    [allGroups, filter]
  );

  // A filter that empties the picked type falls back to the first type still
  // standing rather than showing an empty card; nothing at all → null, and the
  // item card says so.
  const type = groups.some(g => g.title === typeSel) ? typeSel : (groups[0]?.title ?? null);
  const group = groups.find(g => g.title === type) ?? null;
  // Unfiltered population of the picked type, for the card's "n of m" subtitle.
  const total = allGroups.find(g => g.title === type)?.entries.length ?? 0;

  // Selection is derived: a key that no longer exists in this scope (scope
  // switch, refresh) resolves to null — and with the file column drawn only
  // when something is selected, the column then simply disappears.
  const selected = useMemo(() => {
    if (selectedKey === null) return null;
    for (const g of allGroups) {
      const hit = g.entries.find(e => e.key === selectedKey);
      if (hit !== undefined) return { entry: hit, groupTitle: g.title };
    }
    return null;
  }, [allGroups, selectedKey]);

  // Stacked single-column, column 3 opens *below* both lists — far enough down
  // that picking an item looks like it did nothing. Bring it up — from an effect,
  // since the column is not mounted yet when the click handler runs. Deselecting
  // (clicking the open row again) unmounts the column, so there is nothing to
  // scroll to.
  useEffect(() => {
    // Only a pick scrolls. The key alone cannot say there was one: it is persisted, so it is also there on a return to the section, and it follows other tabs.
    if (!revealPick.current) return;
    revealPick.current = false;
    revealPane(grid.current?.querySelector('.mdetail'), narrow);
    // Not on `narrow`: crossing the breakpoint must not scroll.
  }, [selectedKey]);

  if (loading && index === null) return <div className="mgmt-empty">loading config…</div>;
  if (index === null) return <div className="mgmt-empty off">couldn't load configs data</div>;

  const here = scopeLabel(scope, projects);

  return (
    <>
      {/* The band is two rows, not one row with a two-line left half: the title
          and ↻ centre on each other, and the line runs the full width under
          them. The pill stays neutral — the green `.set-scope` fill means
          "every device" on Settings and would lie about a config scope. */}
      <div className="mgmt-bar">
        <div className="mgmt-bandrow">
          <span className="mgmt-title">
            {/* Name and path are two spans, not a text node plus a pill: on the
                phone the title is a flex column so the pill drops to its own
                line, and the path needs an element of its own to be the one
                that ellipsises when it is longer than the screen. */}
            <span className="n">Claude Configs · {here.name}</span>
            <span className="set-scope"><i aria-hidden="true" /><span className="p">{here.path}</span></span>
          </span>
          {error ? <span className="off">scan failed — showing last snapshot</span> : null}
          {/* Glyph only, the same `.icon-refresh` atom the Analytics band uses:
              the word beside it left the ↻ two characters of room once the
              scope path shares the line. */}
          <button className="icon-refresh" onClick={refresh} title="Reload">↻</button>
        </div>
        <div className="mgmt-sub">
          Every skill, agent, command, rule, hook, memory file, settings file and installed plugin
          in this scope. Read-only — nothing here is ever written, and config changes over days, so
          this section does not poll.
        </div>
      </div>
      <div className={selected !== null ? 'mgmt' : 'mgmt pair'} ref={grid}>
        <TypeColumn groups={groups} selected={type} onSelect={setTypeSel} />
        {config === null ? (
          <div className="mgmt-list"><div className="mgmt-empty">loading scope…</div></div>
        ) : scope !== 'global' && config.error === true ? (
          <div className="mgmt-list"><div className="mgmt-empty off">couldn't load this project's config — ↻ to retry</div></div>
        ) : (
          <ItemList
            group={group}
            type={type}
            total={total}
            filter={filter}
            onFilter={setFilter}
            selectedKey={selected !== null ? selected.entry.key : null}
            /* clicking the open item closes it — the only way back to two
               columns once the third has arrived */
            onSelect={e => {
              const opens = e.key !== selectedKey;
              revealPick.current = opens;
              setSelectedKey(opens ? e.key : null);
            }}
          />
        )}
        {selected !== null && <DetailPane entry={selected.entry} groupTitle={selected.groupTitle} />}
      </div>
    </>
  );
}
