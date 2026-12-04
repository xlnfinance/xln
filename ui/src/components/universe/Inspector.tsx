import type { CSSProperties } from 'react';
import { edgeCapacity, rcpanBounds } from './engine';
import type { AccountEdge, EntityNode, Selection, UniverseState } from './types';

export type InspectorProps = {
	readonly state: UniverseState;
	readonly selection: Selection;
	readonly readOnly?: boolean;
	readonly onClose: () => void;
	readonly onQuickPay: (fromId: string, toId: string, amount: number) => void;
	readonly onToggleOnline: (entityId: string) => void;
	readonly onDispute: (edgeId: string, kind: 'cheat-rescue' | 'sovereign-exit') => void;
	readonly onStartAction: (mode: 'pay' | 'add-account', entityId: string) => void;
};

const PANEL: CSSProperties = {
	position: 'fixed', top: 76, right: 14, width: 316, maxHeight: 'calc(100vh - 250px)', overflowY: 'auto', zIndex: 22,
	background: 'rgba(8, 10, 14, 0.86)', backdropFilter: 'blur(22px)', WebkitBackdropFilter: 'blur(22px)',
	border: '1px solid rgba(255, 255, 255, 0.12)', borderRadius: 16, padding: 16, color: '#F8FAFC',
};

const MONO: CSSProperties = {
	fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace',
	fontVariantNumeric: 'tabular-nums',
};

const BTN: CSSProperties = {
	minHeight: 40, padding: '0 10px', borderRadius: 9, border: '1px solid rgba(255,255,255,0.12)',
	background: 'rgba(255,255,255,0.04)', color: '#F1F5F9', fontSize: 12, fontWeight: 500, cursor: 'pointer', flex: 1,
};

function Row({ k, v, color }: { readonly k: string; readonly v: string; readonly color?: string }) {
	return (
		<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 0', borderBottom: '1px solid rgba(255,255,255,0.06)', fontSize: 12 }}>
			<span style={{ color: 'rgba(148,163,184,0.85)' }}>{k}</span>
			<span style={{ ...MONO, color: color ?? '#F8FAFC' }}>{v}</span>
		</div>
	);
}

function EntityCard({ entity, connectedCount, props }: { readonly entity: EntityNode; readonly connectedCount: number; readonly props: InspectorProps }) {
	return (
		<aside style={PANEL} aria-label="Entity inspector">
			<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12 }}>
				<div>
					<div style={{ ...MONO, fontSize: 10.5, letterSpacing: '0.08em', color: entity.online ? '#F5A623' : '#EF4444' }}>
						ENTITY · {entity.role.toUpperCase()} {entity.isWatchtower ? '· WATCHTOWER' : ''}
					</div>
					<h2 style={{ margin: '3px 0 0', fontSize: 16, fontWeight: 600 }}>{entity.label}</h2>
				</div>
				<button type="button" onClick={props.onClose} style={{ ...BTN, flex: 'none', minHeight: 32, width: 32, padding: 0 }}>×</button>
			</div>
			<Row k="Status" v={entity.online ? 'ONLINE' : 'OFFLINE'} color={entity.online ? '#22C55E' : '#EF4444'} />
			<Row k="Jurisdiction" v={entity.jurisdiction === 'ethereum' ? 'Ethereum (EVM)' : 'TRON (TVM)'} />
			<Row k="Hanko Threshold" v={entity.hankoThreshold} />
			<Row k="Depository Reserve" v={`$${entity.reserveUsd.toLocaleString()}`} />
			<Row k="Bilateral Accounts" v={String(connectedCount)} />
			<Row k="Canonical ID" v={entity.id} />
			{!props.readOnly ? (
				<>
					<div style={{ display: 'flex', gap: 6, marginTop: 14 }}>
						<button type="button" onClick={() => props.onStartAction('pay', entity.id)} style={BTN}>Pay From Here</button>
						<button type="button" onClick={() => props.onStartAction('add-account', entity.id)} style={BTN}>+ Account</button>
					</div>
					<button
						type="button"
						onClick={() => props.onToggleOnline(entity.id)}
						style={{ ...BTN, width: '100%', marginTop: 8, borderColor: entity.online ? 'rgba(239,68,68,0.35)' : 'rgba(34,197,94,0.4)', color: entity.online ? '#FCA5A5' : '#86EFAC' }}
					>
						{entity.online ? 'Simulate Node Offline' : 'Restore Node Online'}
					</button>
				</>
			) : null}
		</aside>
	);
}

