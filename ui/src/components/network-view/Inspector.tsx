import { useState, type ReactNode } from 'react';
import type { NetworkCaption } from '@xln/frontend/lib/network3d/timeline/networkCaption';
import type { Composition } from './composition';
import { disagreement, shownAccount } from './composition';
import type { Amounts } from './money';
import { CROWDED } from './crowd';
import type { Moment, Playback, Step } from './playback';
import { debtsOf, reservesOf, sumAccounts, sumNetwork, type Figure, type Sums } from './sums';
import { must } from './must';

const ROWS = [
	['reserves', 'Reserves', 'is-reserve'], ['collateral', 'Collateral', 'is-secured'], ['owed', 'Credit in use', 'is-owed'],
	['unused', 'Unused credit', 'is-credit'], ['held', 'On hold', 'is-hold'], ['debts', 'On-chain debt', 'is-debt'],
] as const satisfies ReadonlyArray<readonly [Exclude<keyof Sums, 'endless'>, string, string]>;

/** Of a whole network, the currencies written out; the rest is one line with a tooltip. */
const MOST_ROWS = 3;

/** `short`: sums of a whole network, where the last digit says nothing; the full number is in the tooltip. */
function Money({ display, figures, names, short = false }: {
	display: Amounts; figures: readonly Figure[]; names: ReadonlyMap<string, string>; short?: boolean;
}) {
	const { fullAmount, shortAmount } = display;
	const [whole, setWhole] = useState(false);
	const brief = short && !whole;
	const endless = figures.reduce((sum, { sums }) => sum + sums.endless, 0);
	const label = (source: string) => source.split(':').map(id => names.get(id) ?? id.slice(0, 8)).join(' – ');
	const own = (part: (typeof ROWS)[number][0]) => figures.filter(({ sums }) => sums[part] > 0n);
	const rows = ROWS.filter(([part]) => figures.some(({ sums }) => sums[part] > 0n) || (part === 'unused' && endless > 0));
	return (
		<dl className="nv-money">
			{rows.map(([part, name, look]) => (
				<div key={part}>
					<dt><i className={look} />{name}</dt>
					<dd>
						{own(part).slice(0, brief ? MOST_ROWS : undefined).map(({ token, source, sums }) => (
							<span key={`${token}:${source}`} title={fullAmount(sums[part], token, source)}>
								{source && <small>{label(source)}<br /></small>}
								{short && !source ? shortAmount(sums[part], token) : fullAmount(sums[part], token, source)}
							</span>
						))}
						{brief && own(part).length > MOST_ROWS && <button type="button" className="nv-more" onClick={() => setWhole(true)}>{own(part).length - MOST_ROWS} more</button>}
						{part === 'unused' && endless > 0 && <span className="nv-note">{`${endless} unlimited ${endless === 1 ? 'credit' : 'credits'}`}</span>}
					</dd>
				</div>
			))}
		</dl>
	);
}

function Row({ name, note, onClick }: { name: string; note: string; onClick(): void }) {
	return <button type="button" className="nv-row" onClick={onClick}><span>{name}</span><small>{note}</small></button>;
}

type Props = {
	playback: Playback; composition: Composition; moment: Moment; step: Step; caption: NetworkCaption; selected: string | null;
	runtimeName(id: string): string; onSelect(id: string | null): void; onOpenPile(id: string): void;
};

/** What the table cannot say: every digit, who holds which record, and which frame this is. */
export function Inspector(props: Props) {
	const { selected, onSelect } = props;
	const body = selected === null ? <Whole {...props} /> : selected.includes(':') ? <Account {...props} account={selected} /> : <Participant key={selected} {...props} id={selected} />;
	return (
		<>
			{selected !== null && <button type="button" className="nv-back-link" onClick={() => onSelect(null)}>Whole network</button>}
			{body}
			<StepFacts {...props} />
		</>
	);
}

function Whole({ moment, step, composition, onOpenPile }: Props) {
	const later = [...composition.arrivals.values()].filter(position => position > step.position).length;
	const { accounts } = moment.graph;
	const disputes = accounts.filter(({ selected }) => selected.account.activeDispute).length;
	const differ = accounts.filter(disagreement).length;
	return (
		<>
			<Head kind="Network" name={`${composition.names.size - composition.crowd.piles.length - later} participants`} />
			<Money display={moment.amounts} names={composition.names} figures={sumNetwork(moment.replicas, moment.amounts)} short={composition.names.size > CROWDED} />
			<Facts rows={[
				['Hubs', String(composition.standees.filter(({ look }) => look === 'hub').length)], ['Accounts', String(accounts.length)],
				...(disputes > 0 ? [['In dispute', String(disputes)] as const] : []), ...(differ > 0 ? [['Records that differ', String(differ)] as const] : []),
			]} />
			{composition.crowd.piles.length > 0 && (
				<Rows title="Grouped">{composition.crowd.piles.map(pile => (
					<Row key={pile.id} name={composition.names.get(pile.id) ?? ''} note="show each" onClick={() => onOpenPile(pile.id)} />
				))}</Rows>
			)}
		</>
	);
}

const ACCOUNTS_PER_PAGE = 60;

