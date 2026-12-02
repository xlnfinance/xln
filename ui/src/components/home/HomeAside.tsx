import { useNavigate } from 'react-router-dom';
import { CopyId } from '../CopyId';
import { Icon, type IconName } from '../Icons';
import { AccountRow } from './Balances';
import { RecoveryCoverageCard } from './RecoveryCoverageCard';
import type { TokenTotals, WalletView } from '../../runtime/views';

/** Focused right column: security & watchtower pulse, connected channels, quick navigation, Entity ID. */
export function HomeAside({
  wallet,
  onConnect,
}: {
  wallet: WalletView;
  token: TokenTotals | undefined;
  onConnect: () => void;
}) {
  const navigate = useNavigate();
  const disputedCount = wallet.accounts.filter(account => account.disputed).length;
  const resources: Array<{ to: string; icon: IconName; title: string; hint: string }> = [
    { to: '/sovereignty', icon: 'shield', title: 'Security & Watchtower', hint: 'Keys, proofs, disputes' },
    { to: '/lend', icon: 'bank', title: 'Lending & Savings', hint: 'Hub facilities & term loans' },
    { to: '/assets', icon: 'wallet', title: 'Assets & Reserve', hint: 'On-chain deposits & withdrawals' },
    { to: '/ownership', icon: 'accounts', title: 'Ownership', hint: 'Board, shares, governance' },
  ];

  return (
    <aside className="dash-aside" aria-label="Wallet details">
      <RecoveryCoverageCard accountCount={wallet.accounts.length} disputedCount={disputedCount} />

      <section className="side-card wallet-connections" data-testid="home-accounts">
        <div className="side-head">
          <h3 className="side-title">Connected accounts</h3>
          <span className="side-count num">{wallet.accounts.length}</span>
        </div>
        <div className="side-box">
          {wallet.accounts.map((account, index) => (
            <AccountRow
              key={account.counterpartyId}
              account={account}
              first={index === 0}
              onClick={() => navigate(`/accounts/${account.counterpartyId}`)}
            />
          ))}
          <button type="button" className="btn quiet sm" onClick={onConnect} data-testid="home-open-account">
            Connect another account
          </button>
        </div>
      </section>

      <section className="side-card">
        <h3 className="side-title">Modules</h3>
        <div className="resources">
          {resources.map(resource => (
            <button key={resource.to} type="button" className="resource" onClick={() => navigate(resource.to)}>
              <span className="resource-ic">
                <Icon name={resource.icon} size={15} />
              </span>
              <span>
                {resource.title}
                <span className="s">{resource.hint}</span>
              </span>
            </button>
          ))}
        </div>
      </section>

      <section className="side-card wallet-id">
        <h3 className="side-title">Entity ID</h3>
        <div className="id-box">
          <CopyId value={wallet.entityId} label="Entity ID" full />
          <Icon name="copy" size={14} />
        </div>
      </section>
    </aside>
  );
}
