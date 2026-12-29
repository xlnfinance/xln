import { sendRuntimeInput } from '../commands';
/**
 * Entity ownership on the EntityRegistry: share tokens (control + dividend),
 * treasury release, and the replacement of a board by the holders of CONTROL.
 * Same builders as the SvelteKit ownership workspace.
 */
import type { EntityId, JAdapter, RuntimeAdapterViewFrame, RuntimeInput } from '@xln/core/node/api/public/runtime-module';
import { entityTreasuryAddress } from '@xln/core/entity/factory';
import {
	ENTITY_SHARE_SUPPLY,
	buildBoardActivationInput,
	buildBoardProposalInput,
	buildEntityShareReleaseInput,
	getEntityShareExternalTokenIds,
	projectEntityShareTokens,
	readPendingBoard,
	type BoardSeats,
	type EntityShareTokenProjection,
} from '@xln/frontend/lib/components/Entity/ownership/ownership-flow';
import { getEmbeddedEnv } from '../adapter';
import { getXLN, peekXLN } from '../xln-loader';
import { hostedJAdapter } from './move';
import {
	assertBoardChanges,
	companiesOfControlShares,
	computeCapTable,
	computeCirculatingMajority,
	shareReleaseIssue,
	type CorporatePassport,
	type OwnShareLock,
	type TakeoverStatus,
} from './ownership-activation';
export type { CapTableBreakdown, CorporatePassport, OwnShareLock, TakeoverStatus } from './ownership-activation';

export type { EntityShareTokenProjection };

const normalize = (value: unknown): string => String(value || '').trim().toLowerCase();

export function isNumbered(entityId: string): boolean {
	const xln = peekXLN();
	if (!xln || !entityId) return false;
	try {
		return xln.isNumberedEntity(xln.toEntityId(entityId));
	} catch {
		return false;
	}
}

export type ReleaseState = {
	pendingNonce: bigint | null;
	anyPending: boolean;
	confirmedNonce: bigint;
	generation: number;
};

export function releaseState(frame: RuntimeAdapterViewFrame | null): ReleaseState {
	const state = frame?.activeEntity?.core?.entityRegistryActionState;
	const pending = state?.pending;
	const pendingRelease = pending && pending.payload.kind === 'releaseControlShares' ? pending : null;
	return {
		pendingNonce: pendingRelease ? BigInt(pendingRelease.actionNonce) : null,
		anyPending: Boolean(pending),
		confirmedNonce: state?.confirmedNonce ?? 0n,
		generation: Number(state?.generation ?? 0),
	};
}

/** Control and dividend share reserves for a numbered entity, read from the token registry. */
export async function shareTokens(entityId: string, signerId: string, reserves: ReadonlyMap<number, bigint>): Promise<readonly EntityShareTokenProjection[]> {
	const xln = await getXLN();
	const jadapter = await hostedJAdapter(entityId, signerId);
	const registry = await jadapter.getTokenRegistry();
	return projectEntityShareTokens(
		xln.toEntityId(entityId),
		registry.filter(token => normalize(token.address) === normalize(jadapter.addresses.entityRegistry)).map(token => ({ tokenId: token.tokenId, tokenType: token.tokenType, externalTokenId: token.externalTokenId.toString() })),
		reserves,
	);
}

/** Read the same class-specific lock as Depository, including other depositories and the prior second. */
export async function readOwnShareLock(entityId: string, signerId: string, tokenId: number): Promise<OwnShareLock | null> {
	const xln = await getXLN();
	const issuer = xln.toEntityId(entityId);
	const ids = getEntityShareExternalTokenIds(issuer);
	const adapter = await hostedJAdapter(entityId, signerId);
	const token = (await adapter.getTokenRegistry()).find(entry => entry.tokenId === tokenId);
	if (!token || token.tokenType !== 2 || normalize(token.address) !== normalize(adapter.addresses.entityRegistry)) return null;
	const shareClass = token.externalTokenId === ids.control ? 'control' : token.externalTokenId === ids.dividend ? 'dividend' : null;
	if (!shareClass) return null;
	const entityNumber = BigInt(issuer);
	const locked = shareClass === 'control'
		? await adapter.entityRegistry.hasExternalCirculatingControl(entityNumber)
		: await adapter.entityRegistry.hasExternalCirculatingDividend(entityNumber);
	return { issuer, tokenId, shareClass, treasury: entityTreasuryAddress(entityNumber), locked };
}

