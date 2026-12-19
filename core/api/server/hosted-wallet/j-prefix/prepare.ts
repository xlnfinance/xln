import { TypedDataEncoder } from 'ethers';
import { getReplicaProposalLeader } from '../../../../entity/consensus/leader';
import type { EntityReplica } from '../../../../entity/types';
import type { DepositoryHankoDomain } from '../../../../hanko/onchain-domain';
import { getJEventRangeTypedData } from '../../../../jurisdiction/machine/history-consensus';
import { buildPendingBaseJPrefixAttestation, buildPendingJPrefixAttestation, getJPrefixAttestationTypedData } from '../../../../jurisdiction/machine/history/j-prefix-consensus';
import { getValidatorJContiguousThroughHeight } from '../../../../jurisdiction/machine/local-history';
import { requireExactBoundaryKeys } from '../../../../protocol/boundary-validation';
import type { RuntimeReplica } from '../../../../runtime/types';
import { requireHostedWalletHash } from '../command';
import { readHostedSessionBinding, HostedWalletRequestError, type Session } from '../session';
import { resolveHostedJEvent } from './j-event';

const preparePendingJPrefix = (replica: EntityReplica, stack: DepositoryHankoDomain) => {
  const attestation = buildPendingJPrefixAttestation(replica);
  if (!attestation) return null;
  const prefix = getJPrefixAttestationTypedData(stack, attestation);
  // The hosted board has one validator with quorum. Its whole claim is the
  // candidate proposer range. Admission still needs the actual certificate.
  const range = getJEventRangeTypedData(stack, {
    ...attestation, signerId: getReplicaProposalLeader(replica).activeValidatorId,
  });
  const signingRequests = [prefix, range].map(({ domain, types, message }) => ({
    digest: TypedDataEncoder.hash(domain, types, message),
    typedData: TypedDataEncoder.getPayload(domain, types, message),
  }));
  return { attestationHash: prefix.message.attestationHash, attestation, signingRequests };
};

export const prepareBaseJPrefix = (replica: EntityReplica, stack: DepositoryHankoDomain) => {
  const vote = buildPendingBaseJPrefixAttestation(replica);
  if (!vote) return null;
  const { domain, types, message } = getJPrefixAttestationTypedData(stack, vote);
  return { digest: TypedDataEncoder.hash(domain, types, message), typedData: TypedDataEncoder.getPayload(domain, types, message) };
};

export const prepareHostedJPrefix = (
  env: RuntimeReplica, wallet: string, runId: string, session: Session, body: Record<string, unknown>,
) => {
  try {
    requireExactBoundaryKeys(body, ['entityId'], [], 'HOSTED_J_PREFIX_FIELDS_INVALID');
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_J_PREFIX_FIELDS_INVALID');
  }
  const entityId = requireHostedWalletHash(body['entityId'], 'HOSTED_ENTITY_ID_INVALID');
  const binding = readHostedSessionBinding(env, wallet, session, entityId);
  if (!binding) throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
  const { replica, chainId, depositoryAddress, entityProviderAddress } = binding;
  const certifiedThroughHeight = replica.state.lastFinalizedJHeight;
  const scannedThroughHeight = replica.jHistory
    ? getValidatorJContiguousThroughHeight(replica.state, replica.jHistory)
    : certifiedThroughHeight;
  return {
    runId, runtimeId: env.runtimeId, entityId, chainId, depositoryAddress, entityProviderAddress,
    scannedThroughHeight, certifiedThroughHeight,
    base: session.paired ? prepareBaseJPrefix(replica, binding) : null,
    pending: preparePendingJPrefix(replica, { chainId, depositoryAddress }),
    pendingJEvent: resolveHostedJEvent(env, replica, binding)?.request ?? null,
  };
};
