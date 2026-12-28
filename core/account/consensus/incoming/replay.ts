import type {
  AccountDisputeHanko,
  AccountFrame,
  AccountAckFrame,
  AccountInput,
  AccountReplica,
} from '../../../types/account';
import type { HankoString } from '../../../types/hanko';
import { createStructuredLogger, shortId } from '../../../support/logger';
import {
  cloneIsolatedAccountAckFrame,
  cloneIsolatedAccountInput,
  copyAccountDisputeConfig,
  copyAccountStateDomain,
} from '../../../protocol/state/account-input-clone';
import {
  accountInputAck,
  accountInputDisputeHanko,
  accountInputProposal,
  accountInputReferenceHeight,
} from '../flush';
import { reuseCertifiedDisputeHanko } from '../dispute/proof-views';
import type { HandleAccountInputResult } from '../types';
import {
  accountInputApplied,
  rejectAccountInput,
  rejectAccountInputEvidenceError,
} from '../result';
import type { AccountInputSecurityContext } from '../dispute/deadline-policy';
import { AccountInputEvidenceError } from '../../input/input-rejection';
import { computeFrameHash } from '../frame/hash';
import { immediatePredecessorAckError } from './ack-commit';
import { validateCounterpartyDisputeHanko } from '../dispute/hanko';

const replayLog = createStructuredLogger('account.replay');

export type AccountInputHeightNormalization =
  | { ok: true; normalizedInputHeight: number | undefined }
  | { ok: false; message: string };

export const normalizeAccountInputHeight = (
  input: AccountInput,
): AccountInputHeightNormalization => {
  const referenceHeight = accountInputReferenceHeight(input);
  const normalizedInputHeight = referenceHeight === undefined || referenceHeight === null
    ? undefined
    : Number(referenceHeight);
  if (
    normalizedInputHeight !== undefined
    && (!Number.isSafeInteger(normalizedInputHeight) || normalizedInputHeight < 0)
  ) {
    return { ok: false, message: `Invalid account input height: ${String(referenceHeight)}` };
  }
  return { ok: true, normalizedInputHeight };
};

export const getDisputeHankoShapeError = (
  input: AccountInput,
): string | undefined => {
  const disputeHankos = [
    accountInputAck(input)?.disputeHanko,
    accountInputProposal(input)?.disputeHanko,
    accountInputDisputeHanko(input),
  ];
  for (const disputeHanko of disputeHankos) {
    if (!disputeHanko) continue;
    if (typeof disputeHanko.hanko !== 'string') return 'Invalid dispute hanko type';
    const hankoHex = disputeHanko.hanko.toLowerCase();
    const normalized = hankoHex.startsWith('0x') ? hankoHex.slice(2) : hankoHex;
    if (normalized.length === 0) return 'Invalid dispute hanko (empty)';
    if (normalized.length % 2 !== 0) return 'Invalid dispute hanko (odd length)';
  }
  return undefined;
};

export const describeAccountState = (
  account: AccountReplica,
): Record<string, unknown> => ({
  currentHeight: Number(account.currentHeight ?? 0),
  currentHash: account.currentFrame?.stateHash ?? null,
  currentPrev: account.currentFrame?.prevFrameHash ?? null,
  currentTimestamp: Number(account.currentFrame?.timestamp ?? 0),
  pendingHeight: Number(account.pendingFrame?.height ?? 0),
  pendingHash: account.pendingFrame?.stateHash ?? null,
  pendingPrev: account.pendingFrame?.prevFrameHash ?? null,
  pendingTimestamp: Number(account.pendingFrame?.timestamp ?? 0),
});

export type AccountInputReplayClassification = {
  currentHeight: number;
  inputHeight: number;
  newFrameHeight: number | undefined;
  frameIsStale: boolean;
};

export const classifyAccountInputReplay = (
  account: AccountReplica,
  input: AccountInput,
): AccountInputReplayClassification => {
  const ack = accountInputAck(input);
  const proposal = accountInputProposal(input);
  const currentHeight = Number(account.currentHeight ?? 0);
  const inputHeight = ack?.height === undefined || ack.height === null
    ? 0
    : Number(ack.height);
  const newFrameHeight = proposal?.frame === undefined || proposal.frame === null
    ? undefined
    : Number(proposal.frame.height);
  return {
    currentHeight,
    inputHeight,
    newFrameHeight,
    // Equal height is a duplicate of the committed frame, not a stale ancestor.
    // Hash mismatch at this height must reach preflight/collision, not silent ignore.
    frameIsStale: newFrameHeight !== undefined && newFrameHeight < currentHeight,
  };
};

