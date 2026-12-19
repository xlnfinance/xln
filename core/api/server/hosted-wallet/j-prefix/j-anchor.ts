import { TypedDataEncoder } from 'ethers';
import { verifyAccountSignature } from '../../../../account/crypto';
import { getPrevFrameHash } from '../../../../entity/consensus/frame/lineage';
import { prepareEntityTransactionForSigning } from '../../../../entity/consensus/input/consensus';
import { getReplicaProposalLeader } from '../../../../entity/consensus/leader';
import {
  readPendingHostedJAnchor, revalidatePendingHostedJAnchor,
} from '../../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-anchor-start';
import { getJHistoryAnchorClaimTypedData } from '../../../../jurisdiction/machine/history-consensus';
import { requireBoundaryInteger, requireExactBoundaryKeys } from '../../../../protocol/boundary-validation';
import { withRuntimeCommittedRead } from '../../../../runtime/frame/lifecycle/writer-lock';
import { getHostedWalletBindings } from '../../../../runtime/j-submit/evm/hosted-wallet-binding';
import { getLiveJAdapter } from '../../../../runtime/j-submit/live-jadapters';
import type { RuntimeReplica } from '../../../../runtime/types';
import { readHostedWalletSignature, requireHostedWalletHash } from '../command';
import { buildHostedFrameManifest } from '../manifest';
import type { HostedFrameSubmission } from '../receipt';
import { HostedWalletRequestError, readHostedSessionBinding, type Session } from '../session';

type Binding = NonNullable<ReturnType<typeof readHostedSessionBinding>>;

export const hostedAnchorBootstrapPending = (env: RuntimeReplica, wallet: string) =>
  env.infrastructure?.hostedWalletSignerId === wallet && getHostedWalletBindings(env, wallet).some(binding =>
    !binding.replica.state.jHistoryFinality && getLiveJAdapter(env, binding.jurisdictionName)?.mode === 'rpc',
  );

const requireBinding = (env: RuntimeReplica, wallet: string, session: Session, entityId: string): Binding => {
  const binding = readHostedSessionBinding(env, wallet, session, entityId);
  if (!binding) throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
  return binding;
};

const stale = () => new HostedWalletRequestError(409, 'HOSTED_J_ANCHOR_STALE');

export const resolveHostedJAnchor = (env: RuntimeReplica, binding: Binding) => {
  const { replica, entityId } = binding;
  const claim = readPendingHostedJAnchor(env, replica);
  if (!claim || claim.from !== replica.signerId || claim.from !== getReplicaProposalLeader(replica).activeValidatorId) {
    return null;
  }
  const { domain, types, message } = getJHistoryAnchorClaimTypedData(binding, {
    ...claim, entityId, signerId: claim.from,
  });
  return {
    claim,
    request: {
      targetEntityHeight: replica.state.height + 1,
      parentFrameHash: getPrevFrameHash(replica.state),
      anchorHeight: claim.anchorHeight,
      signingRequest: {
        digest: TypedDataEncoder.hash(domain, types, message),
        typedData: TypedDataEncoder.getPayload(domain, types, message),
      },
    },
  };
};

export const prepareHostedJAnchor = (
  env: RuntimeReplica, wallet: string, session: Session, body: Record<string, unknown>,
) => {
  try {
    requireExactBoundaryKeys(body, ['entityId'], [], 'HOSTED_J_ANCHOR_FIELDS_INVALID');
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_J_ANCHOR_FIELDS_INVALID');
  }
  const entityId = requireHostedWalletHash(body['entityId'], 'HOSTED_ENTITY_ID_INVALID');
  const binding = requireBinding(env, wallet, session, entityId);
  if (binding.replica.state.jHistoryFinality) return { status: 'anchored' as const };
  const pending = resolveHostedJAnchor(env, binding);
  return pending ? { status: 'awaitingAnchorSignature' as const, ...pending.request } : { status: 'waitingForProof' as const };
};

