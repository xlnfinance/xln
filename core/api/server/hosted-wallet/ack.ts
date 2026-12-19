import { getHostedWalletBindings } from '../../../runtime/j-submit/evm/hosted-wallet-binding';
import { accountInputProposal } from '../../../account/consensus/flush';
import { accountHasProposableMempool } from '../../../entity/consensus/account/mempool-eligibility';
import { prepareEntityTransactionForSigning } from '../../../entity/consensus/input/consensus';
import type { EntityReplica } from '../../../entity/types';
import { MalformedEntityFrameInputError } from '../../../entity/tx/processing/invariant-errors';
import { requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import { keccakBytesHash } from '../../../protocol/crypto/keccak-text';
import { canonicalConsensusValuesEqual, encodeCanonicalConsensusBytes } from '../../../protocol/serialization/binary-codec';
import { hostedAccountAckDisposition, readHostedAccountAck } from '../../../runtime/mempool/hosted-account-ack';
import { requireRuntimeMempool } from '../../../runtime/mempool/input-queue';
import type { RuntimeReplica } from '../../../runtime/types';
import type { AccountInput } from '../../../types/account';
import { requireHostedWalletHash } from './command';
import { buildHostedFrameManifest } from './manifest';
import { readHostedSessionBinding, HostedWalletRequestError, type Session } from './session';

export const hashHostedAccountAck = (input: AccountInput): string =>
  keccakBytesHash(encodeCanonicalConsensusBytes(input));

export const prepareHostedAccountFrame = async (
  env: RuntimeReplica, replica: NonNullable<ReturnType<typeof getHostedWalletBindings>[number]>['replica'],
  routed: Parameters<typeof readHostedAccountAck>[1],
) => {
  const ack = readHostedAccountAck(env, routed);
  if (!ack) throw new HostedWalletRequestError(409, 'HOSTED_ACK_NOT_READY');
  const targetEntityId = ack.input.fromEntityId;
  const prepared = await prepareEntityTransactionForSigning(env, replica, ack.tx);
  if (prepared.kind !== 'prepared') throw new HostedWalletRequestError(409, prepared.reason);
  const committed = prepared.state.accounts.get(targetEntityId);
  const expected = ack.proposal ? {
    height: ack.proposal.frame.height, frameHash: ack.proposal.frame.stateHash, frameHanko: ack.proposal.frameHanko,
  } : ack.ack;
  if (!expected || committed?.currentHeight !== expected.height || committed.currentFrame.stateHash !== expected.frameHash ||
      committed.counterpartyFrameHanko !== expected.frameHanko) {
    throw new HostedWalletRequestError(409, 'HOSTED_ACK_DID_NOT_ADVANCE_ACCOUNT');
  }
  const manifest = buildHostedFrameManifest(replica, targetEntityId, prepared);
  return {
    ...manifest, ack: ack.input, digest: hashHostedAccountAck(ack.input),
    peer: prepared.outputs.some(output => output.entityId === targetEntityId) ? targetEntityId : undefined,
  };
};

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

const pendingSettlementHanko = (replica: EntityReplica, peer: string) => {
  const account = replica.state.accounts.get(peer);
  if (!account || !accountHasProposableMempool(account, replica.state)) return undefined;
  return account.mempool.find(tx => tx.type === 'settle_transition' && tx.data.kind === 'hanko' && tx.data.postProof.hanko);
};

export const hostedSettlementAckPending = (replica: EntityReplica, peer: string): boolean =>
  pendingSettlementHanko(replica, peer) !== undefined;

const prepareHostedSettlementAck = async (env: RuntimeReplica, replica: EntityReplica, peer: string, session: Session) => {
  const hanko = pendingSettlementHanko(replica, peer);
  if (!hanko) throw new HostedWalletRequestError(409, 'HOSTED_ACK_NOT_READY');
  // The prior Entity frame already signed and attached the exact settlement
  // witness. Only the next bilateral Account proposal can commit that Hanko.
  const prepared = await prepareEntityTransactionForSigning(env, replica);
  if (prepared.kind !== 'prepared') throw new HostedWalletRequestError(409, prepared.reason);
  const committed = prepared.outputs.some(output => output.entityId === peer && output.entityTxs?.some(tx =>
    tx.type === 'accountInput' && accountInputProposal(tx.data)?.frame.accountTxs.some(proposed =>
      canonicalConsensusValuesEqual(proposed, hanko))));
  if (!committed) throw new HostedWalletRequestError(409, 'HOSTED_ACK_NOT_READY');
  const manifest = buildHostedFrameManifest(replica, peer, prepared);
  const digest = manifest.frame.hash;
  if (manifest.status === 'awaitingFrameSignatures') session.preparedAcks.set(replica.entityId, { digest, draft: {
    frame: manifest.frame, afterRuntimeHeight: env.state.height, targetEntityId: peer,
  } });
  return { digest, ...manifest };
};

export const prepareHostedAck = async (
  env: RuntimeReplica, wallet: string, session: Session, body: Record<string, unknown>,
) => {
  const { entityId, targetEntityId } = readAckRequest(body);
  const binding = readHostedSessionBinding(env, wallet, session, entityId);
  if (!binding) throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
  const mempool = requireRuntimeMempool(env);
  for (const queued of mempool.entityInputs) {
    if (!queued.from || queued.atomicCrossJurisdictionPair || queued.entityId !== entityId || hostedAccountAckDisposition(env, queued) !== 'pending') continue;
    const ack = readHostedAccountAck(env, queued);
    if (ack?.input.fromEntityId !== targetEntityId) continue;
    const prepared = await prepareHostedAccountFrame(env, binding.replica, queued).catch((error: unknown) => {
      if (!(error instanceof MalformedEntityFrameInputError) || error.txType !== 'accountInput') throw error;
      mempool.entityInputs = mempool.entityInputs.filter(input => input !== queued);
      env.warn('network', 'HOSTED_ACCOUNT_ACK_REJECTED', { entityId, targetEntityId, reason: error.rejection }, entityId);
      return null;
    });
    if (prepared === null) continue;
    const { peer, digest, ...manifest } = prepared;
    if (manifest.status === 'awaitingFrameSignatures') {
      session.preparedAcks.set(entityId, { digest, draft: {
        frame: manifest.frame, afterRuntimeHeight: env.state.height,
        ...(peer ? { targetEntityId: peer } : {}),
      } });
    }
    return { digest, ...manifest };
  }
  return prepareHostedSettlementAck(env, binding.replica, targetEntityId, session);
};
