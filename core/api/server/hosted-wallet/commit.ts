import { getPrevFrameHash } from '../../../entity/consensus/frame/lineage';
import { verifyHashPrecommitSignatures } from '../../../entity/consensus/leader/certificates';
import type { EntityReplica } from '../../../entity/types';
import { encodeSingleSignerEntityHankos } from '../../../hanko/signing';
import { requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import { enqueueRuntimeInput, getP2P, readPersistedFrameJournal } from '../../../runtime';
import { resolveRuntimeIdForEntity } from '../../../runtime/delivery/topology/entity-routing';
import { ensureRuntimeInfrastructure } from '../../../runtime/envelope/replica-envelope';
import { withRuntimeCommittedRead } from '../../../runtime/frame/lifecycle/writer-lock';
import { hasLocalSignerForEntity } from '../../../runtime/loop/loop-identity';
import {
  RuntimeInputCommitTimeoutError,
  waitForRuntimeInputCommitted,
} from '../../../runtime/mempool/input-completion';
import type { RuntimeReplica } from '../../../runtime/types';
import { getHostedWalletBindings, readHostedWalletSignature, requireHostedCommandReady, requireHostedWalletHash } from './command';
import { resolveHostedJEvent } from './j-prefix/j-event';
import { hostedFrameReceipt, readHostedFrameReceipt, type HostedFrameLane, type HostedFrameSubmission } from './receipt';
import { HostedWalletRequestError, type HostedFrameDraft, type Session } from './session';

const readFrameSubmission = (body: Record<string, unknown>): HostedFrameSubmission => {
  try {
    requireExactBoundaryKeys(body, ['entityId', 'digest', 'frameHash', 'signatures'], [],
      'HOSTED_FRAME_FIELDS_INVALID');
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_FRAME_FIELDS_INVALID');
  }
  const { entityId, digest, frameHash, signatures } = body;
  if (!Array.isArray(signatures) || signatures.length === 0) {
    throw new HostedWalletRequestError(400, 'HOSTED_FRAME_SIGNATURE_COUNT_INVALID');
  }
  return {
    entityId: requireHostedWalletHash(entityId, 'HOSTED_ENTITY_ID_INVALID'),
    digest: requireHostedWalletHash(digest, 'HOSTED_FRAME_DIGEST_INVALID'),
    frameHash: requireHostedWalletHash(frameHash, 'HOSTED_FRAME_HASH_INVALID'),
    signatures: signatures.map(value => readHostedWalletSignature(value, 'HOSTED_FRAME_SIGNATURE_INVALID')),
  };
};

const requireCounterpartyRoute = (env: RuntimeReplica, targetEntityId: string): void => {
  if (hasLocalSignerForEntity(env, targetEntityId)) return;
  const runtimeId = getP2P(env)?.getVerifiedRuntimeRoute?.(targetEntityId)?.runtimeId
    ?? resolveRuntimeIdForEntity(env, targetEntityId, { ensureRuntimeInfrastructure });
  if (!runtimeId || runtimeId === env.runtimeId) {
    throw new HostedWalletRequestError(409, 'HOSTED_COUNTERPARTY_ROUTE_UNAVAILABLE');
  }
};

const enqueueHostedFrame = (
  env: RuntimeReplica, replica: EntityReplica,
  draft: HostedFrameDraft, signatures: string[],
) => {
  const { frame } = draft;
  const { entityId, state, signerId } = replica;
  if (signatures.length !== frame.hashesToSign.length) throw new HostedWalletRequestError(400, 'HOSTED_FRAME_SIGNATURE_COUNT_INVALID');
  const [signature] = signatures;
  if (!signature || !verifyHashPrecommitSignatures(env, signerId, frame.hashesToSign, signatures, 'HOSTED_FRAME')) {
    throw new HostedWalletRequestError(403, 'HOSTED_FRAME_SIGNATURE_REJECTED');
  }
  const hankos = encodeSingleSignerEntityHankos(env, entityId, signerId, [signature], state);
  const proposedFrame = { ...frame, collectedSigs: new Map([[signerId, signatures]]), hankos };
  if (state.height + 1 !== frame.height || getPrevFrameHash(state) !== frame.parentFrameHash) {
    throw new HostedWalletRequestError(409, 'HOSTED_FRAME_STALE');
  }
  if (draft.targetEntityId) requireCounterpartyRoute(env, draft.targetEntityId);
  const submitted = { runtimeTxs: [], entityInputs: [{ entityId, signerId, proposedFrame }] };
  enqueueRuntimeInput(env, submitted);
  return submitted;
};

export const commitHostedFrame = async (
  env: RuntimeReplica, wallet: string, session: Session, lane: HostedFrameLane, body: Record<string, unknown>,
) => {
  if (env.runtimeConfig.storage?.enabled === false) throw new HostedWalletRequestError(503, 'HOSTED_FRAME_WAL_REQUIRED');
  const submission = readFrameSubmission(body);
  const { entityId, digest, frameHash, signatures } = submission;
  const drafts = {
    command: session.preparedCommands, ack: session.preparedAcks, 'j-event': session.preparedJEvents,
  }[lane];
  const result = await withRuntimeCommittedRead(env, () => {
    const binding = getHostedWalletBindings(env, wallet).find(entry => entry.entityId === entityId && entry.chainId === session.chainId);
    if (!binding) throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
    const { replica } = binding;
    const prepared = drafts.get(entityId);
    const draft = prepared?.digest === digest && prepared.draft?.frame.hash === frameHash ? prepared.draft : undefined;
    if (!draft || replica.state.height >= draft.frame.height) {
      return { kind: 'receipt', signerId: replica.signerId, draft, hasCommittedFrames: replica.state.height > 0 } as const;
    }
    if (lane === 'command') requireHostedCommandReady(env);
    if (lane === 'j-event' && resolveHostedJEvent(env, replica, binding)?.request.signingRequest.digest !== digest) {
      throw new HostedWalletRequestError(409, 'HOSTED_FRAME_STALE');
    }
    return { kind: 'enqueued', draft, submitted: enqueueHostedFrame(env, replica, draft, signatures) } as const;
  });
  if (result.kind === 'receipt') {
    const receipt = result.hasCommittedFrames
      ? await readHostedFrameReceipt(env, result.signerId, lane, submission)
      : null;
    if (!receipt) throw new HostedWalletRequestError(409, result.draft ? 'HOSTED_FRAME_STALE' : 'HOSTED_FRAME_NOT_PREPARED');
    return receipt;
  }
  // The writer replays the certified proposal and atomically persists its
  // effects. The HTTP receipt only waits for durable input acceptance.
  const height = await waitForRuntimeInputCommitted({
    env, submitted: result.submitted, afterHeight: result.draft.afterRuntimeHeight,
    readPersistedFrame: height => readPersistedFrameJournal(env, height),
  }).catch((error: unknown) => {
    if (!(error instanceof RuntimeInputCommitTimeoutError)) throw error;
    throw new HostedWalletRequestError(503, 'HOSTED_FRAME_COMMIT_PENDING');
  });
  return hostedFrameReceipt(digest, result.draft.frame, height);
};
