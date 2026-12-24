import { useNavigate } from 'react-router-dom';
import { Icon, type IconName } from '../components/Icons';
import { ManageAccountsCard } from '../components/ManageAccountsCard';
import { PageHead } from '../components/PageHead';
import { PendingBatch } from '../components/PendingBatch';
import { useApp } from '../runtime/store';
import { formatMoney, formatUsd } from '../runtime/format';
import { getTokenMeta } from '../runtime/token-meta';
import { usePartialBalance, useWallet } from '../runtime/views';
import { walletPositionUsd } from '../runtime/financial/lending-balance';
import { hasOpenDispute } from '../runtime/financial/manage-accounts';
import { usdOf } from '../runtime/financial/prices';

/**
 * Everything on the SvelteKit main page that is not paying, receiving or
 * trading: on-chain batch, accounts needing attention (signatures, disputes),
 * debts, and the doors to assets, lending and ownership.
 */
export function Manage() {
	const navigate = useNavigate();
	const entityId = useApp(s => s.activeEntityId);
	const wallet = useWallet(entityId);
	const partial = usePartialBalance(wallet);
	const position = walletPositionUsd(wallet, usdOf);
	const debts = [...(wallet.frame?.activeEntity?.core.debtTotals.outgoing ?? [])].filter(([, amount]) => amount > 0n);
	const needsSignature = wallet.accounts.filter(account => account.settlement === 'awaiting_you');
	const settling = wallet.accounts.filter(account => account.settlement !== 'none' && account.settlement !== 'awaiting_you');
	const disputed = wallet.accounts.filter(hasOpenDispute);

	const doors: Array<{ to: string; icon: IconName; title: string; hint: string; testId: string }> = [
		{ to: '/sovereignty', icon: 'shield', title: 'Security and recovery', hint: 'Keys, backups, what is at risk', testId: 'manage-sovereignty' },
		{ to: '/move', icon: 'arrow', title: 'Move', hint: 'Jurisdiction ↔ Reserve ↔ Account', testId: 'manage-move' },
		{ to: '/assets', icon: 'wallet', title: 'Assets', hint: 'Jurisdiction, faucets, debts', testId: 'manage-assets' },
		{ to: '/lend', icon: 'bank', title: 'Lending', hint: 'Lend to a hub pool or borrow', testId: 'manage-lend' },
		{ to: '/ownership', icon: 'accounts', title: 'Ownership', hint: 'Board, shares, takeovers', testId: 'manage-ownership' },
	];

	const hasAttention = needsSignature.length > 0 || disputed.length > 0 || settling.length > 0 || debts.length > 0;

	return (
		<div className="screen fade-in">
			<PageHead
				title="Manage"
				eyebrow={`Wallet${wallet.jurisdiction ? ` · ${wallet.jurisdiction}` : ''}`}
				sub="Keys, collateral, jurisdiction funds and everything that is not a payment."
			/>
			<PendingBatch wallet={wallet} />
			{hasAttention ? (
				<div className="card" data-testid="attention" style={{ marginBottom: 16 }}>
					<h3 className="caps">Needs attention</h3>
					{needsSignature.map(account => (
						<button key={`sign-${account.counterpartyId}`} type="button" className="row tappable" onClick={() => navigate(`/accounts/${account.counterpartyId}`)} data-testid="attention-sign">
							<span className="rt">
								<span className="tx">
									<span className="t">Sign the settlement with {account.label}</span>
									<span className="s">They proposed; your signature sends it to Jurisdiction.</span>
								</span>
								<span className="chev">
									<Icon name="chevronRight" size={16} />
								</span>
							</span>
						</button>
					))}
					{settling.map(account => (
						<button key={`settle-${account.counterpartyId}`} type="button" className="row tappable" onClick={() => navigate(`/accounts/${account.counterpartyId}`)}>
							<span className="rt">
								<span className="tx">
									<span className="t">Settlement with {account.label}</span>
									<span className="s">{account.settlement === 'awaiting_them' ? 'Waiting for their signature.' : account.settlement === 'submitted' ? 'Both signed. It goes out with the batch, then the Jurisdiction confirms it.' : 'Both signed, going to Jurisdiction.'}</span>
								</span>
								<span className="chev">
									<Icon name="chevronRight" size={16} />
								</span>
							</span>
						</button>
					))}
					{disputed.map(account => (
						<button key={`dispute-${account.counterpartyId}`} type="button" className="row tappable" onClick={() => navigate(`/accounts/${account.counterpartyId}`)} data-testid="attention-dispute">
							<span className="rt">
								<span className="tx">
									<span className="t">
										<span className="state st-dispute">dispute</span> {account.label}
									</span>
									<span className="s">
										{account.dispute === 'active'
											? 'Jurisdiction challenge window open.'
											: account.dispute === 'queued'
												? 'Dispute start waits in your batch.'
												: account.dispute === 'sent'
													? 'Dispute start sent; waiting for the Jurisdiction.'
													: 'Preparing: orders withdrawn, traffic frozen.'}
									</span>
								</span>
								<span className="chev">
									<Icon name="chevronRight" size={16} />
								</span>
							</span>
						</button>
					))}
					{debts.length > 0 ? (
						<button type="button" className="row tappable" onClick={() => navigate('/assets')} data-testid="attention-debt">
							<span className="rt">
								<span className="tx">
									<span className="t">Debts on the Depository</span>
									<span className="s">
										{debts.map(([id, amount]) => `${formatMoney(amount, getTokenMeta(id).decimals)} ${getTokenMeta(id).symbol}`).join(' · ')} owed
									</span>
								</span>
								<span className="chev">
									<Icon name="chevronRight" size={16} />
								</span>
							</span>
						</button>
					) : null}
				</div>
			) : null}
			<div className="doors">
				{doors.map(door => (
					<button key={door.to} type="button" className="door" onClick={() => navigate(door.to)} data-testid={door.testId}>
						<span className="resource-ic">
							<Icon name={door.icon} size={16} />
						</span>
						<span>
							<span className="t">{door.title}</span>
							<span className="s" style={{ display: 'block' }}>{door.hint}</span>
						</span>
					</button>
				))}
			</div>
			<div className="two-col">
				<div className="stack" style={{ gap: 20 }}>
					<div className="card" data-testid="manage-position">
						<h3 className="caps">Where your money stands</h3>
						<div className="kv"><span className="k">{partial ? 'Partial balance' : 'Total'}</span><span className="v num">{formatUsd(position.net)}</span></div>
						<div className="kv"><span className="k">Backed in Depository</span><span className="v num" style={{ color: 'var(--coll)' }}>{formatUsd(wallet.usd.onchain + wallet.usd.reserve + wallet.usd.secured)}</span></div>
						<div className="kv"><span className="k">At risk · unbacked</span><span className="v num" style={{ color: 'var(--risk)' }}>{formatUsd(wallet.usd.risk)}</span></div>
						<div className="kv"><span className="k">You owe</span><span className="v num">{formatUsd(position.owed)}</span></div>
					</div>
					{!hasAttention ? (
						<div className="card" data-testid="attention">
							<h3 className="caps">Needs attention</h3>
							<p className="note" style={{ marginTop: 8 }}>Nothing waiting on you.</p>
						</div>
					) : null}
					<div className="card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
						<div>
							<strong>Graph &amp; DB Inspector</strong>
							<span className="note" style={{ display: 'block', marginTop: 2 }}>Network graph, IndexedDB / WAL, replicas &amp; bytecode</span>
						</div>
						<button type="button" className="btn quiet sm" onClick={() => navigate('/inspector')} data-testid="manage-inspector">
							Open →
						</button>
					</div>
					<div className="card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
						<div>
							<strong>Clause lab</strong>
							<span className="note" style={{ display: 'block', marginTop: 2 }}>Experimental delta clauses · experts only</span>
						</div>
						<button type="button" className="btn quiet sm" onClick={() => navigate('/manage/clauses')} data-testid="manage-clauses">
							Open →
						</button>
					</div>
				</div>
				<div className="aside">
					<ManageAccountsCard wallet={wallet} />
				</div>
			</div>
		</div>
	);
}
