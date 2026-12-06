import { prepareEntityTransactionForSigning } from '../../../entity/consensus/input/consensus';
import { MalformedEntityFrameInputError } from '../../../entity/tx/processing/invariant-errors';
import { requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import { keccakBytesHash } from '../../../protocol/crypto/keccak-text';
import { encodeCanonicalConsensusBytes } from '../../../protocol/serialization/binary-codec';
import { hostedAccountAckDisposition, readHostedAccountAck } from '../../../runtime/mempool/hosted-account-ack';
import { requireRuntimeMempool } from '../../../runtime/mempool/input-queue';
import type { RuntimeReplica } from '../../../runtime/types';
import type { AccountInput } from '../../../types/account';
import { getHostedWalletBindings, requireHostedWalletHash } from './command';
import { buildHostedFrameManifest } from './manifest';
import { HostedWalletRequestError, type Session } from './session';

export const hashHostedAccountAck = (input: AccountInput): string =>
  keccakBytesHash(encodeCanonicalConsensusBytes(input));

const readAckRequest = (body: Record<string, unknown>) => {
  try {
    requireExactBoundaryKeys(body, ['entityId', 'targetEntityId'], [], 'HOSTED_ACK_FIELDS_INVALID');
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_ACK_FIELDS_INVALID');
  }
  return {
    entityId: requireHostedWalletHash(body['entityId'], 'HOSTED_ENTITY_ID_INVALID'),
    targetEntityId: requireHostedWalletHash(body['targetEntityId'], 'HOSTED_COUNTERPARTY_ID_INVALID'),
  };
};

export const prepareHostedAck = async (
  env: RuntimeReplica, wallet: string, session: Session, body: Record<string, unknown>,
) => {
  const { entityId, targetEntityId } = readAckRequest(body);
  const binding = getHostedWalletBindings(env, wallet).find(entry => entry.entityId === entityId && entry.chainId === session.chainId);
  if (!binding) throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
  const mempool = requireRuntimeMempool(env);
  for (const queued of mempool.entityInputs) {
    if (!queued.from || queued.entityId !== entityId || hostedAccountAckDisposition(env, queued) !== 'pending') continue;
    const ack = readHostedAccountAck(env, queued);
    if (ack?.input.fromEntityId !== targetEntityId) continue;
    const prepared = await prepareEntityTransactionForSigning(env, binding.replica, ack.tx).catch((error: unknown) => {
      if (!(error instanceof MalformedEntityFrameInputError) || error.txType !== 'accountInput') throw error;
      mempool.entityInputs = mempool.entityInputs.filter(input => input !== queued);
      env.warn('network', 'HOSTED_ACCOUNT_ACK_REJECTED', { entityId, targetEntityId, reason: error.rejection }, entityId);
      return null;
    });
    if (prepared === null) continue;
    if (prepared.kind !== 'prepared') throw new HostedWalletRequestError(409, prepared.reason);
    const committed = prepared.state.accounts.get(targetEntityId);
    const expectedHeight = ack.proposal?.frame.height ?? ack.ack.height;
    const expectedHash = ack.proposal?.frame.stateHash ?? ack.ack.frameHash;
    const expectedHanko = (ack.proposal ?? ack.ack).frameHanko;
    if (committed?.currentHeight !== expectedHeight || committed.currentFrame.stateHash !== expectedHash ||
      committed.counterpartyFrameHanko !== expectedHanko) {
      throw new HostedWalletRequestError(409, 'HOSTED_ACK_DID_NOT_ADVANCE_ACCOUNT');
    }
    const manifest = buildHostedFrameManifest(binding.replica, targetEntityId, prepared);
    const digest = hashHostedAccountAck(ack.input);
    if (manifest.status === 'awaitingFrameSignatures') {
      session.preparedAcks.set(entityId, { digest, draft: {
        frame: manifest.frame, afterRuntimeHeight: env.state.height,
        ...(prepared.outputs.some(output => output.entityId === targetEntityId) ? { targetEntityId } : {}),
      } });
    }
    return { digest, ack: ack.input, ...manifest };
  }
  throw new HostedWalletRequestError(409, 'HOSTED_ACK_NOT_READY');
};
