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
	directBoardProposalIssue,
	issuerShares,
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

/** One registry read per refresh. A passport error must not hide the companies this wallet holds. */
export function readOwnership(entityId: string, signerId: string, reserves: ReadonlyMap<number, bigint>, numbered: boolean) {
	const adapter = hostedJAdapter(entityId, signerId);
	const registry = adapter.then(j => j.getTokenRegistry());
	const companies = Promise.all([adapter, registry]).then(([j, tokens]) =>
		companiesOfControlShares(tokens, j.addresses.entityRegistry, reserves).filter(company => company !== normalize(entityId)),
	);
	const issuer = numbered ? adapter.then(j => readIssuer(j, entityId, registry, reserves)) : null;
	return { companies, issuer };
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
async function readIssuer(
	jadapter: JAdapter,
	entityId: string,
	catalog: ReturnType<JAdapter['getTokenRegistry']>,
	reserves: ReadonlyMap<number, bigint>,
) {
	const xln = await getXLN();
	const canonicalId = xln.toEntityId(entityId);
	const entityNumber = BigInt(canonicalId);
	const treasury = entityTreasuryAddress(entityNumber);
	const [entity, boardEpoch, pendingBoard, latestBlock, registry] = await Promise.all([
		jadapter.entityRegistry.entities(canonicalId),
		jadapter.entityRegistry.boardEpochs(canonicalId),
		readPendingBoard(jadapter, canonicalId),
		jadapter.provider.getBlock('latest'),
		catalog,
	]);
	if (!latestBlock) throw new Error('CORPORATE_PASSPORT_LATEST_BLOCK_MISSING');
	const shares = issuerShares(canonicalId, registry, jadapter.addresses.entityRegistry, reserves);
	const controlTokenId = shares.find(share => share.shareClass === 'control')?.internalTokenId ?? null;
	const dividendTokenId = shares.find(share => share.shareClass === 'dividend')?.internalTokenId ?? null;
	const reserveOf = (tokenId: number | null) => tokenId === null ? 0n : jadapter.getReserves(canonicalId, tokenId);
	const [{ control, dividend }, ownCtrlReserve, ownDivReserve] = await Promise.all([
		readTreasury(jadapter, canonicalId, latestBlock.number),
		reserveOf(controlTokenId),
		reserveOf(dividendTokenId),
	]);
	const passport: CorporatePassport = {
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
	return { passport, shares };
}

async function readControlPosition(jadapter: JAdapter, entityId: string, targetId: EntityId) {
	const targetNum = BigInt(targetId);
	const treasury = entityTreasuryAddress(targetNum);
	const latestBlock = await jadapter.provider.getBlock('latest');
	if (!latestBlock) throw new Error('CONTROL_TAKEOVER_LATEST_BLOCK_MISSING');
	const atBlock = { blockTag: latestBlock.number };
	const depositories = await jadapter.entityRegistry.shareDepositories(atBlock);
	const address = jadapter.addresses.depository;
	if (depositories.length !== 1 || normalize(depositories[0]) !== normalize(address)) return null;
	// The treasury checkpoint is private. A strictly earlier block has the balance at timestamp - 1.
	if (latestBlock.number <= jadapter.entityRegistryDeploymentBlock) return null;
	const prior = await jadapter.provider.getBlock(latestBlock.number - 1);
	if (!prior || prior.number !== latestBlock.number - 1 || prior.timestamp >= latestBlock.timestamp) return null;
	const snapshotTs = latestBlock.timestamp - 1;
	const [ctrlInTreasury, held, status, registry] = await Promise.all([
		jadapter.entityRegistry.balanceOf(treasury, targetNum, { blockTag: prior.number }),
		jadapter.entityRegistry.depositoryControlBalanceAt(targetNum, address, snapshotTs, atBlock),
		jadapter.depository._status(atBlock),
		jadapter.getTokenRegistry(),
	]);
	if (status === 2n) return null;
	const control = registry.find(token => token.tokenType === 2 &&
		normalize(token.address) === normalize(jadapter.addresses.entityRegistry) && token.externalTokenId === targetNum);
	const [support, ownReserve] = control
		? await Promise.all([
			jadapter.depository.reserveBalanceAt(entityId, control.tokenId, snapshotTs, atBlock),
			jadapter.depository.reserveBalanceAt(targetId, control.tokenId, snapshotTs, atBlock),
		])
		: [0n, 0n];
	const own = ownReserve < held ? ownReserve : held;
	const available = held - own;
	const { externalCirculating } = computeCapTable(ENTITY_SHARE_SUPPLY, ctrlInTreasury, own);
	return { ...computeCirculatingMajority(support < available ? support : available, externalCirculating), externalCirculating };
}

export async function readTakeoverStatus(entityId: string, signerId: string, targetEntityId: string): Promise<TakeoverStatus> {
	const xln = await getXLN();
	const targetId = xln.toEntityId(targetEntityId);
	const jadapter = await hostedJAdapter(entityId, signerId);
	const [entity, pendingBoard, position] = await Promise.all([
		jadapter.entityRegistry.entities(targetId),
		readPendingBoard(jadapter, targetId),
		readControlPosition(jadapter, entityId, targetId),
	]);
	return {
		position,
		shareholderId: normalize(entityId),
		targetEntityId: normalize(targetId),
		currentBoardHash: normalize(entity.currentBoardHash),
		pendingBoard,
	};
}

/** The company's own board replaces itself; the board of another company falls to a majority of its CONTROL shares. */
export async function proposeBoard(entityId: string, signerId: string, targetEntityId: string, board: BoardSeats): Promise<void> {
	const xln = await getXLN();
	const targetId = xln.toEntityId(targetEntityId);
	const adapter = await hostedJAdapter(entityId, signerId);
	const { entityRegistry } = adapter;
	const ownBoard = normalize(entityId) === normalize(targetId);
	assertBoardChanges(board, (await entityRegistry.entities(targetId)).currentBoardHash);
	if (!ownBoard) {
		const issue = directBoardProposalIssue({ position: await readControlPosition(adapter, entityId, targetId) });
		if (issue) throw new Error(issue);
	}
	const usedNonce = ownBoard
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
