import { sendRuntimeInput } from '../commands';
/**
 * Entity ownership on the EntityRegistry: share tokens (control + dividend),
 * treasury release, and a CONTROL takeover of another entity this signer
 * validates. Same builders as the SvelteKit ownership workspace.
 */
import type { RuntimeAdapterViewFrame, RuntimeInput } from '@xln/core/node/api/public/runtime-module';
import { entityTreasuryAddress } from '@xln/core/entity/factory';
import {
	ENTITY_SHARE_SUPPLY,
	buildBoardActivationInput,
	buildBoardProposalInput,
	buildEntityShareReleaseInput,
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
	computeCapTable,
	computeCirculatingMajority,
	type CorporatePassport,
	type TakeoverStatus,
} from './ownership-activation';
export type { CapTableBreakdown, CorporatePassport, TakeoverStatus } from './ownership-activation';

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

export async function releaseShares(entityId: string, signerId: string, depositoryAddress: string, passport: CorporatePassport): Promise<void> {
	const xln = await getXLN();
	if (passport.entityNumber !== BigInt(entityId)) throw new Error('Refresh the current organization first.');
	const controlAmount = passport.controlCapTable.inTreasury;
	const dividendAmount = passport.dividendCapTable.inTreasury;
	if (controlAmount > 0n && passport.controlCapTable.antiDilutionLocked) throw new Error('CONTROL majority required.');
	const input = buildEntityShareReleaseInput({ entityId: xln.toEntityId(entityId), signerId, depositoryAddress, controlAmount, dividendAmount });
	await sendRuntimeInput({ runtimeTxs: [], entityInputs: [input] } as RuntimeInput);
}

export type TakeoverTarget = { entityId: string; name: string };

/** Other entities in this runtime whose board lists our signer: the only takeover candidates. */
export function takeoverTargets(entityId: string, signerId: string, names: Map<string, string>): TakeoverTarget[] {
	const env = getEmbeddedEnv();
	if (!env) return [];
	const self = normalize(entityId);
	const signer = normalize(signerId);
	const selfReplica = Array.from(env.state.eReplicas?.values?.() ?? []).find(replica => normalize(replica.state?.entityId) === self);
	const provider = normalize(selfReplica?.state?.config?.jurisdiction?.entityRegistryAddress);
	const out = new Map<string, TakeoverTarget>();
	for (const replica of env.state.eReplicas?.values?.() ?? []) {
		const candidate = normalize(replica.state?.entityId);
		// Only a registered organization has shares, so only its board can change by a vote of shareholders.
		if (!candidate || !isNumbered(candidate) || candidate === self || normalize(replica.signerId) !== signer) continue;
		if (!replica.state?.config?.validators?.some(validator => normalize(validator) === signer)) continue;
		if (!provider || normalize(replica.state?.config?.jurisdiction?.entityRegistryAddress) !== provider) continue;
		out.set(candidate, { entityId: candidate, name: names.get(candidate) || candidate });
	}
	return Array.from(out.values()).sort((left, right) => left.name.localeCompare(right.name));
}

function requireTarget(targetEntityId: string, signerId: string) {
	const env = getEmbeddedEnv();
	if (!env) throw new Error('Replacing a board needs a local runtime');
	const target = normalize(targetEntityId);
	const signer = normalize(signerId);
	const replica = Array.from(env.state.eReplicas?.values?.() ?? []).find(candidate => normalize(candidate.state?.entityId) === target && normalize(candidate.signerId) === signer);
	if (!replica) throw new Error(`No replica of ${target.slice(0, 10)}… for this signer`);
	if (!replica.state.config.validators.some(validator => normalize(validator) === signer)) throw new Error('Our signer is not on that board');
	return replica;
}

