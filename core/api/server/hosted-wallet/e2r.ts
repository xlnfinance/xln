import { getHostedWalletBindings } from '../../../runtime/j-submit/evm/hosted-wallet-binding';
import { verifyAccountSignature } from '../../../account/crypto';
import { asTokenId } from '../../../account/tx/units';
import { buildCollectiveEntityProposalTx } from '../../../entity/auth/authorization';
import { buildUnsignedEntityCommand } from '../../../entity/command';
import { hashEntityCommand } from '../../../entity/command/command-codec';
import { prepareEntityTransactionForSigning } from '../../../entity/consensus/input/consensus';
import { batchOpCount, isBatchEmpty } from '../../../jurisdiction/machine/batch';
import {
  buildPendingBaseJPrefixAttestation, computeJPrefixAttestationDigest,
  mergeJPrefixAttestations,
} from '../../../jurisdiction/machine/history/j-prefix-consensus';
import { UINT256_MAX } from '../../../protocol/boundary/integer-ranges';
import { requireBoundaryInteger, requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import { getLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';
import { isHostedR2CBatch } from '../../../runtime/j-submit/evm/hosted-wallet-batch';
import type { RuntimeReplica } from '../../../runtime/types';
import { hostedCommandTypedData, readHostedWalletSignature, requireHostedCommandProof, requireHostedWalletHash } from './command';
import { buildHostedFrameManifest } from './manifest';
import { prepareBaseJPrefix } from './j-prefix/prepare';
import { jWalletSnapshotAllowance } from './approval/wallet-snapshot';
import { readHostedR2CCounterparty, requireHostedR2CPosition } from './r2c/batch';
import { HostedWalletRequestError, type Session } from './session';

export type HostedIngress = 'e2r' | 'r2c';
type R2CScope = Readonly<{ tokenId: number; termsDigest: string }>;

export const readHostedE2RIntent = (body: Record<string, unknown>, signed: boolean, operation: HostedIngress = 'e2r') => {
  try {
    requireExactBoundaryKeys(body, ['entityId', 'tokenId', 'amount', ...(operation === 'r2c' ? ['counterpartyId'] : []),
      ...(signed ? ['digest', 'signature'] : []), ...(signed && operation === 'r2c' ? ['termsDigest'] : [])],
      signed ? ['jPrefixSignature'] : [], 'HOSTED_E2R_FIELDS_INVALID');
    const tokenId = asTokenId(requireBoundaryInteger(body['tokenId'], 'HOSTED_TOKEN_ID_INVALID', 1));
    const value = body['amount'];
    if (typeof value !== 'string' || !/^[1-9][0-9]{0,77}$/.test(value) || BigInt(value) > UINT256_MAX) {
      throw new Error('HOSTED_E2R_AMOUNT_INVALID');
    }
    return {
      entityId: requireHostedWalletHash(body['entityId'], 'HOSTED_ENTITY_ID_INVALID'), tokenId, amount: BigInt(value),
      ...(operation === 'r2c' ? { counterpartyId: readHostedR2CCounterparty(body) } : {}),
    };
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_E2R_FIELDS_INVALID');
  }
};

const prepareE2RCommand = async (
  env: RuntimeReplica, wallet: string, session: Session, intent: ReturnType<typeof readHostedE2RIntent>, r2c?: R2CScope,
) => {
  const binding = getHostedWalletBindings(env, wallet).find(entry => entry.entityId === intent.entityId && entry.chainId === session.chainId);
  if (!binding) throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
  const { replica } = binding;
  const { state } = replica;
  const adapter = getLiveJAdapter(env, binding.jurisdictionName);
  if (adapter?.mode !== 'rpc' || adapter.chainId !== binding.chainId ||
    adapter.addresses.depository.toLowerCase() !== binding.depositoryAddress.toLowerCase()) {
    throw new HostedWalletRequestError(503, 'HOSTED_E2R_STACK_UNAVAILABLE');
  }
  const pending = state.jBatchState;
  if (pending && (pending.sentBatch || !isBatchEmpty(pending.batch) || pending.recoveryBatches?.length)) {
    throw new HostedWalletRequestError(409, 'HOSTED_E2R_BATCH_BUSY');
  }
  const operation = intent.counterpartyId
    ? prepareR2C(replica, intent.counterpartyId, intent.tokenId, intent.amount, r2c)
    : await prepareExternalDeposit(adapter, wallet, binding.depositoryAddress, intent);
  const command = buildUnsignedEntityCommand(env, state, wallet, [buildCollectiveEntityProposalTx(wallet, [
    operation, { type: 'j_broadcast', data: {} },
  ])]);
  return { replica, command, digest: hashEntityCommand(command), binding };
};

const prepareR2C = (
  replica: import('../../../entity/types').EntityReplica, counterpartyId: string, tokenId: number, amount: bigint, scope?: R2CScope,
) => {
  if (!scope || scope.tokenId !== tokenId) throw new HostedWalletRequestError(409, 'HOSTED_JOURNEY_INGRESS_CHANGED');
  requireHostedR2CPosition(replica, counterpartyId, tokenId, amount);
  return { type: 'r2c', data: { counterpartyId, tokenId, amount } } as const;
};

const prepareExternalDeposit = async (
  adapter: NonNullable<ReturnType<typeof getLiveJAdapter>>, wallet: string, depository: string,
  { tokenId, amount }: ReturnType<typeof readHostedE2RIntent>,
) => {
  const token = (await adapter.getTokenRegistry()).find(row => row.tokenId === tokenId && row.tokenType === 0);
  if (!token) throw new HostedWalletRequestError(409, 'HOSTED_E2R_TOKEN_NOT_REGISTERED');
  if (await jWalletSnapshotAllowance(adapter, wallet, token.address, depository) < amount)
    throw new HostedWalletRequestError(409, 'HOSTED_E2R_ALLOWANCE_INSUFFICIENT');
  return { type: 'e2r', data: { contractAddress: token.address, tokenType: token.tokenType, externalTokenId: token.externalTokenId,
    internalTokenId: token.tokenId, amount } } as const;
};

export const withSignedBasePrefix = (env: RuntimeReplica, wallet: string, replica: import('../../../entity/types').EntityReplica, value: unknown) => {
  const vote = buildPendingBaseJPrefixAttestation(replica);
  if (!vote && value === undefined) return replica;
  if (!vote || value === undefined) throw new HostedWalletRequestError(409, 'HOSTED_E2R_J_PREFIX_CHANGED');
  const signature = readHostedWalletSignature(value, 'HOSTED_E2R_J_PREFIX_INVALID');
  if (!verifyAccountSignature(env, wallet, computeJPrefixAttestationDigest(replica.state, vote), signature))
    throw new HostedWalletRequestError(403, 'HOSTED_E2R_J_PREFIX_REJECTED');
  // The certified frame carries this vote. A pending observation can still
  // invalidate the base before commit without freezing an unsigned round.
  const jPrefixRound = mergeJPrefixAttestations(env, replica.state, replica.jPrefixRound,
    new Map([[wallet, { ...vote, signature }]]));
  return { ...replica, jPrefixRound };
};

export const prepareHostedIngress = async (
  env: RuntimeReplica, wallet: string, session: Session, body: Record<string, unknown>, operation: HostedIngress, scope?: R2CScope,
) => {
  const intent = readHostedE2RIntent(body, false, operation);
  const prepared = await prepareE2RCommand(env, wallet, session, intent, scope);
  const { command, digest } = prepared;
  const entry = session.preparedCommands.get(intent.entityId);
  if (entry?.digest !== digest || entry.termsDigest !== scope?.termsDigest)
    session.preparedCommands.set(intent.entityId, { digest, ...(scope && { termsDigest: scope.termsDigest }) });
  return { command, digest, typedData: hostedCommandTypedData(command),
    jPrefix: prepareBaseJPrefix(prepared.replica, prepared.binding) ?? undefined };
};

export const verifyHostedIngress = async (
  env: RuntimeReplica, wallet: string, session: Session, body: Record<string, unknown>, operation: HostedIngress, scope?: R2CScope,
) => {
  const intent = readHostedE2RIntent(body, true, operation);
  const entry = session.preparedCommands.get(intent.entityId);
  if (!entry || entry.digest !== body['digest']) throw new HostedWalletRequestError(409, 'HOSTED_COMMAND_NOT_PREPARED');
  if (scope && (body['termsDigest'] !== scope.termsDigest || entry.termsDigest !== scope.termsDigest))
    throw new HostedWalletRequestError(409, 'HOSTED_JOURNEY_TERMS_CHANGED');
  const prepared = await prepareE2RCommand(env, wallet, session, intent, scope);
  const signed = requireHostedCommandProof(env, prepared, body);
  const replica = withSignedBasePrefix(env, wallet, prepared.replica, body['jPrefixSignature']);
  const candidate = await prepareEntityTransactionForSigning(env, replica, signed);
  if (candidate.kind !== 'prepared') throw new HostedWalletRequestError(409, candidate.reason);
  const sent = candidate.state.jBatchState?.sentBatch;
  const expectedBatch = sent && (intent.counterpartyId
    ? isHostedR2CBatch(sent.batch, intent.entityId, intent.counterpartyId, intent.tokenId)
    : batchOpCount(sent.batch) === 1 && sent.batch.externalTokenToReserve[0]?.amount === intent.amount);
  if (!sent || !expectedBatch || !candidate.frame.hashesToSign.some(entry => entry.type === 'jBatch')) {
    throw new HostedWalletRequestError(409, 'HOSTED_E2R_BATCH_NOT_PREPARED');
  }
  const manifest = buildHostedFrameManifest(prepared.replica, undefined, candidate);
  if (manifest.status === 'awaitingFrameSignatures') entry.draft = {
    frame: manifest.frame, afterRuntimeHeight: env.state.height, ingress: operation,
    ...(scope && { ingressTermsDigest: scope.termsDigest }),
  };
  return { ...manifest, command: signed, digest: entry.digest, encodedBatch: sent.encodedBatch };
};