function AccountCard({ edge, props }: { readonly edge: AccountEdge; readonly props: InspectorProps }) {
	const left = props.state.entities.find(e => e.id === edge.leftId);
	const right = props.state.entities.find(e => e.id === edge.rightId);
	const b = rcpanBounds(edge);
	const inCredit = edge.delta < 0 || edge.delta > edge.collateral;
	return (
		<aside style={PANEL} aria-label="Account inspector">
			<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 10 }}>
				<div>
					<div style={{ ...MONO, fontSize: 10.5, letterSpacing: '0.08em', color: edge.disputed ? '#EF4444' : edge.exited ? '#22C55E' : '#94A3B8' }}>
						ACCOUNT · {edge.jurisdiction.toUpperCase()} · {edge.asset}
					</div>
					<h2 style={{ margin: '3px 0 0', fontSize: 15, fontWeight: 600 }}>
						{left?.label ?? edge.leftId} ↔ {right?.label ?? edge.rightId}
					</h2>
				</div>
				<button type="button" onClick={props.onClose} style={{ ...BTN, flex: 'none', minHeight: 32, width: 32, padding: 0 }}>×</button>
			</div>
			<div style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: 10, padding: '10px 12px', marginBottom: 10 }}>
				<div style={{ ...MONO, fontSize: 10.5, color: 'rgba(148,163,184,0.9)', marginBottom: 8 }}>
					−{edge.leftCreditLimit.toLocaleString()} ≤ Δ ({edge.delta.toLocaleString()}) ≤ {(edge.collateral + edge.rightCreditLimit).toLocaleString()}
				</div>
				<div style={{ position: 'relative', height: 14, display: 'flex', alignItems: 'center' }}>
					<div style={{ position: 'absolute', inset: '5px 0', borderRadius: 4, background: 'rgba(255,255,255,0.1)' }} />
					{edge.leftCreditLimit > 0 ? <div style={{ position: 'absolute', top: 5, height: 4, left: 0, width: `${b.collateralStart * 100}%`, borderTop: '2px dashed #F5A623' }} /> : null}
					{edge.collateral > 0 ? <div style={{ position: 'absolute', top: 4, height: 6, left: `${b.collateralStart * 100}%`, width: `${(b.collateralEnd - b.collateralStart) * 100}%`, borderRadius: 3, background: edge.disputed ? '#EF4444' : edge.exited ? '#22C55E' : '#E2E8F0' }} /> : null}
					{edge.rightCreditLimit > 0 ? <div style={{ position: 'absolute', top: 5, height: 4, left: `${b.collateralEnd * 100}%`, right: 0, borderTop: '2px dashed #F5A623' }} /> : null}
					<div style={{ position: 'absolute', left: `calc(${b.normalizedDelta * 100}% - 5px)`, width: 10, height: 10, transform: 'rotate(45deg)', background: edge.disputed ? '#EF4444' : inCredit ? '#F5A623' : '#FFFFFF', boxShadow: '0 0 10px rgba(255,255,255,0.75)' }} />
				</div>
				<div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6, fontSize: 10, color: 'rgba(148,163,184,0.72)', ...MONO }}>
					<span>−${edge.leftCreditLimit.toLocaleString()}</span>
					<span>COLL ${edge.collateral.toLocaleString()}</span>
					<span>+${(edge.collateral + edge.rightCreditLimit).toLocaleString()}</span>
				</div>
			</div>
			<Row k="Signed Height" v={`h=${edge.frameHeight}`} />
			<Row k="Secured Collateral" v={`$${edge.collateral.toLocaleString()}`} />
			<Row k={`${left?.label ?? 'L'} → ${right?.label ?? 'R'} Cap`} v={`$${edgeCapacity(edge, edge.leftId, edge.rightId).toLocaleString()}`} />
			<Row k={`${right?.label ?? 'R'} → ${left?.label ?? 'L'} Cap`} v={`$${edgeCapacity(edge, edge.rightId, edge.leftId).toLocaleString()}`} />
			<Row k="J-Plane Anchor" v={edge.disputed ? 'Court.sol' : 'Depository.sol'} color={edge.disputed ? '#EF4444' : '#22C55E'} />
			{edge.clauses.length > 0 ? (
				<div style={{ marginTop: 10 }}>
					<div style={{ ...MONO, fontSize: 10, color: 'rgba(148,163,184,0.75)', marginBottom: 4 }}>ACTIVE CLAUSES</div>
					{edge.clauses.map(cl => (
						<div key={cl.id} style={{ ...MONO, fontSize: 11, padding: '5px 8px', borderRadius: 7, background: 'rgba(255,255,255,0.04)', marginBottom: 4, display: 'flex', justifyContent: 'space-between' }}>
							<span>{cl.label}</span>
							<span style={{ color: '#94A3B8' }}>{cl.hashPreview}</span>
						</div>
					))}
				</div>
			) : null}
			{!props.readOnly ? (
				<>
					<div style={{ display: 'flex', gap: 6, marginTop: 12 }}>
						<button type="button" onClick={() => props.onQuickPay(edge.leftId, edge.rightId, 1_000)} style={BTN}>Pay L→R $1k</button>
						<button type="button" onClick={() => props.onQuickPay(edge.rightId, edge.leftId, 1_000)} style={BTN}>Pay R→L $1k</button>
					</div>
					<div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
						<button type="button" onClick={() => props.onDispute(edge.id, 'cheat-rescue')} style={{ ...BTN, borderColor: 'rgba(239,68,68,0.4)', color: '#FCA5A5' }}>Cheat → Rescue</button>
						<button type="button" onClick={() => props.onDispute(edge.id, 'sovereign-exit')} style={{ ...BTN, borderColor: 'rgba(34,197,94,0.4)', color: '#86EFAC' }}>Exit (5M Gas)</button>
					</div>
				</>
			) : null}
		</aside>
	);
}

export function Inspector(props: InspectorProps) {
	if (!props.selection) return null;
	if (props.selection.kind === 'entity') {
		const entity = props.state.entities.find(e => e.id === props.selection?.id);
		if (!entity) return null;
		const connectedCount = props.state.accounts.filter(a => a.leftId === entity.id || a.rightId === entity.id).length;
		return <EntityCard entity={entity} connectedCount={connectedCount} props={props} />;
	}
	const edge = props.state.accounts.find(a => a.id === props.selection?.id);
	return edge ? <AccountCard edge={edge} props={props} /> : null;
}
