import { provenance } from './provenance';
import { AbiCoder, id, keccak256, ZeroHash } from 'ethers';
import type { EntityRuntimeContext } from '../../core/entity/runtime-context';
import type { EntityState } from '../../core/entity/types';
import { verifyHankoForHash } from '../../core/hanko/signing';
import {
  batchOpCount,
  computeBatchHankoHash,
  decodeJBatch,
  encodeJBatch,
  J_BATCH_CONTRACT_LIMITS,
} from '../../core/jurisdiction/machine/batch';
import { isValidEntityId } from '../../core/protocol/identity';
import { XLN_ASSETS } from '../bridge/markets';
import { assertVerifiedHankoBatch, localAnchor, type VerifiedHankoBatch } from './receipt';

export type ReserveAttribution = Readonly<{ description: string; hanko: string }>;
type BatchIdentity = Pick<VerifiedHankoBatch, 'issuer' | 'batchHash' | 'nonce' | 'chainId' | 'depository'>;
export type ReserveObserver = {
  observerState: EntityState;
  custodyEntityId: string;
  hubEntityId?: string;
  hubEntityIds?: readonly string[];
};

function allowedHubs(hubEntityId?: string, hubEntityIds?: readonly string[]): Set<string> {
  const hubs = new Set<string>();
  if (hubEntityId !== undefined) hubs.add(hubEntityId.toLowerCase());
  if (hubEntityIds !== undefined) {
    for (const entry of hubEntityIds) hubs.add(entry.toLowerCase());
  }
  return hubs;
}

const domain = id('XLN_CUSTODY_RESERVE_ATTRIBUTION_V1');
const verified = provenance<VerifiedHankoBatch>();
const brand = Symbol('VerifiedReserveTransfer');

/** Same locked note as XLN invoices. The complete description also identifies a shop order. */
function paymentTag(batch: BatchIdentity, description: string) {
  if (
    typeof description !== 'string' ||
    description.length > 200 + ' | uid:'.length + 96 ||
    description.trim() !== description
  )
    throw new Error('CUSTODY_RESERVE_TAG_INVALID');
  const match = /(?:^| \| )uid:([A-Za-z0-9_-]{1,96})$/.exec(description);
  if (!match?.[1]) throw new Error('CUSTODY_RESERVE_TAG_INVALID');
  const note = description.slice(0, match.index);
  if (note.length > 200 || note.trim() !== note || /(?:^|[ |])uid:|[\r\n\t]|  /i.test(note))
    throw new Error('CUSTODY_RESERVE_TAG_INVALID');
  const digest = keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ['bytes32', 'uint256', 'address', 'bytes32', 'uint256', 'bytes32', 'bytes32'],
      [domain, batch.chainId, batch.depository, batch.issuer, batch.nonce, batch.batchHash, id(description)],
    ),
  );
  return { digest, userId: match[1] };
}

/** Sign this digest with the paying Entity's current board, separately from the on-chain batch. */
export const reserveAttributionDigest = (batch: BatchIdentity, description: string): string =>
  paymentTag(batch, description).digest;