/** Read balances and both release restrictions at one block. The registry checks all depositories and the prior second. */
async function readTreasury(adapter: JAdapter, issuer: EntityId, blockTag: number) {
	const { entityRegistry } = adapter;
	const ids = getEntityShareExternalTokenIds(issuer);
	const treasury = entityTreasuryAddress(ids.control);
	const [control, dividend, controlLocked, dividendLocked] = await Promise.all([
		entityRegistry.balanceOf(treasury, ids.control, { blockTag }),
		entityRegistry.balanceOf(treasury, ids.dividend, { blockTag }),
		entityRegistry.hasExternalCirculatingControl(ids.control, { blockTag }),
		entityRegistry.hasExternalCirculatingDividend(ids.control, { blockTag }),
	]);
	return {
		control: { inTreasury: control, antiDilutionLocked: controlLocked },
		dividend: { inTreasury: dividend, antiDilutionLocked: dividendLocked },
	};
}

export async function releaseShares(entityId: string, signerId: string, depositoryAddress: string, passport: CorporatePassport): Promise<void> {
	const xln = await getXLN();
	if (passport.entityNumber !== BigInt(entityId)) throw new Error('Refresh the current organization first.');
	const issuer = xln.toEntityId(entityId);
	const adapter = await hostedJAdapter(entityId, signerId);
	const block = await adapter.provider.getBlock('latest');
	if (!block) throw new Error('CORPORATE_PASSPORT_LATEST_BLOCK_MISSING');
	const { control, dividend } = await readTreasury(adapter, issuer, block.number);
	const issue = shareReleaseIssue(control, dividend);
	if (issue) throw new Error(issue);
	const controlAmount = passport.controlCapTable.inTreasury;
	const dividendAmount = passport.dividendCapTable.inTreasury;
	if (control.inTreasury !== controlAmount || dividend.inTreasury !== dividendAmount) {
		throw new Error('The treasury balance changed. Refresh the organization before releasing shares.');
	}
	const input = buildEntityShareReleaseInput({ entityId: issuer, signerId, depositoryAddress, controlAmount, dividendAmount });
	await sendRuntimeInput({ runtimeTxs: [], entityInputs: [input] } as RuntimeInput);
}

/** The organizations whose CONTROL shares stand in the reserve of this Entity. Only a reserve votes. */
export async function companiesHeld(entityId: string, signerId: string, reserves: ReadonlyMap<number, bigint>): Promise<string[]> {
	const jadapter = await hostedJAdapter(entityId, signerId);
	const own = normalize(entityId);
	return companiesOfControlShares(await jadapter.getTokenRegistry(), jadapter.addresses.entityRegistry, reserves).filter(company => company !== own);
}

export type TakeoverTarget = { entityId: string; name: string; director: boolean };

export { ENTITY_SHARE_SUPPLY };

/** The other sides of the open Accounts of an Entity that this device runs, also while another one is on the screen. */
export const openAccountsOf = (entityId: string): string[] => {
	const replica = [...getEmbeddedEnv()?.state.eReplicas.values() ?? []].find(entry => normalize(entry.entityId) === normalize(entityId));
	return [...replica?.state.accounts ?? []].filter(([, account]) => account.status === 'active' && !account.activeDispute).map(([other]) => normalize(other));
};

