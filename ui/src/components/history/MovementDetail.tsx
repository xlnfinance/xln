import { CurrentCrossOrder } from './CurrentCrossOrder';
import { CopyId } from '../CopyId';
import { downloadJson } from './export';
import { displayEntityName, formatClock, formatExactMoney, movementParty } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import { useApp } from '../../runtime/store';
import { stateClass, stateWord, useMovementAmount } from './ActivityRow';
import type { Movement } from '../../runtime/financial/movements';
import type { BatchRow } from '../../runtime/financial/batches';
import { Identicon } from '../Identicon';

const feeLine = ({ fee, kind, direction, events }: Movement): string | null => {
	if (fee) return fee.amount === 0n ? 'Free' : `${formatExactMoney(fee.amount, getTokenMeta(fee.tokenId).decimals)} ${getTokenMeta(fee.tokenId).symbol}`;
	if (kind === 'payment' && direction === 'in') return null;
	// Only a command of the person makes a transaction of the person; a direct transfer has no record in the Runtime at
	// all. Whatever the chain reported on its own was paid for by somebody else.
	if (kind === 'onchain') return events.every(event => event.source === 'runtime_input') ? 'Jurisdiction fee, paid from your own address' : null;
	return kind === 'payment' || kind === 'swap' ? 'Not recorded' : null;
};

/** The chain names the account that money came into, never who sent it. */
const partyLabel = ({ kind, hopOnly, direction, events }: Movement): string => {
	if (kind === 'payment' && hopOnly) return 'Through';
	if (direction === 'out') return 'To';
	return direction === 'in' && !events.some(event => event.rawType === 'AccountReceived') ? 'From' : 'With';
};

/** Why it failed and what to do now. The row cuts this sentence, so the opened record says all of it, in Simple too. */
const failureOf = ({ tone, detail }: Movement): string => (tone === 'failed' ? detail : '');

/** Frames and hashes prove the record; only Pro shows them. The copied and downloaded record always carries them. */
function ProofRows({ movement }: { movement: Movement }) {
	return (
		<>
			<div className="kv">
				<span className="k">Frame</span>
				<span className="v num">#{movement.height.toLocaleString('en-US')} · {movement.events.length} {movement.events.length === 1 ? 'entry' : 'entries'}</span>
			</div>
			{movement.hash ? (
				<div className="kv">
					<span className="k">Hash / identifier</span>
					<span className="v"><CopyId value={movement.hash} label="Hash / identifier" /></span>
				</div>
			) : null}
			{movement.detail && !failureOf(movement) ? (
				<div className="kv">
					<span className="k">Detail</span>
					<span className="v" style={{ fontWeight: 400 }}>{movement.detail}</span>
				</div>
			) : null}
		</>
	);
}

/** What a batch did, one line for each thing, and where the network keeps it. */
function BatchRows({ batch }: Pick<BatchRow, 'batch'>) {
	const rows = [['Network', batch.network], ['Block', batch.block?.toLocaleString('en-US')], ['Number', batch.nonce === null ? undefined : String(batch.nonce)]] as const;
	return (
		<>
			{batch.lines.length > 0 ? (
				<div className="kv stack">
					<span className="k">Inside</span>
					<ul className="v batch-inside" data-testid="batch-inside">{batch.lines.map((line, index) => <li key={index}>{line}</li>)}</ul>
				</div>
			) : null}
			{rows.map(([label, value]) => (value ? <div className="kv" key={label}><span className="k">{label}</span><span className="v num">{value}</span></div> : null))}
		</>
	);
}

function copyText(movement: Movement, party: string, amount: string | null, fee: string | null): void {
	const lines = [
		`${movement.title}${party ? ` ${party}` : ''}${amount ? ` · ${amount}` : ''}`,
		movement.note ? `For: ${movement.note}` : '',
		fee ? `Fee: ${fee}` : '',
		`State: ${stateWord(movement)}`,
		failureOf(movement) ? `Reason: ${movement.detail}` : '',
		movement.timestamp ? `When: ${new Date(movement.timestamp).toISOString()}` : '',
		movement.txHash ? `Transaction: ${movement.txHash}` : '',
		`Frame: #${movement.height}`,
		movement.hash ? `Hash / identifier: ${movement.hash}` : '',
		'Activity record · xln',
	].filter(Boolean);
	void navigator.clipboard?.writeText(lines.join('\n'));
}