function payment(receipt: VerifiedHankoBatch, encodedBatch: string, custody: string, hubs: Set<string>) {
  if (typeof encodedBatch !== 'string' || encodedBatch.length > 2 + J_BATCH_CONTRACT_LIMITS.maxEncodedBatchBytes * 2)
    throw new Error('CUSTODY_RESERVE_BATCH_SIZE');
  const { issuer, chainId, depository, nonce, batchHash } = receipt;
  if (computeBatchHankoHash(BigInt(chainId), depository, issuer, encodedBatch, nonce) !== batchHash.toLowerCase())
    throw new Error('CUSTODY_RESERVE_BATCH_HASH');
  const batch = decodeJBatch(encodedBatch);
  if (encodeJBatch(batch) !== encodedBatch.toLowerCase()) throw new Error('CUSTODY_RESERVE_BATCH_ENCODING');
  // R2C coalesces repeated payments to the same pair. One authorization covers the entire executed amount.
  const [reserve] = batch.reserveToReserve;
  const [collateral] = batch.reserveToCollateral;
  const op = reserve ?? collateral;
  if (batchOpCount(batch) !== 1 || !op) throw new Error('CUSTODY_RESERVE_SINGLE_OPERATION_REQUIRED');
  if (op.receivingEntity.toLowerCase() !== custody || issuer.toLowerCase() === custody)
    throw new Error('CUSTODY_RESERVE_RECIPIENT');
  if (!XLN_ASSETS.some(asset => asset.tokenId === op.tokenId)) throw new Error('CUSTODY_RESERVE_ASSET');
  if (reserve) {
    if (reserve.amount <= 0n) throw new Error('CUSTODY_RESERVE_AMOUNT');
    return { kind: 'r2r', tokenId: reserve.tokenId, amountMinor: reserve.amount, hubEntityId: null } as const;
  }
  const pair = collateral?.pairs[0];
  const pairEntity = pair?.entity.toLowerCase() ?? '';
  if (
    !pair ||
    collateral.pairs.length !== 1 ||
    !isValidEntityId(pairEntity) ||
    pairEntity === ZeroHash ||
    pairEntity === custody ||
    !hubs.has(pairEntity)
  )
    throw new Error('CUSTODY_RESERVE_COLLATERAL_PAIR');
  if (pair.amount <= 0n) throw new Error('CUSTODY_RESERVE_AMOUNT');
  return { kind: 'r2c', tokenId: collateral.tokenId, amountMinor: pair.amount, hubEntityId: pairEntity } as const;
}

/** Store this proven transfer as pending even if no valid payment tag has arrived yet. */
export function decodeVerifiedReserveTransfer(
  receipt: VerifiedHankoBatch,
  encodedBatch: string,
  { observerState, custodyEntityId, hubEntityId, hubEntityIds }: ReserveObserver,
) {
  assertVerifiedHankoBatch(receipt, observerState);
  const receivingEntity = custodyEntityId.toLowerCase();
  if (
    !isValidEntityId(receivingEntity) ||
    receivingEntity === ZeroHash ||
    observerState.entityId.toLowerCase() !== receivingEntity
  )
    throw new Error('CUSTODY_RESERVE_OBSERVER');
  const transfer = payment(receipt, encodedBatch, receivingEntity, allowedHubs(hubEntityId, hubEntityIds));
  const payer = receipt.issuer.toLowerCase();
  const { chainId, nonce, height, blockHash, timestamp, stackKey } = receipt;
  const depository = receipt.depository.toLowerCase();
  return verified.seal(
    {
      [brand]: true as const,
      // One execution per (stack, issuer, nonce). Signing a second tag must never create a second deposit.
      eventKey: `reserve:${chainId}:${depository}:${payer}:${nonce}`,
      chainId,
      depository,
      stackKey,
      payer,
      receivingEntity,
      batchHash: receipt.batchHash.toLowerCase(),
      nonce,
      height,
      blockHash,
      timestamp,
      encodedBatch: encodedBatch.toLowerCase(),
      ...transfer,
    },
    receipt,
  );
}

export type VerifiedReserveTransfer = ReturnType<typeof decodeVerifiedReserveTransfer>;

export function assertVerifiedReserveTransfer(value: unknown): asserts value is VerifiedReserveTransfer {
  if (!verified.read(value)) throw new Error('CUSTODY_RESERVE_UNVERIFIED');
}

/** For a later tag, prove the original receipt up to the current tip before checking the current board. */
export async function verifyReserveAttribution(
  transfer: VerifiedReserveTransfer,
  { description, hanko }: ReserveAttribution,
  { env, observerState, custodyEntityId, hubEntityId, hubEntityIds }: ReserveObserver & { env: EntityRuntimeContext },
) {
  assertVerifiedReserveTransfer(transfer);
  const receipt = verified.read(transfer);
  assertVerifiedHankoBatch(receipt, observerState);
  const { receivingEntity, payer } = transfer;
  const hubs = allowedHubs(hubEntityId, hubEntityIds);
  if (
    receivingEntity !== custodyEntityId.toLowerCase() ||
    (transfer.kind === 'r2c' &&
      (!isValidEntityId(transfer.hubEntityId) ||
        transfer.hubEntityId === ZeroHash ||
        transfer.hubEntityId === receivingEntity ||
        !hubs.has(transfer.hubEntityId)))
  )
    throw new Error('CUSTODY_RESERVE_OBSERVER');
  const { digest, userId } = paymentTag(receipt, description);
  const proof = await verifyHankoForHash(hanko, digest, payer, env, { observerState, allowPreviousBoard: false });
  if (!proof.valid || proof.entityId !== payer) throw new Error('CUSTODY_RESERVE_TAG_SIGNATURE');
  assertVerifiedHankoBatch(receipt, observerState);
  return verified.seal({ ...transfer, userId, description, hanko: hanko.toLowerCase() }, receipt);
}