/** Whose board this wallet can have replaced: the organizations it holds shares of, and those that our signer directs. */
export function takeoverTargets(entityId: string, signerId: string, names: Map<string, string>, held: readonly string[]): TakeoverTarget[] {
	const env = getEmbeddedEnv();
	if (!env) return [];
	const self = normalize(entityId);
	const signer = normalize(signerId);
	const selfReplica = Array.from(env.state.eReplicas?.values?.() ?? []).find(replica => normalize(replica.state?.entityId) === self);
	const provider = normalize(selfReplica?.state?.config?.jurisdiction?.entityRegistryAddress);
	const nameOf = (company: string): string => names.get(company) || `Organization #${BigInt(company)}`;
	const out = new Map<string, TakeoverTarget>(held.map(company => [company, { entityId: company, name: nameOf(company), director: false }]));
	for (const replica of env.state.eReplicas?.values?.() ?? []) {
		const candidate = normalize(replica.state?.entityId);
		// Only a registered organization has shares, so only its board can change by a vote of shareholders.
		if (!candidate || !isNumbered(candidate) || candidate === self || normalize(replica.signerId) !== signer) continue;
		if (!replica.state?.config?.validators?.some(validator => normalize(validator) === signer)) continue;
		if (!provider || normalize(replica.state?.config?.jurisdiction?.entityRegistryAddress) !== provider) continue;
		out.set(candidate, { entityId: candidate, name: nameOf(candidate), director: true });
	}
	return Array.from(out.values()).sort((left, right) => left.name.localeCompare(right.name));
}

/** Read full on-chain Corporate Passport + DGCL §160(c) Cap Table for a numbered entity. */
export async function readCorporatePassport(entityId: string, signerId: string): Promise<CorporatePassport> {
	const xln = await getXLN();
	const canonicalId = xln.toEntityId(entityId);
	const entityNumber = BigInt(canonicalId);
	const treasury = entityTreasuryAddress(entityNumber);
	const jadapter = await hostedJAdapter(entityId, signerId);
	const [entity, boardEpoch, pendingBoard, latestBlock, registry] = await Promise.all([
		jadapter.entityRegistry.entities(canonicalId),
		jadapter.entityRegistry.boardEpochs(canonicalId),
		readPendingBoard(jadapter, canonicalId),
		jadapter.provider.getBlock('latest'),
		jadapter.getTokenRegistry(),
	]);
	if (!latestBlock) throw new Error('CORPORATE_PASSPORT_LATEST_BLOCK_MISSING');
	const ids = getEntityShareExternalTokenIds(canonicalId);
	const registryAddress = normalize(jadapter.addresses.entityRegistry);
	const shareToken = (externalId: bigint): number | null =>
		registry.find(t => t.tokenType === 2 && normalize(t.address) === registryAddress && t.externalTokenId === externalId)?.tokenId ?? null;
	const controlTokenId = shareToken(ids.control);
	const reserveOf = (tokenId: number | null) => tokenId === null ? 0n : jadapter.getReserves(canonicalId, tokenId);
	const [{ control, dividend }, ownCtrlReserve, ownDivReserve] = await Promise.all([
		readTreasury(jadapter, canonicalId, latestBlock.number),
		reserveOf(controlTokenId),
		reserveOf(shareToken(ids.dividend)),
	]);
	return {
		entityNumber,
		isFoundation: entityNumber === 1n,
		boardEpoch: BigInt(boardEpoch),
		currentBoardHash: normalize(entity.currentBoardHash),
		pendingBoard,
		previousBoardHash: normalize(entity.previousBoardHash),
		previousBoardValidUntil: BigInt(entity.previousBoardValidUntil),
		controlDelay: BigInt(entity.articles.controlDelay),
		dividendDelay: BigInt(entity.articles.dividendDelay),
		foundationDelay: BigInt(entity.articles.foundationDelay),
		currentUnix: BigInt(latestBlock.timestamp),
		controlTokenId,
		treasury,
		controlCapTable: { ...computeCapTable(ENTITY_SHARE_SUPPLY, control.inTreasury, ownCtrlReserve), ...control },
		dividendCapTable: { ...computeCapTable(ENTITY_SHARE_SUPPLY, dividend.inTreasury, ownDivReserve), ...dividend },
	};
}

