import { useMemo, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { hubInviteHref, readHubInvitation } from './invoice-checkout';
import { CopyId } from '../components/CopyId';
import { OpenAccountSheet } from '../components/home/OpenAccountSheet';
import { Icon } from '../components/Icons';
import { ManageAccountsCard } from '../components/ManageAccountsCard';
import { PageHead } from '../components/PageHead';
import { useI18n } from '../i18n/useI18n';
import { Row } from '../components/Row';
import { useApp } from '../runtime/store';
import { formatMoney, formatUsd } from '../runtime/format';
import { getTokenMeta } from '../runtime/token-meta';
import { usePartialBalance, useWallet } from '../runtime/views';
import { walletPositionUsd } from '../runtime/financial/lending-balance';
import { hasOpenDispute } from '../runtime/financial/manage-accounts';
import { usdOf } from '../runtime/financial/prices';
import { MoneyTerm } from '../components/MoneyTerm';
import { Identicon } from '../components/Identicon';

/** Every account and what waits for a person in one of them. */
export function Manage() {
	const { t } = useI18n();
	const navigate = useNavigate();
	const [opening, setOpening] = useState(false);
	const entityId = useApp(s => s.activeEntityId);
	const wallet = useWallet(entityId);
	const { hash } = useLocation();
	const invited = /^#invite\//i.test(hash);
	const invitation = useMemo(() => readHubInvitation(hash), [hash]);
	const inviteHref = hubInviteHref(wallet);
	const closeAccount = () => {
		setOpening(false);
		if (invited) navigate('/manage', { replace: true });
	};
	const partial = usePartialBalance(wallet);
	const position = walletPositionUsd(wallet, usdOf);
	const debts = [...(wallet.frame?.activeEntity?.core.debtTotals.outgoing ?? [])].filter(([, amount]) => amount > 0n);
	const needsSignature = wallet.accounts.filter(account => account.settlement === 'awaiting_you');
	const settling = wallet.accounts.filter(account => account.settlement !== 'none' && account.settlement !== 'awaiting_you');
	const disputed = wallet.accounts.filter(hasOpenDispute);

	const hasAttention = needsSignature.length > 0 || disputed.length > 0 || settling.length > 0 || debts.length > 0;

	return (
		<div className="screen fade-in">
			<PageHead title={t('manage.accounts')} actions={<>
				<Link className="btn" to="/move" data-testid="manage-move"><Icon name="arrow" size={16} />Move</Link>
				<button type="button" className="btn primary" disabled={invited} onClick={() => setOpening(true)} data-testid="manage-open-account"><Icon name="plus" size={16} />Open an Account</button>
			</>} />
			{inviteHref && (
				<CopyId value={inviteHref} label="Account invitation" text="Copy link to open an account with me" className="btn quiet sm" />
			)}
			{invited && !invitation && (
				<p className="notice" role="alert">
					This account invitation is incomplete or invalid. Ask the hub for a new link.{' '}
					<button type="button" className="btn quiet sm" onClick={closeAccount}>Dismiss</button>
				</p>
			)}
			<ManageAccountsCard wallet={wallet} />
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
							note={account.settlement === 'awaiting_them' ? 'Waiting for their signature.' : account.settlement === 'submitted' ? 'Both signed. It goes out with the J-batch, then the network confirms it.' : 'Both signed, on its way to the network.'}
						/>
					))}
					{disputed.map(account => (
						<Row
							key={`dispute-${account.counterpartyId}`}
							onOpen={() => navigate(`/accounts/${account.counterpartyId}`)}
							testId="attention-dispute"
							lead={<Identicon id={account.counterpartyId} />}
							title={`Dispute with ${account.label}`}
							note={
								account.dispute === 'active'
									? 'The time to answer is running.'
									: account.dispute === 'queued'
										? 'It starts when you sign the J-batch.'
										: account.dispute === 'sent'
											? 'Sent. Waiting for the Jurisdiction to confirm.'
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
			) : (
				<p className="note" data-testid="attention">Nothing waits for you.</p>
			)}
			<div className="card" data-testid="manage-position">
				<h3 className="caps">Where your money stands</h3>
				<div className="kv"><span className="k">{partial ? 'Partial balance' : 'Total'}</span><span className="v num">{formatUsd(position.net)}</span></div>
				<div className="kv"><span className="k"><MoneyTerm word="network" /></span><span className="v num" style={{ color: 'var(--coll)' }}>{formatUsd(wallet.usd.onchain + wallet.usd.reserve + wallet.usd.secured)}</span></div>
				<div className="kv"><span className="k"><MoneyTerm word="unsecured" /></span><span className="v num" style={{ color: 'var(--risk)' }}>{formatUsd(position.unsecured)}</span></div>
				<div className="kv"><span className="k">You owe</span><span className="v num">{formatUsd(position.owed)}</span></div>
			</div>
			{invitation || (opening && !invited) ? (
				<OpenAccountSheet key={hash} wallet={wallet} invitation={invitation} onClose={closeAccount} />
			) : null}
		</div>
	);
}