export type VerifiedReserveDeposit = Awaited<ReturnType<typeof verifyReserveAttribution>>;

export type RecordedReserveTransfer = Readonly<{
  eventKey: string;
  chainId: number;
  height: number;
  depository: string;
  stackKey: string;
  payer: string;
  receivingEntity: string;
  batchHash: string;
  nonce: bigint;
  kind: 'r2r' | 'r2c';
  hubEntityId: string | null;
}>;

/**
 * Verify a late payer-signed attribution tag for a reserve transfer that was
 * already receipt-proven and persisted in `deposits.reserve_transfer`.
 * Because finality of the transfer was proven when it was recorded, late
 * attribution after >256 J blocks only needs the observer's current board state.
 */
export async function verifyRecordedReserveAttribution(
  recorded: RecordedReserveTransfer,
  { description, hanko }: ReserveAttribution,
  { env, observerState, custodyEntityId, hubEntityId, hubEntityIds }: ReserveObserver & { env: EntityRuntimeContext },
): Promise<Readonly<{ userId: string; description: string; hanko: string }>> {
  const anchor = localAnchor(observerState);
  const receivingEntity = custodyEntityId.toLowerCase();
  const hubs = allowedHubs(hubEntityId, hubEntityIds);
  const hub = recorded.hubEntityId?.toLowerCase();
  if (
    !Number.isInteger(recorded.height) ||
    recorded.height <= 0 ||
    anchor.height < recorded.height ||
    !isValidEntityId(receivingEntity) ||
    receivingEntity === ZeroHash ||
    observerState.entityId.toLowerCase() !== receivingEntity ||
    recorded.receivingEntity.toLowerCase() !== receivingEntity ||
    recorded.stackKey.toLowerCase() !== anchor.stackKey.toLowerCase() ||
    recorded.chainId !== anchor.chainId ||
    recorded.depository.toLowerCase() !== anchor.depository.toLowerCase() ||
    (recorded.kind === 'r2c' && (!hub || !isValidEntityId(hub) || hub === ZeroHash || hub === receivingEntity || !hubs.has(hub)))
  ) {
    throw new Error('CUSTODY_RESERVE_OBSERVER');
  }
  const payer = recorded.payer.toLowerCase();
  if (!isValidEntityId(payer) || payer === ZeroHash || payer === receivingEntity) {
    throw new Error('CUSTODY_RESERVE_OBSERVER');
  }
  const { digest, userId } = paymentTag(
    {
      issuer: payer,
      batchHash: recorded.batchHash.toLowerCase(),
      nonce: recorded.nonce,
      chainId: recorded.chainId,
      depository: recorded.depository.toLowerCase(),
    },
    description,
  );
  const proof = await verifyHankoForHash(hanko, digest, payer, env, { observerState, allowPreviousBoard: false });
  if (!proof.valid || proof.entityId !== payer) throw new Error('CUSTODY_RESERVE_TAG_SIGNATURE');
  const postAnchor = localAnchor(observerState);
  if (
    postAnchor.height < recorded.height ||
    observerState.entityId.toLowerCase() !== receivingEntity ||
    postAnchor.chainId !== anchor.chainId ||
    postAnchor.depository.toLowerCase() !== anchor.depository.toLowerCase() ||
    postAnchor.stackKey.toLowerCase() !== anchor.stackKey.toLowerCase()
  ) {
    throw new Error('CUSTODY_RESERVE_OBSERVER');
  }
  return { userId, description, hanko: hanko.toLowerCase() };
}

export function assertVerifiedReserveDeposit(value: unknown): asserts value is VerifiedReserveDeposit {
  assertVerifiedReserveTransfer(value);
  if (!Object.hasOwn(value, 'hanko')) throw new Error('CUSTODY_RESERVE_TAG_REQUIRED');
}
