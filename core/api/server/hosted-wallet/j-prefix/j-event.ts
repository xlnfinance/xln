import { TypedDataEncoder } from 'ethers';
import { verifyAccountSignature } from '../../../../account/crypto';
import { prepareEntityTransactionForSigning } from '../../../../entity/consensus/input/consensus';
import { getReplicaProposalLeader } from '../../../../entity/consensus/leader';
import type { EntityReplica } from '../../../../entity/types';
import type { DepositoryHankoDomain } from '../../../../hanko/onchain-domain';
import { getJEventRangeTypedData } from '../../../../jurisdiction/machine/history-consensus';
import {
  buildUnsignedCertifiedJRange, hasCurrentRoundJPrefixAttestation,
} from '../../../../jurisdiction/machine/history/j-prefix-consensus';
import { requireBoundaryInteger, requireExactBoundaryKeys } from '../../../../protocol/boundary-validation';
import type { RuntimeReplica } from '../../../../runtime/types';
import { readHostedWalletSignature, requireHostedWalletHash } from '../command';
import { buildHostedFrameManifest } from '../manifest';
import { readHostedSessionBinding, HostedWalletRequestError, type Session } from '../session';

export const resolveHostedJEvent = (env: RuntimeReplica, replica: EntityReplica, stack: DepositoryHankoDomain) => {
  const certificate = replica.jPrefixRound?.certificate;
  if (!certificate || certificate.selected.scannedThroughHeight <= replica.state.lastFinalizedJHeight
    || !hasCurrentRoundJPrefixAttestation(replica)) return null;
  const proposer = getReplicaProposalLeader(replica).activeValidatorId;
  const data = buildUnsignedCertifiedJRange(env, replica, certificate, proposer);
  const { domain, types, message } = getJEventRangeTypedData(stack, {
    entityId: replica.entityId, signerId: data.from, ...data,
  });
  return {
    data,
    request: {
      targetEntityHeight: certificate.targetEntityHeight,
      parentFrameHash: certificate.parentFrameHash,
      scannedThroughHeight: data.scannedThroughHeight,
      signingRequest: {
        digest: TypedDataEncoder.hash(domain, types, message),
        typedData: TypedDataEncoder.getPayload(domain, types, message),
      },
    },
  };
};

const readRangeProof = (body: Record<string, unknown>) => {
  try {
    requireExactBoundaryKeys(body, ['entityId', 'digest', 'signature', 'targetEntityHeight', 'parentFrameHash'], [],
      'HOSTED_J_EVENT_FIELDS_INVALID');
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_J_EVENT_FIELDS_INVALID');
  }
  let targetEntityHeight: number;
  try {
    targetEntityHeight = requireBoundaryInteger(body['targetEntityHeight'], 'HOSTED_J_EVENT_ROUND_INVALID', 1);
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_J_EVENT_ROUND_INVALID');
  }
  const parent = body['parentFrameHash'];
  return {
    entityId: requireHostedWalletHash(body['entityId'], 'HOSTED_ENTITY_ID_INVALID'),
    digest: requireHostedWalletHash(body['digest'], 'HOSTED_J_EVENT_DIGEST_INVALID'),
    signature: readHostedWalletSignature(body['signature'], 'HOSTED_J_EVENT_SIGNATURE_INVALID'),
    targetEntityHeight,
    parentFrameHash: parent === 'genesis' ? parent : requireHostedWalletHash(parent, 'HOSTED_J_EVENT_PARENT_INVALID'),
  };
};

export const verifyHostedJEvent = async (
  env: RuntimeReplica, wallet: string, session: Session, body: Record<string, unknown>,
) => {
  const proof = readRangeProof(body);
  const binding = readHostedSessionBinding(env, wallet, session, proof.entityId);
  if (!binding) throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
  const pending = resolveHostedJEvent(env, binding.replica, binding);
  if (!pending || pending.request.signingRequest.digest !== proof.digest
    || pending.request.targetEntityHeight !== proof.targetEntityHeight
    || pending.request.parentFrameHash !== proof.parentFrameHash) {
    throw new HostedWalletRequestError(409, 'HOSTED_J_EVENT_STALE');
  }
  if (pending.data.from !== wallet || !verifyAccountSignature(env, wallet, proof.digest, proof.signature)) {
    throw new HostedWalletRequestError(403, 'HOSTED_J_EVENT_SIGNATURE_REJECTED');
  }
  const prepared = await prepareEntityTransactionForSigning(env, binding.replica, {
    type: 'j_event', data: { ...pending.data, signature: proof.signature },
  });
  if (prepared.kind !== 'prepared') throw new HostedWalletRequestError(409, prepared.reason);
  const peer = prepared.outputs.find(output => output.entityTxs?.some(tx => tx.type === 'accountInput'))?.entityId;
  if (peer && !pending.data.blocks.some(block => block.events.some(event =>
    event.type === 'AccountSettled' &&
    ((event.data.leftEntity === proof.entityId && event.data.rightEntity === peer) ||
      (event.data.rightEntity === proof.entityId && event.data.leftEntity === peer))))) {
    throw new HostedWalletRequestError(409, 'HOSTED_J_EVENT_ACCOUNT_CONTEXT_MISMATCH');
  }
  const manifest = buildHostedFrameManifest(binding.replica, peer, prepared);
  if (manifest.status === 'awaitingFrameSignatures') {
    session.preparedJEvents.set(proof.entityId, {
      digest: proof.digest, draft: {
        frame: manifest.frame, afterRuntimeHeight: env.state.height, ...(peer ? { targetEntityId: peer } : {}),
      },
    });
  }
  return { digest: proof.digest, ...manifest };
};