export function participantAccounts(graph: Moment['graph'], own: ReadonlySet<string>, pages: number) {
	const accounts = graph.accounts.filter(({ accountId }) => accountId.split(':').some(end => own.has(end)));
	const shown = accounts.slice(0, pages * ACCOUNTS_PER_PAGE);
	return { shown, total: accounts.length, next: Math.min(ACCOUNTS_PER_PAGE, accounts.length - shown.length) };
}

function Participant({ id, moment, composition, onSelect, onOpenPile, runtimeName }: Props & { id: string }) {
	const pile = composition.crowd.piles.find(candidate => candidate.id === id);
	const own = new Set(pile?.members ?? [id]);
	const [pages, setPages] = useState(1);
	const { shown, total, next } = participantAccounts(moment.graph, own, pages);
	const node = moment.graph.nodes.find(({ entityId }) => entityId === id);
	const state = [...moment.replicas.values()].find(({ entityId }) => entityId === id)?.state;
	const debts = debtsOf(state);
	const { fullAmount } = moment.amounts;
	return (
		<>
			<Head kind={pile ? 'Group' : composition.standees.find(standee => standee.id === id)?.look === 'hub' ? 'Hub' : 'Participant'} name={pile ? `${pile.members.length} participants` : composition.names.get(id) ?? id} />
			{pile && <button type="button" className="nv-action" onClick={() => onOpenPile(id)}>Take the group apart</button>}
			<Facts rows={[
				...reservesOf(state?.reserves).map(([token, amount]) => ['Reserve', fullAmount(amount, token, id)] as const),
				...debts.map(({ creditor, tokenId, remaining }) => [`Owes ${composition.names.get(creditor) ?? creditor.slice(0, 8)}`, fullAmount(remaining, tokenId, id)] as const),
				...(node?.selected.jurisdiction ? [['Network', node.selected.jurisdiction] as const] : []),
				...(node ? [['Read from', node.provenance.map(runtimeName).join(', ')] as const] : pile ? [] : [['Read from', 'its partner’s record'] as const]),
			]} />
			<Rows title={`${total} account${total === 1 ? '' : 's'}`}>
				{shown.map(({ accountId, selected, desynchronized }) => {
					const other = accountId.split(':').find(end => !own.has(end)) ?? must(accountId.split(':')[1], 'other side');
					const holder = pile ? must(accountId.split(':').find(end => own.has(end)), 'member') : other;
					return <Row key={accountId} name={composition.names.get(holder) ?? holder.slice(0, 8)} note={selected.account.activeDispute ? 'in dispute' : desynchronized ? 'signing' : `frame ${selected.height}`} onClick={() => onSelect(shownAccount(composition, accountId))} />;
				})}
				{next > 0 && <button type="button" className="nv-row" onClick={() => setPages(count => count + 1)}>Show {next} more {next === 1 ? 'account' : 'accounts'}</button>}
			</Rows>
		</>
	);
}

function Account({ account, moment, composition, runtimeName }: Props & { account: string }) {
	const found = moment.graph.accounts.filter(({ accountId }) => shownAccount(composition, accountId) === account);
	const [first] = found;
	const names = account.split(':').map(id => composition.names.get(id) ?? id.slice(0, 8));
	return (
		<>
			<Head kind={found.length > 1 ? `${found.length} accounts` : 'Account'} name={names.join(' – ')} />
			{!first ? <p>Not open yet at this moment.</p> : <Money display={moment.amounts} names={composition.names} figures={sumAccounts(found, moment.amounts)} />}
			{first && found.length === 1 && (
				<Facts rows={[
					['Signed frame', String(first.selected.height)],
					...(first.selected.account.activeDispute ? [['State', 'in dispute'] as const] : []),
					...first.states.map(copy => [`Record of ${runtimeName(copy.runtimeId)}`, `frame ${copy.height}`] as const),
				]} />
			)}
			{first && (disagreement(first) ? <p>The two records of this frame show different money.</p> : first.desynchronized && <p>One side is a signature ahead of the other. This lasts until the answer arrives.</p>)}
		</>
	);
}

function StepFacts({ step, playback, caption, runtimeName }: Props) {
	const events = playback.activityOf(step.event);
	const meaning = [caption.what, caption.why ?? caption.mechanic, caption.tradfiParallel].filter(Boolean);
	return (
		<>
			{meaning.length > 0 && <details className="nv-details"><summary>What this means</summary>{meaning.map(text => <p key={text}>{text}</p>)}</details>}
			<details className="nv-details">
				<summary>For engineers</summary>
				<Facts rows={[
					['Runtime', runtimeName(step.event.runtimeId)], ['Runtime frame', String(step.event.height)],
					...(step.event.stateHash ? [['State hash', `${step.event.stateHash.slice(0, 10)}…${step.event.stateHash.slice(-6)}`] as const] : []),
					['Events', String(events.length)],
				]} />
				{events.slice(0, 12).map(event => <p key={event.id}><code>{event.rawType}</code> {event.title}</p>)}
			</details>
		</>
	);
}

const Head = ({ kind, name }: { kind: string; name: string }) => <header className="nv-head-line"><span>{kind}</span><h2>{name}</h2></header>;
const Rows = ({ title, children }: { title: string; children: ReactNode }) => <section className="nv-rows"><h3>{title}</h3>{children}</section>;
const Facts = ({ rows }: { rows: ReadonlyArray<readonly [string, string]> }) => (
	<dl className="nv-facts">{rows.map(([name, value], index) => <div key={`${name}${index}`}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
);
