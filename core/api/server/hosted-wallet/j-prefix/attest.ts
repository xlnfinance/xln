import { verifyAccountSignature } from '../../../../account/crypto';
import {
  buildPendingBaseJPrefixAttestation, buildPendingJPrefixAttestation, computeJPrefixAttestationDigest, hasCurrentRoundJPrefixAttestation,
} from '../../../../jurisdiction/machine/history/j-prefix-consensus';
import { requireExactBoundaryKeys } from '../../../../protocol/boundary-validation';
import { canonicalConsensusValuesEqual } from '../../../../protocol/serialization/binary-codec';
import { enqueueRuntimeInput, readPersistedFrameJournal } from '../../../../runtime';
import { withRuntimeCommittedRead } from '../../../../runtime/frame/lifecycle/writer-lock';
import { RuntimeInputCommitTimeoutError, waitForRuntimeInputCommitted } from '../../../../runtime/mempool/input-completion';
import type { RuntimeInput, RuntimeReplica } from '../../../../runtime/types';
import type { JPrefixAttestation } from '../../../../types/jurisdiction-events';
import { readHostedWalletSignature, requireHostedWalletHash } from '../command';
import { readHostedSessionBinding, HostedWalletRequestError, type Session } from '../session';

const readVote = (body: Record<string, unknown>) => {
  try {
    requireExactBoundaryKeys(body, ['entityId', 'digest', 'signature'], [], 'HOSTED_J_PREFIX_FIELDS_INVALID');
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_J_PREFIX_FIELDS_INVALID');
  }
  return {
    entityId: requireHostedWalletHash(body['entityId'], 'HOSTED_ENTITY_ID_INVALID'),
    digest: requireHostedWalletHash(body['digest'], 'HOSTED_J_PREFIX_DIGEST_INVALID'),
    signature: readHostedWalletSignature(body['signature'], 'HOSTED_J_PREFIX_SIGNATURE_INVALID'),
  };
};

const enqueueVote = (env: RuntimeReplica, vote: JPrefixAttestation) => {
  const { entityId, validatorId: signerId } = vote;
  const existing = env.runtimeMempool.entityInputs.find(input =>
    input.jPrefixVoteOnly && input.entityId === entityId && input.signerId === signerId);
  const submitted: RuntimeInput = {
    runtimeTxs: [], entityInputs: [{
      entityId, signerId, jPrefixVoteOnly: true, jPrefixAttestations: new Map([[signerId, vote]]),
    }],
  };
  if (!existing) enqueueRuntimeInput(env, submitted);
  else {
    const queued = existing.jPrefixAttestations?.get(signerId);
    if (!queued || !canonicalConsensusValuesEqual(queued, vote)) {
      throw new HostedWalletRequestError(409, 'HOSTED_J_PREFIX_VOTE_QUEUED');
    }
  }
  return { submitted, afterHeight: env.state.height };
};

const resolveVote = (
  env: RuntimeReplica, wallet: string, session: Session, request: ReturnType<typeof readVote>,
) => {
  const { entityId, digest, signature } = request;
  const binding = readHostedSessionBinding(env, wallet, session, entityId);
  if (!binding) throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
  const { replica } = binding;
  const current = replica.jPrefixRound?.attestations.get(wallet);
  if (current && hasCurrentRoundJPrefixAttestation(replica)) {
    if (computeJPrefixAttestationDigest(replica.state, current) !== digest) {
      throw new HostedWalletRequestError(409, 'HOSTED_J_PREFIX_VOTE_STALE');
    }
    if (current.signature !== signature) throw new HostedWalletRequestError(403, 'HOSTED_J_PREFIX_SIGNATURE_REJECTED');
    return { vote: current, committed: true };
  }
  const draft = buildPendingJPrefixAttestation(replica) ?? buildPendingBaseJPrefixAttestation(replica);
  if (!draft || computeJPrefixAttestationDigest(replica.state, draft) !== digest) {
    throw new HostedWalletRequestError(409, 'HOSTED_J_PREFIX_VOTE_STALE');
  }
  if (!verifyAccountSignature(env, wallet, digest, signature)) {
    throw new HostedWalletRequestError(403, 'HOSTED_J_PREFIX_SIGNATURE_REJECTED');
  }
  return { vote: { ...draft, signature }, committed: false };
};

const waitForVote = async (
  env: RuntimeReplica, wallet: string, session: Session, request: ReturnType<typeof readVote>,
  queued: ReturnType<typeof enqueueVote>,
) => {
  try {
    await waitForRuntimeInputCommitted({ env, ...queued,
      readPersistedFrame: height => readPersistedFrameJournal(env, height),
    });
  } catch (error) {
    if (!(error instanceof RuntimeInputCommitTimeoutError)) throw error;
    const result = await withRuntimeCommittedRead(env, () => resolveVote(env, wallet, session, request));
    if (!result.committed) throw new HostedWalletRequestError(503, 'HOSTED_J_PREFIX_VOTE_PENDING');
  }
};

export const attestHostedJPrefix = async (
  env: RuntimeReplica, wallet: string, runId: string, session: Session, body: Record<string, unknown>,
) => {
  if (env.runtimeConfig.storage?.enabled === false) throw new HostedWalletRequestError(503, 'HOSTED_FRAME_WAL_REQUIRED');
  const request = readVote(body);
  const { vote, queued } = await withRuntimeCommittedRead(env, () => {
    const { vote, committed } = resolveVote(env, wallet, session, request);
    return { vote, queued: committed ? null : enqueueVote(env, vote) };
  });
  if (queued) await waitForVote(env, wallet, session, request, queued);
  return {
    status: vote.scannedThroughHeight === vote.baseHeight ? 'baseAttested' : 'awaitingJEventSignature',
    runId, entityId: vote.entityId, digest: request.digest,
    targetEntityHeight: vote.targetEntityHeight, scannedThroughHeight: vote.scannedThroughHeight,
  };
};