const sameAccountFrameHash = (left: string | undefined, right: string | undefined): boolean =>
  typeof left === 'string'
  && typeof right === 'string'
  && left.toLowerCase() === right.toLowerCase();

const rejectCurrentFrameRetry = (
  code: 'ACCOUNT_INPUT_FRAME_HASH_INVALID' | 'ACCOUNT_INPUT_FRAME_HANKO_INVALID',
  detail: string,
  receivedHeight: number,
  events: string[],
): HandleAccountInputResult => rejectAccountInput(code, `${detail}:height=${receivedHeight}`, events);

const rejectInvalidCurrentFrameRetry = (
  account: AccountReplica,
  input: AccountInput,
  receivedFrame: AccountFrame,
  receivedHeight: number,
  events: string[],
): HandleAccountInputResult | undefined => {
  const reject = (
    code: 'ACCOUNT_INPUT_FRAME_HASH_INVALID' | 'ACCOUNT_INPUT_FRAME_HANKO_INVALID',
    detail: string,
  ): HandleAccountInputResult => rejectCurrentFrameRetry(code, detail, receivedHeight, events);
  // Matching a copied stateHash field is insufficient: the retry must carry
  // the exact frame bytes committed by that hash, not altered fields plus the
  // old hash. Otherwise the duplicate fast path would bypass frame validation.
  if (!sameAccountFrameHash(computeFrameHash(receivedFrame), receivedFrame.stateHash)) {
    return reject('ACCOUNT_INPUT_FRAME_HASH_INVALID', 'DUPLICATE_FRAME_BYTES_CONFLICT');
  }
  const stored = account.counterpartyFrameHanko;
  if (!stored) {
    return reject('ACCOUNT_INPUT_FRAME_HANKO_INVALID', 'DUPLICATE_FRAME_COUNTERPARTY_HANKO_MISSING');
  }
  const received = accountInputProposal(input)?.frameHanko;
  if (!received) {
    return reject('ACCOUNT_INPUT_FRAME_HANKO_INVALID', 'DUPLICATE_FRAME_RETRY_HANKO_MISSING');
  }
  // A committed-frame retry is not fresh authority. It is admissible only
  // when it repeats the peer certificate already stored for these exact bytes.
  if (received !== stored) {
    return reject('ACCOUNT_INPUT_FRAME_HANKO_INVALID', 'DUPLICATE_FRAME_COUNTERPARTY_HANKO_CONFLICT');
  }
  return undefined;
};

const applyDuplicateAck = (
  response: AccountInput,
  events: string[],
): HandleAccountInputResult => accountInputApplied({
  response: cloneIsolatedAccountInput(response),
  events,
});

const requireVerifiedDuplicateAckHanko = async (
  account: AccountReplica,
  ack: AccountAckFrame,
  frameHash: string,
  receivedHeight: number,
  securityContext: AccountInputSecurityContext,
  source: 'CACHED' | 'CURRENT_FRAME',
): Promise<HankoString> => {
  if (!sameAccountFrameHash(ack.frameHash, frameHash)) {
    throw new Error(
      `DUPLICATE_ACK_${source}_FRAME_HASH_MISMATCH:`
      + `height=${receivedHeight}:cached=${String(ack.frameHash)}:current=${frameHash}`,
    );
  }
  const hanko = ack.frameHanko;
  if (!hanko) {
    throw new Error(`DUPLICATE_ACK_${source}_HANKO_MISSING:height=${receivedHeight}`);
  }
  const ownEntityId = account.proofHeader.fromEntity;
  if (!ownEntityId) {
    throw new Error(`DUPLICATE_ACK_LOCAL_ENTITY_MISSING:height=${receivedHeight}`);
  }
  // Both sources are persisted evidence for an already-committed frame. They
  // may legitimately have been signed by the immediately previous board when
  // the original ACK crossed a board rotation. The verifier still binds the
  // bytes to this exact frame hash and enforces the exclusive grace deadline;
  // this mode is never used for a fresh proposal.
  const verified = await securityContext.verifyHanko(
    hanko,
    frameHash,
    ownEntityId,
    { allowPreviousBoard: true },
  );
  if (
    !verified.valid
    || verified.entityId?.toLowerCase() !== ownEntityId.toLowerCase()
  ) {
    throw new AccountInputEvidenceError(
      'ACCOUNT_INPUT_FRAME_HANKO_INVALID',
      `DUPLICATE_ACK_${source}_HANKO_INVALID:height=${receivedHeight}`,
    );
  }
  return hanko;
};

