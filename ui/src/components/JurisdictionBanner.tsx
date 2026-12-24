import { getJurisdictionBadgeInfo } from '@xln/frontend/lib/utils/identity/jurisdictionBadge';
import { useApp } from '../runtime/store';
import { setTourActive, useTour } from '../tour/progress';
import { chainSyncText } from '../runtime/chain-catchup';
import type { WalletView } from '../runtime/views';
import '@xln/frontend/lib/utils/identity/jurisdiction-theme.css';

export function JurisdictionBanner({ wallet }: { wallet: WalletView }) {
  const touring = useTour(s => s.active);
  const chainSync = useApp(s => s.chainSync);
  const network = wallet.frame?.activeEntity?.core?.config.jurisdiction;
  const badge = getJurisdictionBadgeInfo(network?.name ?? wallet.jurisdiction, network?.chainId);
  return (
    <aside className="jurisdiction-banner" data-testid="jurisdiction-banner" aria-label="Active jurisdiction">
      <div className="jurisdiction-heading">
        <span>
          Network · <strong>{badge?.name ?? 'Loading network…'}</strong>
        </span>
        {network?.chainId !== undefined && <span data-testid="jurisdiction-chain">Chain {network.chainId}</span>}
        <button
          type="button"
          data-testid="wallet-tutorial"
          onClick={() => setTourActive(!touring)}
        >
          {touring ? 'Close tutorial' : 'Tutorial'}
        </button>
      </div>
      {chainSync.map((view, index) => (
        <p
          key={index}
          className={`state ${view.state === 'syncing' ? 'st-inflight' : 'st-dispute'}`}
          role="status"
          data-testid="chain-sync"
          data-state={view.state}
        >
          {chainSyncText(view)}
        </p>
      ))}
      <details className="jurisdiction-stack" data-testid="jurisdiction-stack">
        <summary>Network details</summary>
        <p>This Jurisdiction enforces the rules. Each stack has its own contracts and governance.</p>
        <p>
          Depository · <code>{network?.depositoryAddress || 'Not loaded'}</code>
        </p>
        <p>
          Entity Provider · <code>{network?.entityRegistryAddress || 'Not loaded'}</code>
        </p>
      </details>
    </aside>
  );
}