export function MovementDetail({ movement, names, entityId }: { movement: Movement | BatchRow; names: Map<string, string>; entityId: string }) {
	const proMode = useApp(s => s.proMode);
	const orderId = movement.events.find(event => event.type === 'cross_swap' && event.orderId)?.orderId;
	const amount = useMovementAmount(movement, true);
	const party = movementParty(movement, names);
	const batch = 'batch' in movement ? movement.batch : null;
	const fee = batch ? 'Not recorded' : feeLine(movement);
	return (
		<div data-testid="activity-receipt" data-movement-id={movement.id}>
			{orderId && <CurrentCrossOrder key={`${entityId}:${orderId}`} entityId={entityId} orderId={orderId} />}
			{orderId && <div className="caps" style={{ marginTop: 16 }}>What was recorded</div>}
			<div className="rcpt" style={{ textAlign: 'left', padding: 0 }}>
				<div className="caps">
					{movement.title} · <span className={stateClass(movement.tone)}>{stateWord(movement)}</span>
				</div>
				<div className="a num" style={{ fontSize: 30, marginTop: 10, overflowWrap: 'anywhere' }}>{amount ?? movement.title}</div>
			</div>
			<div>
				{failureOf(movement) ? (
					<div className="kv stack">
						<span className="k">Reason</span>
						<span className="v" style={{ fontWeight: 400, overflowWrap: 'anywhere' }} data-testid="movement-reason">{movement.detail}</span>
					</div>
				) : null}
				{batch ? <BatchRows batch={batch} /> : null}
				{movement.counterpartyId ? (
					<div className="kv">
						<span className="k">{partyLabel(movement)}</span>
						<span className="v">
							<Identicon id={movement.counterpartyId} size="line" /> {displayEntityName(names, movement.counterpartyId)} <CopyId value={movement.counterpartyId} label="Entity id" head={8} tail={4} />
						</span>
					</div>
				) : null}
				{movement.address ? (
					<div className="kv stack">
						<span className="k">To address</span>
						<span className="v" style={{ overflowWrap: 'anywhere' }}><CopyId value={movement.address} label="Address" full /></span>
					</div>
				) : null}
				{movement.viaId ? (
					<div className="kv">
						<span className="k">Via</span>
						<span className="v"><Identicon id={movement.viaId} size="line" /> {displayEntityName(names, movement.viaId)}</span>
					</div>
				) : null}
				{movement.note && !batch ? (
					<div className="kv">
						<span className="k">Note</span>
						<span className="v" style={{ fontWeight: 400, overflowWrap: 'anywhere' }}>{movement.note}</span>
					</div>
				) : null}
				{fee ? (
					<div className="kv">
						<span className="k">Fee</span>
						<span className="v num" data-testid="movement-fee">{fee}</span>
					</div>
				) : null}
				<div className="kv">
					<span className="k">Time</span>
					<span className="v mono" style={{ color: 'var(--ink-2)' }}>
						{movement.timestamp ? `${new Date(movement.timestamp).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${formatClock(movement.timestamp)}` : '—'}
					</span>
				</div>
				{movement.txHash ? (
					<div className="kv">
						<span className="k">Transaction</span>
						<span className="v"><CopyId value={movement.txHash} label="Transaction hash" /></span>
					</div>
				) : null}
				{proMode ? <ProofRows movement={movement} /> : null}
			</div>
			<div className="actions" style={{ display: 'flex', gap: 8, marginTop: 10 }}>
				<button type="button" className="btn quiet" style={{ flex: 1 }} data-testid="movement-copy" onClick={() => copyText(movement, party, amount, fee)}>Copy</button>
				<button type="button" className="btn quiet" style={{ flex: 1 }} data-testid="movement-download" title="This entry with its proof and every committed event, as a file for the books" onClick={() => downloadJson(`xln-activity-frame-${movement.height}.json`, movement)}>
					Download record
				</button>
			</div>
		</div>
	);
}
