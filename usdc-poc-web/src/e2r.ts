import { getAddress, Interface, isAddress, keccak256 } from 'ethers';
import { buildCollectiveEntityProposalTx } from '../../core/entity/auth/authorization';
import { hashEntityCommandTxs } from '../../core/entity/command/command-codec';
import { getCertifiedBoardStackKey } from '../../core/jurisdiction/machine/board-registry';
import { decodeJBatch } from '../../core/jurisdiction/machine/batch/codec';
import { batchOpCount } from '../../core/jurisdiction/machine/batch/limits';
import { asTokenId } from '../../core/account/tx/units';
import type { EntityTx } from '../../core/types/entity-tx';
import { hosted, HostedError, localBinding, readDeposit } from './hosted';
import type { Binding, FrameSubmission, HostedSession, PreparedFrame, Receipt, SigningRequest } from './hosted';
import type { WalletTransaction, Wallet } from './metamask';
import { signTyped, verifyTypedRequest } from './metamask';

const usdc = { tokenId: asTokenId(1), amount: 1_000_000n };
const approve = new Interface(['function approve(address spender, uint256 amount) returns (bool)']);
const depository = new Interface(['function processBatch(bytes,bytes,uint256)']);

export type BatchOperation =
  | { kind: 'e2r'; tokenAddress: string }
  | { kind: 'r2c'; counterpartyId: string };

type WalletAttempt =
  { status: 'awaitingTransaction'; transaction: WalletTransaction } | { status: 'wireCommitted'; hash: string };
type Approval = (WalletAttempt | { status: 'approved'; hash?: string }) & {
  runId: string;
  entityId: string;
  tokenAddress: string;
};

export type BatchDraft = {
  digest: string;
  frameHash: string;
  encodedBatch: string;
  entityNonce: bigint;
  manifest: [SigningRequest, SigningRequest];
  signatures: string[];
};
export type BatchSigningRequest = SigningRequest & { jPrefix?: SigningRequest; authorization?: import('./journey/terms').Offer };
export type BatchCommand = { digest: string; signature: string; jPrefix?: SigningRequest; termsDigest?: string };

function intent(binding: Binding, operation?: BatchOperation) {
  return {
    entityId: binding.entityId,
    tokenId: usdc.tokenId,
    amount: String(usdc.amount),
    ...(operation?.kind === 'r2c' && { counterpartyId: operation.counterpartyId }),
  };
}

export function assertHash(hash: unknown): void {
  if (typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/.test(hash)) {
    throw new Error('The Runtime returned an invalid transaction hash.');
  }
}

export async function readApproval(session: HostedSession, binding: Binding): Promise<Approval> {
  const approval = await hosted<Approval>('e2r/approval', intent(binding));
  if (approval.runId !== session.runId || approval.entityId !== binding.entityId || !isAddress(approval.tokenAddress)) {
    throw new Error('The approval belongs to a different hosted run or token.');
  }
  if (approval.status === 'awaitingTransaction') {
    const tx = approval.transaction;
    if (
      tx.to.toLowerCase() !== approval.tokenAddress.toLowerCase() ||
      tx.data !== approve.encodeFunctionData('approve', [binding.depositoryAddress, usdc.amount]) ||
      !tx.gas ||
      BigInt(tx.gas) <= 0n ||
      !tx.maxFeePerGas ||
      !tx.maxPriorityFeePerGas ||
      BigInt(tx.maxPriorityFeePerGas) > BigInt(tx.maxFeePerGas)
    ) {
      throw new Error('The transaction must approve exactly 1 USDC for this Depository with bounded fees.');
    }
  } else if (approval.status === 'wireCommitted' || approval.hash !== undefined) {
    assertHash(approval.hash);
  }
  return approval;
}

