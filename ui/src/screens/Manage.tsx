import { useNavigate } from 'react-router-dom';
import { Icon, type IconName } from '../components/Icons';
import { ManageAccountsCard } from '../components/ManageAccountsCard';
import { PageHead } from '../components/PageHead';
import { PendingBatch } from '../components/PendingBatch';
import { Row } from '../components/Row';
import { useApp } from '../runtime/store';
import { formatMoney, formatUsd } from '../runtime/format';
import { getTokenMeta } from '../runtime/token-meta';
import { usePartialBalance, useWallet } from '../runtime/views';
import { walletPositionUsd } from '../runtime/financial/lending-balance';
import { hasOpenDispute } from '../runtime/financial/manage-accounts';
import { usdOf } from '../runtime/financial/prices';
import { Identicon } from '../components/Identicon';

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
		{ to: '/assets', icon: 'wallet', title: 'Assets', hint: 'Jurisdiction balance, test money, debts', testId: 'manage-assets' },
		{ to: '/lend', icon: 'bank', title: 'Lending', hint: 'Save with a hub or borrow', testId: 'manage-lend' },
		{ to: '/ownership', icon: 'accounts', title: 'Ownership', hint: 'Board, shares, takeovers', testId: 'manage-ownership' },
		{ to: '/inspector', icon: 'scan', title: 'Inspector', hint: 'Network graph, database, replicas', testId: 'manage-inspector' },
		{ to: '/manage/clauses', icon: 'bolt', title: 'Clause lab', hint: 'Write and compile a clause · experts only', testId: 'manage-clauses' },
	];

	const hasAttention = needsSignature.length > 0 || disputed.length > 0 || settling.length > 0 || debts.length > 0;

	return (
		<div className="screen fade-in">
			<PageHead title="Manage" />
			<PendingBatch wallet={wallet} />
			{hasAttention ? (
				<div className="card" data-testid="attention">
					<h3 className="caps">Needs attention</h3>
					{needsSignature.map(account => (
						<Row
							key={`sign-${account.counterpartyId}`}
							onOpen={() => navigate(`/accounts/${account.counterpartyId}`)}
							testId="attention-sign"
							lead={<Identicon id={account.counterpartyId} />}
							title={`Sign the settlement with ${account.label}`}
							note="They proposed it. Your signature sends it to the network."
						/>
					))}
					{settling.map(account => (
						<Row
							key={`settle-${account.counterpartyId}`}
							onOpen={() => navigate(`/accounts/${account.counterpartyId}`)}
							lead={<Identicon id={account.counterpartyId} />}
							title={`Settlement with ${account.label}`}
							note={account.settlement === 'awaiting_them' ? 'Waiting for their signature.' : account.settlement === 'submitted' ? 'Both signed. It goes out with the batch, then the network confirms it.' : 'Both signed, on its way to the network.'}
						/>
					))}
					{disputed.map(account => (
						<Row
							key={`dispute-${account.counterpartyId}`}
							onOpen={() => navigate(`/accounts/${account.counterpartyId}`)}
							testId="attention-dispute"
							lead={<Identicon id={account.counterpartyId} />}
							title={<>{account.label} <span className="badge st-dispute">dispute</span></>}
							note={
								account.dispute === 'active'
									? 'The time to answer is running.'
									: account.dispute === 'queued'
										? 'It starts when you sign the batch.'
										: account.dispute === 'sent'
											? 'Sent. Waiting for the network to confirm.'
											: 'Starting. Your orders here are withdrawn and payments are stopped.'
							}
						/>
					))}
					{debts.length > 0 ? (
						<Row
							onOpen={() => navigate('/assets')}
							testId="attention-debt"
							title="Your debts"
							note={<>{debts.map(([id, amount]) => `${formatMoney(amount, getTokenMeta(id).decimals)} ${getTokenMeta(id).symbol}`).join(' · ')} owed</>}
						/>
					) : null}
				</div>
			) : null}
			<div className="card">
				{doors.map(door => (
					<Row key={door.to} onOpen={() => navigate(door.to)} testId={door.testId} title={door.title} note={door.hint}
						lead={<span className="resource-ic"><Icon name={door.icon} size={16} /></span>} />
				))}
			</div>
			<div className="two-col">
				<div className="stack" style={{ gap: 16 }}>
					<div className="card" data-testid="manage-position">
						<h3 className="caps">Where your money stands</h3>
						<div className="kv"><span className="k">{partial ? 'Partial balance' : 'Total'}</span><span className="v num">{formatUsd(position.net)}</span></div>
						<div className="kv"><span className="k">Secured on the network</span><span className="v num" style={{ color: 'var(--coll)' }}>{formatUsd(wallet.usd.onchain + wallet.usd.reserve + wallet.usd.secured)}</span></div>
						<div className="kv"><span className="k">At risk, without collateral</span><span className="v num" style={{ color: 'var(--risk)' }}>{formatUsd(wallet.usd.risk)}</span></div>
						<div className="kv"><span className="k">You owe</span><span className="v num">{formatUsd(position.owed)}</span></div>
					</div>
					{!hasAttention ? (
						<div className="card" data-testid="attention">
							<h3 className="caps">Needs attention</h3>
							<p className="note" style={{ marginTop: 8 }}>Nothing waiting on you.</p>
						</div>
					) : null}
				</div>
				<div className="aside">
					<ManageAccountsCard wallet={wallet} />
				</div>
			</div>
		</div>
	);
}
