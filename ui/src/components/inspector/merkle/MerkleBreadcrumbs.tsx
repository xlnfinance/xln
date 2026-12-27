import type { MerkleBreadcrumb } from '@xln/core/node/api/public/runtime-module';
import { parentNodeIdFromBreadcrumbs, shortMerkleHash } from './merkle-helpers';

type MerkleBreadcrumbsProps = Readonly<{
  breadcrumbs: readonly MerkleBreadcrumb[];
  onNavigate: (nodeId: string) => void;
}>;

export function MerkleBreadcrumbs({ breadcrumbs, onNavigate }: MerkleBreadcrumbsProps) {
  const parentId = parentNodeIdFromBreadcrumbs(breadcrumbs);
  return (
    <div className="merkle-crumbs-bar" data-testid="merkle-breadcrumbs">
      <button
        type="button"
        className="btn sm ghost"
        disabled={parentId === null}
        onClick={() => { if (parentId !== null) onNavigate(parentId); }}
        data-testid="merkle-parent-button"
      >
        ↑ Parent
      </button>
      <nav className="merkle-crumbs" aria-label="Merkle node path">
        {breadcrumbs.map((crumb, index) => {
          const isCurrent = index === breadcrumbs.length - 1;
          return (
            <span key={`${crumb.nodeId}:${index}`} className="merkle-crumb-item">
              {index > 0 ? <span className="faint" aria-hidden="true">/</span> : null}
              <button
                type="button"
                className={isCurrent ? 'merkle-crumb active' : 'merkle-crumb'}
                aria-current={isCurrent ? 'location' : undefined}
                onClick={() => onNavigate(crumb.nodeId)}
                title={crumb.hash ? `${crumb.nodeId}\n${crumb.hash}` : crumb.nodeId}
              >
                <span>{crumb.label}</span>
                {crumb.hash ? <span className="mono faint"> {shortMerkleHash(crumb.hash, 6, 3)}</span> : null}
              </button>
            </span>
          );
        })}
      </nav>
    </div>
  );
}