const requireCurrentFrameHanko = async (
  account: AccountReplica,
  frameHash: string,
  receivedHeight: number,
  securityContext: AccountInputSecurityContext,
): Promise<HankoString> => requireVerifiedDuplicateAckHanko(
  account,
  {
    height: receivedHeight,
    frameHash,
    ...(account.currentFrameHanko ? { frameHanko: account.currentFrameHanko } : {}),
  },
  frameHash,
  receivedHeight,
  securityContext,
  'CURRENT_FRAME',
);

const cacheAckOnlyResponse = (
  account: AccountReplica,
  pendingResponse: AccountInput,
  input: AccountInput,
  receivedHeight: number,
): Extract<AccountInput, { kind: 'ack' }> => {
  const pendingAck = accountInputAck(pendingResponse);
  if (!pendingAck) {
    throw new Error(`DUPLICATE_ACK_PENDING_RESPONSE_MISSING_ACK:${receivedHeight}`);
  }
  const response: Extract<AccountInput, { kind: 'ack' }> = {
    kind: 'ack',
    fromEntityId: pendingResponse.fromEntityId,
    toEntityId: pendingResponse.toEntityId,
    domain: copyAccountStateDomain(pendingResponse.domain),
    disputeConfig: copyAccountDisputeConfig(pendingResponse.disputeConfig),
    ...(pendingResponse.watchSeed !== undefined ? { watchSeed: pendingResponse.watchSeed } : {}),
    ack: cloneIsolatedAccountAckFrame(pendingAck),
  };
  account.lastOutboundAckFrame = {
    height: receivedHeight,
    counterpartyEntityId: input.fromEntityId,
    response: cloneIsolatedAccountInput(response),
  };
  // Channel.ts invariant: one pending proposal is emitted once. A duplicate
  // committed peer proposal may recover its lost ACK, but it cannot trigger a
  // second publication of our already-pending successor. Re-emitting H+1 here
  // creates duplicate ACK cascades and destroys FIFO convergence.
  return response;
};

/** Our certified proof of the state that the peer signed in that frame: its body and its side. Parity: Rust `certified_dispute`. */
const reusableCertifiedAckHanko = (account: AccountReplica): AccountDisputeHanko | undefined => {
  const { counterpartyDisputeProofBodyHash: body, counterpartyDisputeProofProposerIsLeft: proposerIsLeft } = account;
  if (!body || proposerIsLeft === undefined) return undefined;
  if (Number(account.currentDisputeProofNonce ?? 0) < Number(account.counterpartyDisputeProofNonce ?? 0)) return undefined;
  return reuseCertifiedDisputeHanko(account, body, proposerIsLeft, Number(account.state.jNonce ?? 0));
};

const isOpenEntityFrameMissingAck = (
  account: AccountReplica,
  receivedHeight: number,
  ack: { frameHash: string; frameHanko?: string | undefined },
  startHeight: number | undefined,
): boolean =>
  startHeight !== undefined
  && receivedHeight > startHeight
  && !ack.frameHanko
  && sameAccountFrameHash(ack.frameHash, account.currentFrame.stateHash);

const rebuildDuplicateCommittedAckFrame = async (
  account: AccountReplica,
  input: AccountInput,
  frameHash: string,
  receivedHeight: number,
  events: string[],
  securityContext: AccountInputSecurityContext,
): Promise<HandleAccountInputResult> => {
  // With a successor pending, currentFrameHanko signs that successor, not this
  // head. A peer holds our committed head and its own ACK Hanko for it, so it can
  // always send this input; it is a sender-caused reject, never local corruption.
  // The peer still receives the ACK for this head inside our pending ack_frame.
  if (account.pendingFrame) {
    return rejectAccountInput(
      'ACCOUNT_INPUT_FRAME_HANKO_INVALID',
      `DUPLICATE_ACK_SUCCESSOR_PENDING:height=${receivedHeight}`,
      events,
    );
  }
  if (isOpenEntityFrameMissingAck(account, receivedHeight, { frameHash, frameHanko: account.currentFrameHanko }, securityContext.entityFrameStartAccountHeight)) {
    return accountInputApplied({ events });
  }
  const frameHanko = await requireCurrentFrameHanko(
    account,
    frameHash,
    receivedHeight,
    securityContext,
  );
  const disputeHanko = reusableCertifiedAckHanko(account);
  const response: Extract<AccountInput, { kind: 'ack' }> = {
    kind: 'ack',
    fromEntityId: account.proofHeader.fromEntity,
    toEntityId: input.fromEntityId,
    domain: copyAccountStateDomain(account.state.domain),
    disputeConfig: copyAccountDisputeConfig(account.state.disputeConfig),
    ...(account.state.watchSeed !== undefined ? { watchSeed: account.state.watchSeed } : {}),
    ack: {
      height: receivedHeight,
      frameHash,
      frameHanko,
      ...(disputeHanko ? { disputeHanko } : {}),
    },
  };
  account.lastOutboundAckFrame = {
    height: receivedHeight,
    counterpartyEntityId: input.fromEntityId,
    response: cloneIsolatedAccountInput(response),
  };
  events.push(`↩️ Rebuilt ACK for duplicate committed frame ${receivedHeight}`);
  replayLog.warn('input.duplicate_ack_rebuilt', {
    height: receivedHeight,
    from: shortId(input.fromEntityId),
    currentHeight: account.currentHeight,
  });
  return applyDuplicateAck(response, events);
};

