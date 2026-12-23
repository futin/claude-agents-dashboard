import type { EmptyState as Empty, FilterKey } from '../../lib/filterSort';

const FILTER_LABEL: Record<FilterKey, string> = {
  projects: 'project',
  statuses: 'status',
  window: 'activity window'
};

/** "project", "project and status", "project, status and activity window". */
function joinLabels(keys: FilterKey[]): string {
  const labels = keys.map(k => FILTER_LABEL[k]);
  if (labels.length < 2) return labels.join('');
  return labels.slice(0, -1).join(', ') + ' and ' + labels[labels.length - 1];
}

/**
 * What every view shows in place of its body while there is nothing to draw.
 * Filters that emptied the list are named and given an exit, and so is the
 * account picked in the header; anything else is the server's lookback, which
 * is the only case the original wording was ever true for (see view-persistence.md).
 */
export function EmptyState({ loading, failed, empty, onClearFilters, account }: {
  loading: boolean;
  /** The server answered with a failed scan and there is no good snapshot to show yet — said instead of "Loading…". */
  failed?: boolean;
  empty: Empty | null;
  onClearFilters: () => void;
  /** The account picked in the header, which can be the only reason there is nothing here. */
  account?: {
    name: string;
    /** A project filter is on. The server applies it too, so an empty answer cannot say which of the two emptied it. */
    inProjects: boolean;
    onShowAll: () => void;
  };
}) {
  if (loading) {
    return (
      <div className="s-card empty">
        <div className="e">◌</div>
        {failed ? 'The session scan failed on the server — retrying every refresh.' : 'Loading…'}
      </div>
    );
  }
  const hidden = empty && !empty.payloadEmpty && empty.culprits.length > 0;
  return (
    <div className="s-card empty">
      <div className="e">◌</div>
      {hidden ? (
        <>
          {empty.total === 1
            ? `The only session is hidden by the ${joinLabels(empty.culprits)} filter`
            : `All ${empty.total} sessions are hidden by the ${joinLabels(empty.culprits)} filter`}
          {empty.culprits.length > 1 ? 's.' : '.'}
          <div><button type="button" className="clear-filters" onClick={onClearFilters}>Clear filters</button></div>
        </>
      ) : account ? (
        <>
          {account.inProjects
            ? `No recent sessions on ${account.name} match the project filter.`
            : `No recent sessions on ${account.name} in the lookback window.`}
          <div>
            {account.inProjects && <button type="button" className="clear-filters" onClick={onClearFilters}>Clear filters</button>}
            <button type="button" className="clear-filters" onClick={account.onShowAll}>Show all accounts</button>
          </div>
        </>
      ) : 'No recent sessions in the lookback window.'}
    </div>
  );
}