function verifyBatch(encoded: string, binding: Binding, operation: BatchOperation): void {
  const { entityId, batch } = decodeJBatch(encoded);
  if (entityId !== binding.entityId || batchOpCount(batch) !== 1) {
    throw new Error('The batch must contain exactly one operation for the bound Entity.');
  }
  if (operation.kind === 'r2c') {
    const [collateral] = batch.reserveToCollateral;
    const pair = collateral?.pairs[0];
    if (
      collateral?.receivingEntity !== entityId ||
      collateral.tokenId !== usdc.tokenId ||
      collateral.pairs.length !== 1 ||
      pair?.entity !== operation.counterpartyId ||
      pair.amount !== usdc.amount
    ) {
      throw new Error('The batch must move exactly 1 USDC from source reserve to the bound Hub Account.');
    }
    return;
  }
  const [deposit] = batch.externalTokenToReserve;
  if (
    !deposit ||
    deposit.entity !== entityId ||
    deposit.contractAddress.toLowerCase() !== operation.tokenAddress.toLowerCase() ||
    deposit.internalTokenId !== usdc.tokenId ||
    deposit.tokenType !== 0 ||
    deposit.externalTokenId !== 0n ||
    deposit.amount !== usdc.amount
  ) {
    throw new Error('The batch must deposit exactly 1 USDC to the bound Entity.');
  }
}

function sourceOperation(operation: BatchOperation): EntityTx {
  if (operation.kind === 'r2c') {
    return { type: 'r2c', data: { counterpartyId: operation.counterpartyId, tokenId: usdc.tokenId, amount: usdc.amount } };
  }
  return {
    type: 'e2r',
    data: {
      contractAddress: getAddress(operation.tokenAddress),
      tokenType: 0,
      externalTokenId: 0n,
      internalTokenId: usdc.tokenId,
      amount: usdc.amount,
    },
  };
}

function verifyCommand(request: SigningRequest, binding: Binding, wallet: Wallet, operation: BatchOperation): void {
  const { primaryType, message } = request.typedData;
  const txsHash = hashEntityCommandTxs([
    buildCollectiveEntityProposalTx(wallet.address, [
      sourceOperation(operation),
      { type: 'j_broadcast', data: {} },
    ]),
  ]);
  if (
    primaryType !== 'EntityCommand' ||
    message.authorSignerId !== wallet.address ||
    message.authorSigner?.toLowerCase() !== wallet.address ||
    message.stackKey !== getCertifiedBoardStackKey(binding) ||
    message.txsHash !== txsHash
  ) {
    throw new Error('The signing request must authorize exactly 1 USDC for the bound wallet and stack.');
  }
}

function verifyManifest(prepared: PreparedFrame & { encodedBatch: string }, digest: string): BatchDraft {
  const [entity, batch] = prepared.manifest;
  if (
    prepared.status !== 'awaitingFrameSignatures' ||
    prepared.digest !== digest ||
    prepared.manifest.length !== 2 ||
    entity?.type !== 'entityFrame' ||
    entity.typedData?.primaryType !== 'EntityFrameCertificate' ||
    entity.typedData.message.frameHash !== prepared.frame.hash ||
    Number(entity.typedData.message.height) !== prepared.frame.height ||
    batch?.type !== 'jBatch' ||
    batch.typedData?.primaryType !== 'DepositoryBatch' ||
    batch.typedData.message.encodedBatchHash !== keccak256(prepared.encodedBatch) ||
    !batch.typedData.message.nonce
  ) {
    throw new Error('The hosted Runtime returned a different deposit signing manifest.');
  }
  return {
    digest,
    frameHash: prepared.frame.hash,
    encodedBatch: prepared.encodedBatch,
    entityNonce: BigInt(batch.typedData.message.nonce),
    manifest: [
      { digest: entity.hash, typedData: entity.typedData },
      { digest: batch.hash, typedData: batch.typedData },
    ],
    signatures: [],
  };
}

export async function prepareBatchCommand(
  session: HostedSession,
  wallet: Wallet,
  operation: BatchOperation,
  signal?: AbortSignal,
) {
  const binding = localBinding(session);
  const request = await hosted<BatchSigningRequest>(
    `${operation.kind}/prepare`, intent(binding, operation), signal,
  );
  verifyCommand(request, binding, wallet, operation);
  verifyTypedRequest(binding, request);
  return request;
}