const isDuplicateAckTarget = (
  candidateHeight: number,
  candidateEntityId: string,
  receivedHeight: number,
  fromEntityId: string,
): boolean => Number(candidateHeight) === receivedHeight
  && candidateEntityId.toLowerCase() === fromEntityId.toLowerCase();

const reuseLastOutboundDuplicateAck = async (
  account: AccountReplica,
  input: AccountInput,
  receivedHeight: number,
  events: string[],
  securityContext: AccountInputSecurityContext,
): Promise<HandleAccountInputResult | null> => {
  const cached = account.lastOutboundAckFrame;
  if (!cached || !isDuplicateAckTarget(
    cached.height,
    cached.counterpartyEntityId,
    receivedHeight,
    input.fromEntityId,
  )) return null;
  const ack = accountInputAck(cached.response);
  if (!ack) throw new Error(`DUPLICATE_ACK_CACHED_RESPONSE_MISSING_ACK:${receivedHeight}`);
  // A second wire form of the same frame, or a refusal-minted ACK for the current height,
  // arrived in the same open Entity frame; our Hanko is attached only at Entity commit.
  if (isOpenEntityFrameMissingAck(account, receivedHeight, ack, securityContext.entityFrameStartLastAckHeight)) {
    return accountInputApplied({ events });
  }
  await requireVerifiedDuplicateAckHanko(
    account,
    ack,
    account.currentFrame.stateHash,
    receivedHeight,
    securityContext,
    'CACHED',
  );
  events.push(`↩️ Re-sent ACK for duplicate committed frame ${receivedHeight}`);
  replayLog.debug('input.duplicate_ack_cached', {
    height: receivedHeight,
    from: shortId(input.fromEntityId),
    currentHeight: account.currentHeight,
    hasHanko: Boolean(ack.frameHanko),
  });
  return applyDuplicateAck(cached.response, events);
};

const reusePendingDuplicateAck = async (
  account: AccountReplica,
  input: AccountInput,
  receivedHeight: number,
  events: string[],
  securityContext: AccountInputSecurityContext,
): Promise<HandleAccountInputResult | null> => {
  const pendingResponse = account.pendingAccountInput;
  const pendingAck = pendingResponse ? accountInputAck(pendingResponse) : undefined;
  if (!pendingResponse || !pendingAck || !isDuplicateAckTarget(
    pendingAck.height,
    pendingResponse.toEntityId,
    receivedHeight,
    input.fromEntityId,
  )) return null;
  if (isOpenEntityFrameMissingAck(account, receivedHeight, pendingAck, securityContext.entityFrameStartAccountHeight)) {
    return accountInputApplied({ events });
  }
  await requireVerifiedDuplicateAckHanko(
    account,
    pendingAck,
    account.currentFrame.stateHash,
    receivedHeight,
    securityContext,
    'CACHED',
  );
  const cached = account.lastOutboundAckFrame;
  const retainedAck = cached
    && Number(cached.height) === receivedHeight
    && cached.counterpartyEntityId.toLowerCase() === input.fromEntityId.toLowerCase()
    ? accountInputAck(cached.response)
    : undefined;
  if (retainedAck) {
    if (!retainedAck.frameHanko) {
      throw new Error(`DUPLICATE_ACK_CACHED_HANKO_MISSING:height=${receivedHeight}`);
    }
    if (
      !sameAccountFrameHash(retainedAck.frameHash, pendingAck.frameHash)
      || retainedAck.frameHanko !== pendingAck.frameHanko
    ) {
      throw new Error(`DUPLICATE_ACK_CACHED_HANKO_CONFLICT:height=${receivedHeight}`);
    }
  }
  const response = cacheAckOnlyResponse(account, pendingResponse, input, receivedHeight);
  events.push(`↩️ Re-sent ACK for duplicate committed frame ${receivedHeight}`);
  replayLog.debug('input.duplicate_ack_cached_pending', {
    height: receivedHeight,
    from: shortId(input.fromEntityId),
    currentHeight: account.currentHeight,
  });
  return applyDuplicateAck(response, events);
};