const readAnchorProof = (body: Record<string, unknown>) => {
  let targetEntityHeight: number;
  try {
    requireExactBoundaryKeys(body, ['entityId', 'digest', 'signature', 'targetEntityHeight', 'parentFrameHash'], [],
      'HOSTED_J_ANCHOR_FIELDS_INVALID');
    targetEntityHeight = requireBoundaryInteger(body['targetEntityHeight'], 'HOSTED_J_ANCHOR_ROUND_INVALID', 1);
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_J_ANCHOR_FIELDS_INVALID');
  }
  const parent = body['parentFrameHash'];
  return {
    entityId: requireHostedWalletHash(body['entityId'], 'HOSTED_ENTITY_ID_INVALID'),
    digest: requireHostedWalletHash(body['digest'], 'HOSTED_J_ANCHOR_DIGEST_INVALID'),
    signature: readHostedWalletSignature(body['signature'], 'HOSTED_J_ANCHOR_SIGNATURE_INVALID'),
    targetEntityHeight,
    parentFrameHash: parent === 'genesis' ? parent : requireHostedWalletHash(parent, 'HOSTED_J_ANCHOR_PARENT_INVALID'),
  };
};

const readBoundAnchor = (env: RuntimeReplica, wallet: string, session: Session, proof: ReturnType<typeof readAnchorProof>) => {
  const binding = requireBinding(env, wallet, session, proof.entityId);
  const pending = resolveHostedJAnchor(env, binding);
  if (!pending || pending.request.signingRequest.digest !== proof.digest ||
      pending.request.targetEntityHeight !== proof.targetEntityHeight || pending.request.parentFrameHash !== proof.parentFrameHash) {
    throw stale();
  }
  if (pending.claim.from !== wallet || !verifyAccountSignature(env, wallet, proof.digest, proof.signature)) {
    throw new HostedWalletRequestError(403, 'HOSTED_J_ANCHOR_SIGNATURE_REJECTED');
  }
  return { binding, pending };
};

export const verifyHostedJAnchor = async (
  env: RuntimeReplica, wallet: string, session: Session, body: Record<string, unknown>,
) => {
  const proof = readAnchorProof(body);
  const original = await withRuntimeCommittedRead(env, () => readBoundAnchor(env, wallet, session, proof));
  if (!await revalidatePendingHostedJAnchor(env, original.binding.replica, original.pending.claim)) throw stale();
  return withRuntimeCommittedRead(env, async () => {
    const { binding: { replica }, pending } = readBoundAnchor(env, wallet, session, proof);
    const candidate = await prepareEntityTransactionForSigning(env, replica, {
      type: 'j_anchor', data: { ...pending.claim, signature: proof.signature },
    });
    if (candidate.kind !== 'prepared') throw new HostedWalletRequestError(409, candidate.reason);
    const prepared = buildHostedFrameManifest(replica, undefined, candidate);
    if (prepared.status === 'awaitingFrameSignatures') {
      session.preparedJAnchors.set(proof.entityId, {
        digest: proof.digest,
        draft: { frame: prepared.frame, afterRuntimeHeight: env.state.height },
      });
    }
    return { digest: proof.digest, ...prepared };
  });
};

export const revalidateHostedJAnchorCommit = async (
  env: RuntimeReplica, wallet: string, session: Session, submission: HostedFrameSubmission,
) => {
  const target = await withRuntimeCommittedRead(env, () => {
    const binding = requireBinding(env, wallet, session, submission.entityId);
    const prepared = session.preparedJAnchors.get(submission.entityId);
    const frame = prepared?.draft?.frame;
    if (prepared?.digest !== submission.digest || frame?.hash !== submission.frameHash ||
        frame.height <= binding.replica.state.height) return null;
    const pending = resolveHostedJAnchor(env, binding);
    return pending?.request.signingRequest.digest === submission.digest ? { binding, pending } : null;
  });
  return target ? revalidatePendingHostedJAnchor(env, target.binding.replica, target.pending.claim) : false;
};