export async function signBatchCommand(
  session: HostedSession,
  wallet: Wallet,
  operation: BatchOperation,
  prepared?: BatchSigningRequest,
): Promise<BatchCommand> {
  const request = prepared ?? await prepareBatchCommand(session, wallet, operation);
  const authorization = request.authorization;
  if (operation.kind === 'r2c' && (authorization?.status !== 'authorized' || authorization.stage !== 'r2c' ||
      authorization.terms.expiresAt <= Date.now()))
    throw new HostedError(409, 'The R2C authorization changed. Wait for the updated request.');
  if (authorization) assertHash(authorization.digest);
  const signature = await signTyped(wallet, localBinding(session), request);
  return { digest: request.digest, signature, ...(request.jPrefix && { jPrefix: request.jPrefix }),
    ...(authorization && { termsDigest: authorization.digest }) };
}

async function signBasePrefix(session: HostedSession, wallet: Wallet, request: SigningRequest): Promise<string> {
  const view = await readDeposit(session);
  const { primaryType, message } = request.typedData;
  const target = Number(message.targetEntityHeight);
  if (
    primaryType !== 'JPrefixAttestation' ||
    message.validatorId?.toLowerCase() !== wallet.address ||
    Number(message.baseHeight) !== view.certifiedThroughHeight ||
    message.baseHeight !== message.scannedThroughHeight ||
    !Number.isSafeInteger(target) ||
    target <= 0
  ) {
    throw new HostedError(409, 'The deposit J-prefix does not match the current certified height.');
  }
  return signTyped(wallet, view, request);
}

export async function verifyBatchCommand(
  session: HostedSession,
  wallet: Wallet,
  operation: BatchOperation,
  command: BatchCommand,
): Promise<BatchDraft> {
  const binding = localBinding(session);
  const { digest, signature, jPrefix, termsDigest } = command;
  const jPrefixSignature = jPrefix && (await signBasePrefix(session, wallet, jPrefix));
  const prepared = await hosted<PreparedFrame & { encodedBatch: string }>(`${operation.kind}/verify`, {
    ...intent(binding, operation),
    digest,
    signature,
    ...(termsDigest && { termsDigest }),
    ...(jPrefixSignature && { jPrefixSignature }),
  });
  if (jPrefix && prepared.frame.height !== Number(jPrefix.typedData.message.targetEntityHeight)) {
    throw new HostedError(409, 'The deposit frame does not match the signed J-prefix round.');
  }
  verifyBatch(prepared.encodedBatch, binding, operation);
  return verifyManifest(prepared, digest);
}

export async function commitBatch(packet: FrameSubmission): Promise<void> {
  const result = await hosted<Receipt>('command/commit', packet);
  if (result.status !== 'committed' || result.digest !== packet.digest || result.frameHash !== packet.frameHash) {
    throw new Error('The Runtime returned a receipt for a different deposit frame.');
  }
}

export async function readBatchAttempt(
  binding: Binding,
  operation: BatchOperation,
  draft?: BatchDraft,
): Promise<WalletAttempt | null> {
  const attempt = await hosted<WalletAttempt>(`${operation.kind}/transaction`, { entityId: binding.entityId }).catch(reason => {
    if (
      reason instanceof HostedError && reason.status === 409 &&
      reason.message === 'HOSTED_E2R_ATTEMPT_NOT_PENDING'
    ) {
      return null;
    }
    throw reason;
  });
  if (attempt?.status === 'wireCommitted') assertHash(attempt.hash);
  if (attempt?.status !== 'awaitingTransaction') return attempt;
  const tx = attempt.transaction;
  if (tx.to.toLowerCase() !== binding.depositoryAddress.toLowerCase()) {
    throw new Error('The deposit transaction belongs to a different Depository.');
  }
  const [encoded, , nonce] = depository.decodeFunctionData('processBatch', tx.data);
  verifyBatch(encoded, binding, operation);
  if (draft && (encoded !== draft.encodedBatch || nonce !== draft.entityNonce)) {
    throw new Error('The deposit calldata does not match the authorized batch.');
  }
  return attempt;
}
