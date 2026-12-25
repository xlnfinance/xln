import { getPrevFrameHash } from '../../../entity/consensus/frame/lineage';
import { getFrameJPrefixValidationError } from '../../../entity/consensus/j-prefix/prefix-round';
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
  findPersistedRuntimeInputHeight,
  RuntimeInputCommitTimeoutError,
  waitForRuntimeInputCommitted,
} from '../../../runtime/mempool/input-completion';
import type { RuntimeReplica } from '../../../runtime/types';
import { readHostedWalletSignature, requireHostedCommandReady, requireHostedWalletHash } from './command';
import { hostedAnchorBootstrapPending, resolveHostedJAnchor, revalidateHostedJAnchorCommit } from './j-prefix/j-anchor';
import { resolveHostedJEvent } from './j-prefix/j-event';
import { hostedFrameReceipt, readHostedFrameReceipt, type HostedFrameLane, type HostedFrameSubmission } from './receipt';
import { readHostedSessionBinding, HostedWalletRequestError, type HostedFrameDraft, type Session } from './session';

export const readFrameSubmission = (body: Record<string, unknown>): HostedFrameSubmission => {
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

export const certifyHostedFrame = (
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
  const prefix = frame.jPrefixCertificate;
  if (prefix && prefix.selected.scannedThroughHeight === prefix.baseHeight) {
    const invalid = getFrameJPrefixValidationError(env, replica, frame);
    if (invalid) throw new HostedWalletRequestError(409, invalid.code);
  }
  if (draft.targetEntityId) requireCounterpartyRoute(env, draft.targetEntityId);
  return { entityId, signerId, proposedFrame };
};

export const waitForHostedFrameCommit = (env: RuntimeReplica, submitted: Parameters<typeof enqueueRuntimeInput>[1], afterHeight: number) =>
  waitForRuntimeInputCommitted({
    env, submitted, afterHeight, readPersistedFrame: height => readPersistedFrameJournal(env, height),
  }).catch(async (error: unknown) => {
    if (!(error instanceof RuntimeInputCommitTimeoutError)) throw error;
    // An earlier committed reader may still be blocking the queued writer.
    // Join its barrier once. Only the exact submitted input in the WAL can
    // acknowledge the frame. Never enqueue it again or accept a sibling ACK.
    const committed = await withRuntimeCommittedRead(env, () => findPersistedRuntimeInputHeight(
      height => readPersistedFrameJournal(env, height), submitted, afterHeight, env.state.height,
    ));
    if (committed === null) throw new HostedWalletRequestError(503, 'HOSTED_FRAME_COMMIT_PENDING');
    return committed;
  });

export const commitHostedFrame = async (
  env: RuntimeReplica, wallet: string, session: Session, lane: HostedFrameLane, body: Record<string, unknown>,
  requireIngress?: (draft: HostedFrameDraft) => Promise<void>,
) => {
  if (env.runtimeConfig.storage?.enabled === false) throw new HostedWalletRequestError(503, 'HOSTED_FRAME_WAL_REQUIRED');
  const submission = readFrameSubmission(body);
  const { entityId, digest, frameHash, signatures } = submission;
  const drafts = {
    command: session.preparedCommands, ack: session.preparedAcks, 'j-event': session.preparedJEvents,
    'j-anchor': session.preparedJAnchors,
  }[lane];
  const anchorRevalidated = lane === 'j-anchor' && await revalidateHostedJAnchorCommit(env, wallet, session, submission);
  const result = await withRuntimeCommittedRead(env, async () => {
    const binding = readHostedSessionBinding(env, wallet, session, entityId);
    if (!binding) throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
    const { replica } = binding;
    const prepared = drafts.get(entityId);
    const draft = prepared?.digest === digest && prepared.draft?.frame.hash === frameHash ? prepared.draft : undefined;
    if (!draft || replica.state.height >= draft.frame.height) {
      return { kind: 'receipt', signerId: replica.signerId, draft, hasCommittedFrames: replica.state.height > 0 } as const;
    }
    if (lane === 'j-anchor') {
      if (!anchorRevalidated || resolveHostedJAnchor(env, binding)?.request.signingRequest.digest !== digest) {
        throw new HostedWalletRequestError(409, 'HOSTED_J_ANCHOR_STALE');
      }
    } else if (hostedAnchorBootstrapPending(env, wallet)) {
      throw new HostedWalletRequestError(409, 'HOSTED_J_ANCHOR_REQUIRED');
    }
    if (lane === 'command') requireHostedCommandReady(env);
    await requireIngress?.(draft);
    if (lane === 'j-event' && resolveHostedJEvent(env, replica, binding)?.request.signingRequest.digest !== digest) {
      throw new HostedWalletRequestError(409, 'HOSTED_FRAME_STALE');
    }
    const submitted = { runtimeTxs: [], entityInputs: [certifyHostedFrame(env, replica, draft, signatures)] };
    enqueueRuntimeInput(env, submitted);
    return { kind: 'enqueued', draft, submitted } as const;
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
  const height = await waitForHostedFrameCommit(env, result.submitted, result.draft.afterRuntimeHeight);
  return hostedFrameReceipt(digest, result.draft.frame, height);
};