export async function readTakeoverStatus(entityId: string, signerId: string, targetEntityId: string): Promise<TakeoverStatus> {
	const xln = await getXLN();
	const targetId = xln.toEntityId(targetEntityId);
	const targetNum = BigInt(targetId);
	const treasury = entityTreasuryAddress(targetNum);
	const jadapter = await hostedJAdapter(entityId, signerId);
	const [entity, pendingBoard, tokenIds, latestBlock, registry] = await Promise.all([
		jadapter.entityRegistry.entities(targetId),
		readPendingBoard(jadapter, targetId),
		jadapter.entityRegistry.getTokenIds(targetNum),
		jadapter.provider.getBlock('latest'),
		jadapter.getTokenRegistry(),
	]);
	if (!latestBlock) throw new Error('CONTROL_TAKEOVER_LATEST_BLOCK_MISSING');
	const [ctrlTokenId] = tokenIds;
	const ctrlInTreasury = BigInt(await jadapter.entityRegistry.balanceOf(treasury, ctrlTokenId));
	const control = registry.find(token => token.tokenType === 2 &&
		normalize(token.address) === normalize(jadapter.addresses.entityRegistry) && token.externalTokenId === BigInt(targetId));
	// Mirror on-chain anti-flash-loan voting snapshot (`block.timestamp - 1`).
	const snapshotTs = Math.max(0, Number(latestBlock.timestamp) - 1);
	const [support, ownReserve] = control
		? await Promise.all([
			jadapter.depository.reserveBalanceAt(entityId, control.tokenId, snapshotTs).then(BigInt),
			jadapter.depository.reserveBalanceAt(targetId, control.tokenId, snapshotTs).then(BigInt),
		])
		: [0n, 0n];
	const capTable = computeCapTable(ENTITY_SHARE_SUPPLY, ctrlInTreasury, ownReserve);
	return {
		...computeCirculatingMajority(support, capTable.externalCirculating),
		targetEntityId: normalize(targetId),
		currentBoardHash: normalize(entity.currentBoardHash),
		pendingBoard,
		externalCirculating: capTable.externalCirculating,
	};
}

/** The company's own board replaces itself; the board of another company falls to a majority of its CONTROL shares. */
export async function proposeBoard(entityId: string, signerId: string, targetEntityId: string, board: BoardSeats): Promise<void> {
	const xln = await getXLN();
	const targetId = xln.toEntityId(targetEntityId);
	const { entityRegistry } = await hostedJAdapter(entityId, signerId);
	assertBoardChanges(board, (await entityRegistry.entities(targetId)).currentBoardHash);
	const usedNonce = normalize(entityId) === normalize(targetId)
		? await entityRegistry.boardActionNonces(targetId)
		: await entityRegistry.controlActionNonces(targetId);
	await sendRuntimeInput({
		runtimeTxs: [],
		entityInputs: [buildBoardProposalInput({
			entityId: xln.toEntityId(entityId),
			signerId,
			targetEntityId: targetId,
			board,
			actionNonce: BigInt(usedNonce) + 1n,
		})],
	} as RuntimeInput);
}

export async function completeBoardReplacement(entityId: string, signerId: string, targetEntityId: string): Promise<void> {
	const xln = await getXLN();
	const input = buildBoardActivationInput({ entityId: xln.toEntityId(entityId), signerId, targetEntityId: xln.toEntityId(targetEntityId) });
	await sendRuntimeInput({ runtimeTxs: [], entityInputs: [input] } as RuntimeInput);
}