export const buildDuplicateCommittedAckFrame = async (
  account: AccountReplica,
  input: AccountInput,
  events: string[],
  replayCurrentHeight: number,
  receivedFrame: AccountFrame,
  securityContext: AccountInputSecurityContext,
): Promise<HandleAccountInputResult | null> => {
  const receivedHeight = Number(receivedFrame.height ?? 0);
  if (receivedHeight !== replayCurrentHeight) return null;
  const receivedFrameHash = receivedFrame.stateHash;
  if (!sameAccountFrameHash(receivedFrameHash, account.currentFrame?.stateHash)) {
    replayLog.warn('input.duplicate_height_hash_mismatch', {
      height: receivedHeight,
      receivedHash: receivedFrameHash ?? null,
      currentHash: account.currentFrame?.stateHash ?? null,
      from: shortId(input.fromEntityId),
    });
    return null;
  }
  const invalidRetry = rejectInvalidCurrentFrameRetry(
    account,
    input,
    receivedFrame,
    receivedHeight,
    events,
  );
  if (invalidRetry) return invalidRetry;
  const proposalDisputeHanko = accountInputProposal(input)?.disputeHanko;
  if (proposalDisputeHanko) {
    try {
      await validateCounterpartyDisputeHanko(
        account,
        input,
        proposalDisputeHanko,
        'ACCOUNT_PROPOSAL_REPLAY',
        securityContext,
      );
    } catch (error) {
      return rejectAccountInputEvidenceError(error, events);
    }
  }
  const bundledAck = accountInputAck(input);
  if (input.kind === 'ack_frame' && bundledAck) {
    if (receivedHeight <= 1 || Number(bundledAck.height) !== receivedHeight - 1) {
      return rejectAccountInput(
        'ACCOUNT_INPUT_ACK_CERTIFICATE_INVALID',
        'Duplicate frame bundled ACK is not the immediate predecessor',
        events,
      );
    }
    try {
      await validateCounterpartyDisputeHanko(
        account,
        input,
        bundledAck.disputeHanko,
        'ACCOUNT_ACK_REPLAY',
        securityContext,
      );
    } catch (error) {
      return rejectAccountInputEvidenceError(error, events);
    }
    const predecessorError = await immediatePredecessorAckError(account, input, securityContext);
    if (predecessorError) {
      return rejectAccountInput('ACCOUNT_INPUT_ACK_CERTIFICATE_INVALID', predecessorError, events);
    }
  }
  try {
    const pendingAck = await reusePendingDuplicateAck(
      account,
      input,
      receivedHeight,
      events,
      securityContext,
    );
    if (pendingAck) return pendingAck;
    const cachedAck = await reuseLastOutboundDuplicateAck(
      account,
      input,
      receivedHeight,
      events,
      securityContext,
    );
    if (cachedAck) return cachedAck;
    if (!account.currentFrame?.stateHash || !account.proofHeader.fromEntity) {
      throw new Error(`DUPLICATE_ACK_CURRENT_FRAME_BINDING_MISSING:height=${receivedHeight}`);
    }
    return await rebuildDuplicateCommittedAckFrame(
      account,
      input,
      account.currentFrame.stateHash,
      receivedHeight,
      events,
      securityContext,
    );
  } catch (error) {
    return rejectAccountInputEvidenceError(error, events);
  }
};

export const handleReplayOrObsoleteAccountInput = async (
  account: AccountReplica,
  input: AccountInput,
  replay: AccountInputReplayClassification,
  events: string[],
  securityContext: AccountInputSecurityContext,
): Promise<HandleAccountInputResult | undefined> => {
  const ack = accountInputAck(input);
  const proposal = accountInputProposal(input);
  if (proposal) {
    // At-least-once delivery may retry an exact committed frame after ACK loss.
    const duplicateAck = await buildDuplicateCommittedAckFrame(
      account,
      input,
      events,
      replay.currentHeight,
      proposal.frame,
      securityContext,
    );
    if (duplicateAck) return duplicateAck;
  }
  if (!ack && replay.frameIsStale) {
    replayLog.debug('input.stale_frame_ignored', {
      currentHeight: replay.currentHeight,
      inputHeight: replay.inputHeight,
      newFrameHeight: replay.newFrameHeight ?? null,
      currentHash: account.currentFrame?.stateHash ?? null,
      receivedHash: proposal?.frame.stateHash ?? null,
      from: shortId(input.fromEntityId),
    });
    return accountInputApplied({ events });
  }
  return undefined;
};
