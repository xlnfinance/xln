export type JurisdictionId = 'ethereum' | 'tron';

export type EntityRole = 'hub' | 'exchange' | 'bank' | 'merchant' | 'user';

export type ToolMode = 'inspect' | 'add-entity' | 'add-account' | 'pay' | 'swap' | 'dispute';

export type UniverseSourceMode = 'runtime-replay' | 'live-network' | 'sandbox';

export type RealScenarioMeta = {
	readonly id: string;
	readonly index: number;
	readonly shortTitle: string;
	readonly description: string;
};

export type ClauseKind = 'htlc' | 'hashladder' | 'pull' | 'dispute' | 'exit';

export type Vec3 = {
	readonly x: number;
	readonly y: number;
	readonly z: number;
};

export type ProjectedPoint = {
	readonly x: number;
	readonly y: number;
	readonly depth: number;
	readonly scale: number;
	readonly visible: boolean;
};

export type CameraState = {
	yaw: number;
	pitch: number;
	distance: number;
	target: { x: number; y: number; z: number };
	velYaw: number;
	velPitch: number;
	velZoom: number;
	fov: number;
};

export type EntityNode = {
	readonly id: string;
	readonly label: string;
	readonly role: EntityRole;
	readonly jurisdiction: JurisdictionId;
	readonly x: number;
	readonly z: number;
	readonly hankoThreshold: string;
	readonly reserveUsd: number;
	readonly online: boolean;
	readonly isWatchtower?: boolean;
};

export type ActiveClause = {
	readonly id: string;
	readonly kind: ClauseKind;
	readonly label: string;
	readonly amountUsd: number;
	readonly hashPreview: string;
	readonly gasLimit?: number;
};

export type AccountEdge = {
	readonly id: string;
	/** Lexicographically lower Entity id (leftId < rightId). */
	readonly leftId: string;
	readonly rightId: string;
	readonly jurisdiction: JurisdictionId;
	readonly asset: string;
	readonly collateral: number;
	readonly leftCreditLimit: number;
	readonly rightCreditLimit: number;
	/** Canonical bilateral delta: -leftCreditLimit <= delta <= collateral + rightCreditLimit. */
	readonly delta: number;
	readonly frameHeight: number;
	readonly disputed: boolean;
	readonly exited: boolean;
	readonly clauses: readonly ActiveClause[];
};

export type PulseColor = 'gold' | 'emerald' | 'silver';

export type PulseKind = 'htlc-lock' | 'preimage-reveal' | 'swap-leg' | 'hashladder-sync';

export type AnimationPulse = {
	readonly id: string;
	readonly kind: PulseKind;
	readonly edgeId: string;
	readonly fromId: string;
	readonly toId: string;
	readonly progress: number;
	readonly delaySec: number;
	readonly durationSec: number;
	readonly amountUsd: number;
	readonly label: string;
	readonly color: PulseColor;
};

export type DisputeBeam = {
	readonly id: string;
	readonly edgeId: string;
	readonly jurisdiction: JurisdictionId;
	readonly kind: 'cheat-rescue' | 'sovereign-exit';
	readonly progress: number;
	readonly durationSec: number;
	readonly staleHeight: number;
	readonly honestHeight: number;
	readonly gasUsed: number;
	readonly watchtowerId?: string;
	readonly resolved: boolean;
};

export type CrossJBridge = {
	readonly id: string;
	readonly fromEntityId: string;
	readonly toEntityId: string;
	readonly progress: number;
	readonly durationSec: number;
	readonly label: string;
};

export type ScenarioAction =
	| { readonly type: 'caption' }
	| { readonly type: 'fund'; readonly entityId: string; readonly amount: number }
	| { readonly type: 'open-account'; readonly edge: AccountEdge }
	| { readonly type: 'pay'; readonly fromId: string; readonly toId: string; readonly amount: number; readonly label?: string }
	| { readonly type: 'swap'; readonly ethEdgeId: string; readonly tronEdgeId: string; readonly amount: number; readonly label?: string }
	| { readonly type: 'credit-limit'; readonly edgeId: string; readonly leftCreditLimit: number; readonly rightCreditLimit: number }
	| { readonly type: 'set-online'; readonly entityId: string; readonly online: boolean }
	| { readonly type: 'dispute'; readonly edgeId: string; readonly kind: 'cheat-rescue' | 'sovereign-exit'; readonly staleHeight?: number };

export type ScenarioStep = {
	readonly title: string;
	readonly caption: string;
	readonly badge: string;
	readonly actions: readonly ScenarioAction[];
};

export type ScenarioDef = {
	readonly id: string;
	readonly index: number;
	readonly shortTitle: string;
	readonly title: string;
	readonly subtitle: string;
	readonly entities: readonly EntityNode[];
	readonly accounts: readonly AccountEdge[];
	readonly steps: readonly ScenarioStep[];
};

export type Selection =
	| { readonly kind: 'entity'; readonly id: string }
	| { readonly kind: 'account'; readonly id: string }
	| null;

export type UniverseState = {
	readonly scenarioId: string;
	readonly stepIndex: number;
	readonly caption: string;
	readonly entities: readonly EntityNode[];
	readonly accounts: readonly AccountEdge[];
	readonly pulses: readonly AnimationPulse[];
	readonly beams: readonly DisputeBeam[];
	readonly bridges: readonly CrossJBridge[];
	readonly clockSec: number;
	readonly seq: number;
	readonly lastError: string | null;
};

export type RcpanBounds = {
	readonly minDelta: number;
	readonly maxDelta: number;
	readonly span: number;
	readonly normalizedDelta: number;
	readonly collateralStart: number;
	readonly collateralEnd: number;
};

export type RouteHop = {
	readonly edgeId: string;
	readonly fromId: string;
	readonly toId: string;
};