/** Read full on-chain Corporate Passport + DGCL §160(c) Cap Table for a numbered entity. */
export async function readCorporatePassport(entityId: string, signerId: string): Promise<CorporatePassport> {
	const xln = await getXLN();
	const canonicalId = xln.toEntityId(entityId);
	const entityNumber = BigInt(canonicalId);
	const treasury = entityTreasuryAddress(entityNumber);
	const jadapter = await hostedJAdapter(entityId, signerId);
	const [entity, boardEpoch, pendingBoard, tokenIds, latestBlock, registry] = await Promise.all([
		jadapter.entityRegistry.entities(canonicalId),
		jadapter.entityRegistry.boardEpochs(canonicalId),
		readPendingBoard(jadapter, canonicalId),
		jadapter.entityRegistry.getTokenIds(entityNumber),
		jadapter.provider.getBlock('latest'),
		jadapter.getTokenRegistry(),
	]);
	if (!latestBlock) throw new Error('CORPORATE_PASSPORT_LATEST_BLOCK_MISSING');
	const [ctrlTokenId, divTokenId] = tokenIds;
	const [ctrlInTreasury, divInTreasury] = await Promise.all([
		jadapter.entityRegistry.balanceOf(treasury, ctrlTokenId),
		jadapter.entityRegistry.balanceOf(treasury, divTokenId),
	]);
	const registryAddress = normalize(jadapter.addresses.entityRegistry);
	const issuerReserve = async (externalId: bigint) => {
		const token = registry.find(t => t.tokenType === 2 && normalize(t.address) === registryAddress && t.externalTokenId === externalId);
		return token ? jadapter.getReserves(canonicalId, token.tokenId) : 0n;
	};
	const [ownCtrlReserve, ownDivReserve] = await Promise.all([issuerReserve(BigInt(ctrlTokenId)), issuerReserve(BigInt(divTokenId))]);
	return {
		entityNumber,
		isFoundation: entityNumber === 1n,
		boardEpoch: BigInt(boardEpoch),
		currentBoardHash: normalize(entity.currentBoardHash),
		pendingBoard,
		previousBoardHash: normalize(entity.previousBoardHash),
		previousBoardValidUntil: BigInt(entity.previousBoardValidUntil),
		previousBoardHash2: normalize(entity.previousBoardHash2),
		previousBoardValidUntil2: BigInt(entity.previousBoardValidUntil2),
		controlDelay: BigInt(entity.articles.controlDelay),
		dividendDelay: BigInt(entity.articles.dividendDelay),
		foundationDelay: BigInt(entity.articles.foundationDelay),
		currentUnix: BigInt(latestBlock.timestamp),
		controlCapTable: computeCapTable(ENTITY_SHARE_SUPPLY, BigInt(ctrlInTreasury), ownCtrlReserve),
		dividendCapTable: computeCapTable(ENTITY_SHARE_SUPPLY, BigInt(divInTreasury), ownDivReserve),
	};
}

export async function readTakeoverStatus(entityId: string, signerId: string, targetEntityId: string): Promise<TakeoverStatus & { controlMajority: boolean }> {
	const xln = await getXLN();
	const replica = requireTarget(targetEntityId, signerId);
	const targetId = replica.state.entityId;
	const targetNum = BigInt(targetId);
	const treasury = entityTreasuryAddress(targetNum);
	const jadapter = await hostedJAdapter(entityId, signerId);
	const [entity, pendingBoard, tokenIds, latestBlock, registry] = await Promise.all([
		jadapter.entityRegistry.entities(targetId),
		readPendingBoard(jadapter, xln.toEntityId(targetId)),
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
	const majority = computeCirculatingMajority(support, capTable.externalCirculating);
	return {
		controlMajority: majority.hasMajority,
		targetEntityId: normalize(targetId),
		currentBoardHash: normalize(entity.currentBoardHash),
		pendingBoard,
		externalCirculating: capTable.externalCirculating,
		votingShareBps: majority.votingShareBps,
	};
}

/** The company's own board replaces itself; the board of another company falls to a majority of its CONTROL shares. */
export async function proposeBoard(entityId: string, signerId: string, targetEntityId: string, board: BoardSeats): Promise<void> {
	const xln = await getXLN();
	const replica = requireTarget(targetEntityId, signerId);
	const targetId = xln.toEntityId(replica.state.entityId);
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
