import { asTokenId } from '../../../account/tx/units';
import { buildCollectiveEntityProposalTx } from '../../../entity/auth/authorization';
import { buildUnsignedEntityCommand } from '../../../entity/command';
import { hashEntityCommand } from '../../../entity/command/command-codec';
import { prepareEntityTransactionForSigning } from '../../../entity/consensus/input/consensus';
import { batchOpCount, isBatchEmpty } from '../../../jurisdiction/machine/batch';
import { UINT256_MAX } from '../../../protocol/boundary/integer-ranges';
import { requireBoundaryInteger, requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import { getLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';
import type { RuntimeReplica } from '../../../runtime/types';
import { getHostedWalletBindings, hostedCommandTypedData, requireHostedCommandProof, requireHostedWalletHash } from './command';
import { buildHostedFrameManifest } from './manifest';
import { HostedWalletRequestError, type Session } from './session';

const readIntent = (body: Record<string, unknown>, signed: boolean) => {
  try {
    requireExactBoundaryKeys(body, ['entityId', 'tokenId', 'amount', ...(signed ? ['digest', 'signature'] : [])], [], 'HOSTED_E2R_FIELDS_INVALID');
    const tokenId = asTokenId(requireBoundaryInteger(body['tokenId'], 'HOSTED_TOKEN_ID_INVALID', 1));
    const value = body['amount'];
    if (typeof value !== 'string' || !/^[1-9][0-9]{0,77}$/.test(value) || BigInt(value) > UINT256_MAX) {
      throw new Error('HOSTED_E2R_AMOUNT_INVALID');
    }
    return { entityId: requireHostedWalletHash(body['entityId'], 'HOSTED_ENTITY_ID_INVALID'), tokenId, amount: BigInt(value) };
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_E2R_FIELDS_INVALID');
  }
};

const prepareE2RCommand = async (
  env: RuntimeReplica, wallet: string, session: Session, intent: ReturnType<typeof readIntent>,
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
  const token = (await adapter.getTokenRegistry()).find(row => row.tokenId === intent.tokenId && row.tokenType === 0);
  if (!token) throw new HostedWalletRequestError(409, 'HOSTED_E2R_TOKEN_NOT_REGISTERED');
  const command = buildUnsignedEntityCommand(env, state, wallet, [buildCollectiveEntityProposalTx(wallet, [
    { type: 'e2r', data: { contractAddress: token.address, tokenType: token.tokenType, externalTokenId: token.externalTokenId,
      internalTokenId: token.tokenId, amount: intent.amount } },
    { type: 'j_broadcast', data: {} },
  ])]);
  return { replica, command, digest: hashEntityCommand(command) };
};

export const prepareHostedE2R = async (env: RuntimeReplica, wallet: string, session: Session, body: Record<string, unknown>) => {
  const intent = readIntent(body, false);
  const { command, digest } = await prepareE2RCommand(env, wallet, session, intent);
  if (session.preparedCommands.get(intent.entityId)?.digest !== digest) session.preparedCommands.set(intent.entityId, { digest });
  return { command, digest, typedData: hostedCommandTypedData(command) };
};

export const verifyHostedE2R = async (env: RuntimeReplica, wallet: string, session: Session, body: Record<string, unknown>) => {
  const intent = readIntent(body, true);
  const entry = session.preparedCommands.get(intent.entityId);
  if (!entry || entry.digest !== body['digest']) throw new HostedWalletRequestError(409, 'HOSTED_COMMAND_NOT_PREPARED');
  const prepared = await prepareE2RCommand(env, wallet, session, intent);
  const signed = requireHostedCommandProof(env, prepared, body);
  const candidate = await prepareEntityTransactionForSigning(env, prepared.replica, signed);
  if (candidate.kind !== 'prepared') throw new HostedWalletRequestError(409, candidate.reason);
  const sent = candidate.state.jBatchState?.sentBatch;
  if (!sent || batchOpCount(sent.batch) !== 1 || sent.batch.externalTokenToReserve[0]?.amount !== intent.amount ||
    !candidate.frame.hashesToSign.some(entry => entry.type === 'jBatch')) {
    throw new HostedWalletRequestError(409, 'HOSTED_E2R_BATCH_NOT_PREPARED');
  }
  const manifest = buildHostedFrameManifest(prepared.replica, undefined, candidate);
  if (manifest.status === 'awaitingFrameSignatures') entry.draft = { frame: manifest.frame, afterRuntimeHeight: env.state.height };
  return { ...manifest, command: signed, digest: entry.digest };
};
