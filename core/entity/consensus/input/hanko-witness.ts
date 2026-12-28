import type { AccountAckFrame, AccountInput, AccountReplica, AccountTx } from '../../../types/account';
import type { EntityFrame, EntityOutput, EntityState, HashToSign, HashType } from '../../types';
import { logError } from '../../../support/logger';
import type { JInput } from '../../../jurisdiction/machine/input';
import type { HankoString } from '../../../types/hanko';
import { compareCanonicalText } from '../../../books/swap/swap-execution';
import {
  accountInputAck,
  accountInputBoardHankoRefresh,
  accountInputDisputeHanko,
  accountInputProposal,
} from '../../../account/consensus/flush';
import {
  cloneIsolatedAccountInput,
  cloneIsolatedAccountTx,
} from '../../../protocol/state/account-input-clone';
import {
  requireCertifiedAccountAckFrame,
  requireCertifiedAccountFrameProposal,
} from '../../../account/consensus/frame/phase-views';
import { getEntityAccountForWrite } from '../../state/persistent-account-map';

export type HankoWitnessEntry = {
  hanko: HankoString;
  type: 'accountFrame' | 'dispute' | 'profile' | 'settlement' | 'jBatch' | 'entityRegistryAction';
  entityHeight: number;
  createdAt: number;
};

export type AccountHankoWitnessState = Pick<EntityState, 'entityId' | 'accounts'>;

export type AccountHankoWitnessRequirement = Readonly<{
  hash: string;
  type: Extract<HankoWitnessEntry['type'], 'accountFrame' | 'dispute' | 'settlement'>;
}>;

/** One place for a Hanko of this Entity inside an Account, and the hash it signs. */
type AccountHankoSlot = AccountHankoWitnessRequirement & Readonly<{ hanko: HankoString | undefined }>;

const requireReachableWitness = (
  witness: Map<string, HankoWitnessEntry>,
  hash: string,
  type: HankoWitnessEntry['type'],
): void => {
  const entry = witness.get(hash);
  if (!entry) throw new Error(`HANKO_WITNESS_REACHABLE_MISSING:${type}:${hash}`);
  if (entry.type !== type) {
    throw new Error(`HANKO_WITNESS_REACHABLE_TYPE_MISMATCH:${hash}:${type}:${entry.type}`);
  }
};

/**
 * Quorum witnesses are staging material, not historical authority. Account,
 * settlement and dispute Hankos are embedded into their exact committed
 * payloads before this runs. Only external writes that must be reconstructed
 * after a crash, plus the newest routable profile certificate, remain live.
 */
export const pruneHankoWitnessToReachableState = (
  state: EntityState,
  witness: Map<string, HankoWitnessEntry>,
): number => {
  const reachable = new Set<string>();
  const sentBatchHash = state.jBatchState?.sentBatch?.batchHash;
  if (sentBatchHash) {
    requireReachableWitness(witness, sentBatchHash, 'jBatch');
    reachable.add(sentBatchHash);
  }
  const pendingActionHash = state.entityRegistryActionState?.pending?.actionHash;
  if (pendingActionHash) {
    requireReachableWitness(witness, pendingActionHash, 'entityRegistryAction');
    reachable.add(pendingActionHash);
  }

  const newestProfile = [...witness.entries()]
    .filter(([, entry]) => entry.type === 'profile')
    .sort(([leftHash, left], [rightHash, right]) =>
      right.entityHeight - left.entityHeight ||
      right.createdAt - left.createdAt ||
      compareCanonicalText(leftHash, rightHash)
    )[0];
  if (newestProfile) reachable.add(newestProfile[0]);

  let removed = 0;
  for (const hash of witness.keys()) {
    if (reachable.has(hash)) continue;
    witness.delete(hash);
    removed += 1;
  }
  return removed;
};

export const isWitnessHashType = (type: HashType): type is HankoWitnessEntry['type'] =>
  type !== 'entityFrame' && type !== 'entityOutput' && type !== 'accountEnvelopes';

const requireDraftWitness = (
  witness: Map<string, HankoWitnessEntry>,
  hash: string,
  type: HankoWitnessEntry['type'],
  entityHeight: number,
  existing: HankoString | undefined,
): HankoString => {
  const entry = witness.get(hash);
  if (existing) {
    if (!entry) return existing;
    if (entry.type !== type || entry.entityHeight > entityHeight) {
      throw new Error(
        `HANKO_WITNESS_BINDING_MISMATCH:hash=${hash}:expected=${type}@<=${entityHeight}:` +
        `received=${entry.type}@${entry.entityHeight}`,
      );
    }
    // A new board signs retained hashes again in this very frame, and its Hanko replaces that of the replaced board.
    if (entry.entityHeight === entityHeight) return entry.hanko;
    if (entry.hanko !== existing) {
      throw new Error(
        `HANKO_WITNESS_VALUE_MISMATCH:hash=${hash}:type=${type}:entityHeight=${entry.entityHeight}`,
      );
    }
    // This field was attached by an earlier committed Entity frame. The Hanko
    // signs the exact secondary hash, not every later frame that merely keeps
    // the cached ACK/proposal in state. Requiring the old witness to acquire
    // the current height makes any unrelated next frame fail after restore.
    return existing;
  }
  if (!entry) throw new Error(`HANKO_DRAFT_WITNESS_MISSING:hash=${hash}:type=${type}:entityHeight=${entityHeight}`);
  if (entry.type !== type || entry.entityHeight !== entityHeight) {
    throw new Error(
      `HANKO_WITNESS_BINDING_MISMATCH:hash=${hash}:expected=${type}@${entityHeight}:` +
      `received=${entry.type}@${entry.entityHeight}`,
    );
  }
  return entry.hanko;
};

/** An ACK in a reply must name the frame this side holds at that height. */
const requireAckFrameHash = (
  state: AccountHankoWitnessState | undefined,
  { toEntityId }: AccountInput,
  ack: AccountAckFrame,
): string => {
  if (typeof ack.frameHash !== 'string' || ack.frameHash.trim().length === 0) {
    throw new Error(`ACK_FRAME_HASH_MISSING:counterparty=${toEntityId}:height=${ack.height}`);
  }
  const current = state?.accounts.get(toEntityId)?.currentFrame;
  if (
    current &&
    Number(current.height) === Number(ack.height) &&
    current.stateHash.toLowerCase() !== ack.frameHash.toLowerCase()
  ) {
    throw new Error(
      `ACK_FRAME_HASH_MISMATCH:counterparty=${toEntityId}:height=${ack.height}:` +
      `wire=${ack.frameHash}:local=${current.stateHash}`,
    );
  }
  return ack.frameHash;
};

/** Fill the Hankos of one Account message, and those kept by the Account it belongs to, if one is given. */
const attachAccountInputHankos = (
  input: AccountInput,
  state: AccountHankoWitnessState | undefined,
  witness: Map<string, HankoWitnessEntry>,
  entityHeight: number,
  accountForWrite?: AccountReplica,
): number => {
  let attached = 0;
  const boardHankoRefresh = accountInputBoardHankoRefresh(input);
  if (boardHankoRefresh) {
    boardHankoRefresh.frameHanko = requireDraftWitness(
      witness,
      boardHankoRefresh.frameHash,
      'accountFrame',
      entityHeight,
      boardHankoRefresh.frameHanko,
    );
    // An open proposal keeps this slot. Its own Hankos were attached before the outputs.
    if (accountForWrite) {
      accountForWrite.currentFrameHanko = accountForWrite.pendingAccountInput?.proposal.frameHanko
        ?? boardHankoRefresh.frameHanko;
    }
    attached += 1;
  }
  const ack = accountInputAck(input);
  if (ack) {
    const ackHash = requireAckFrameHash(state, input, ack);
    ack.frameHanko = requireDraftWitness(witness, ackHash, 'accountFrame', entityHeight, ack.frameHanko);
    if (accountForWrite) accountForWrite.currentFrameHanko = ack.frameHanko;
    attached += 1;
  }

  // A ack_frame first acknowledges the committed current frame and then opens
  // the next pending proposal. Preserve that semantic order: currentFrameHanko
  // must end on the new proposal exactly as proposeAccountFrame did before the
  // multisig two-phase Hanko attachment path existed.
  const proposal = accountInputProposal(input);
  if (proposal?.frame.stateHash) {
    proposal.frameHanko = requireDraftWitness(
      witness,
      proposal.frame.stateHash,
      'accountFrame',
      entityHeight,
      proposal.frameHanko,
    );
    if (accountForWrite) accountForWrite.currentFrameHanko = proposal.frameHanko;
    attached += 1;
  }

  for (const disputeHanko of [ack?.disputeHanko, proposal?.disputeHanko, accountInputDisputeHanko(input)]) {
    if (!disputeHanko) continue;
    disputeHanko.hanko = requireDraftWitness(witness, disputeHanko.hash, 'dispute', entityHeight, disputeHanko.hanko);
    // A retained input may be older than our latest proof: RIGHT keeps its frame
    // after it signed a refusal above that frame.
    if (accountForWrite && accountForWrite.currentDisputeHash === disputeHanko.hash) {
      accountForWrite.currentDisputeProofHanko = disputeHanko.hanko;
    }
    attached += 1;
  }

  if (ack) requireCertifiedAccountAckFrame(ack);
  if (proposal) requireCertifiedAccountFrameProposal(proposal);

  return attached;
};

type SettlementHankoTx = AccountTx & { type: 'settle_transition'; data: { kind: 'hanko' } };

const isSettlementHankoTx = (tx: AccountTx): tx is SettlementHankoTx =>
  tx.type === 'settle_transition' && tx.data.kind === 'hanko';

const attachSettlementAccountMempoolHankos = (
  account: AccountReplica,
  witness: Map<string, HankoWitnessEntry>,
  entityHeight: number,
): number => {
  if (!account.mempool.some(isSettlementHankoTx)) return 0;
  let attached = 0;
  account.mempool = account.mempool.map(tx => {
    if (!isSettlementHankoTx(tx)) return tx;
    // Persistent projection may freeze the array and its bounded values. Fork
    // only the touched tx; post-commit Hankos are excluded from its leaf hash.
    const writableTx = cloneIsolatedAccountTx(tx);
    const { data } = writableTx;
    if (data.settlementHash !== undefined) {
      data.settlementHanko = requireDraftWitness(
        witness, data.settlementHash, 'settlement', entityHeight, data.settlementHanko,
      );
      attached += 1;
    }
    data.postProof.hanko = requireDraftWitness(
      witness, data.postProof.disputeHash, 'dispute', entityHeight, data.postProof.hanko,
    );
    attached += 1;
    return writableTx;
  });
  return attached;
};

/**
 * A settlement Hanko is created while replaying an Entity frame, but its Hanko
 * exists only after that frame reaches board quorum. Feeding the unsigned
 * draft into bilateral Account consensus in the same frame would consume it
 * as an invalid transaction before the commit path can attach the witness.
 */
export const accountTxAwaitsPostCommitHanko = (tx: AccountTx): boolean =>
  isSettlementHankoTx(tx) &&
  (!tx.data.postProof.hanko || (tx.data.settlementHash !== undefined && !tx.data.settlementHanko));

export const attachHankoWitnessToOutputs = (
  outputs: EntityOutput[],
  jOutputs: JInput[],
  hankoWitness: Map<string, HankoWitnessEntry>,
  entityHeight: number,
  state?: AccountHankoWitnessState,
): number => {
  let attachedCount = 0;

  for (const output of outputs) {
    const txs = Array.isArray(output.entityTxs) ? output.entityTxs : [];
    for (const tx of txs) {
      if (tx.type !== 'accountInput') continue;
      const accountInput = tx.data;
      if (!accountInput) continue;
      // Account consensus may expose the same certified payload through a
      // attached persistent Account value and an outbound Entity output. Hanko
      // attachment is post-commit witness material, so mutate an isolated
      // bounded protocol copy instead of writing through the readonly alias.
      const hankoAttachedInput = cloneIsolatedAccountInput(accountInput);
      // Retained Account messages keep their own copy. Only a new board's Hanko refresh also changes the Account.
      const refreshedAccount = state && accountInputBoardHankoRefresh(hankoAttachedInput)
        ? getEntityAccountForWrite(state.accounts, hankoAttachedInput.toEntityId)
        : undefined;
      if (state && accountInputBoardHankoRefresh(hankoAttachedInput) && !refreshedAccount) {
        throw new Error(`HANKO_ATTACHMENT_WRITABLE_ACCOUNT_REQUIRED:${hankoAttachedInput.toEntityId}`);
      }
      attachedCount += attachAccountInputHankos(hankoAttachedInput, state, hankoWitness, entityHeight, refreshedAccount);
      tx.data = hankoAttachedInput;
    }
  }

  const signJTx = (target: { hankoSignature?: HankoString }, hash: string, type: HankoWitnessEntry['type']): void => {
    target.hankoSignature = requireDraftWitness(hankoWitness, hash, type, entityHeight, target.hankoSignature);
    attachedCount++;
  };
  for (const jTx of jOutputs.flatMap(jInput => jInput.jTxs)) {
    if (jTx.type === 'batch' && jTx.data?.batchHash) {
      signJTx(jTx.data, jTx.data.batchHash, 'jBatch');
    } else if (
      jTx.type === 'entityRegistryTransfer' ||
      jTx.type === 'entityRegistryReleaseControlShares' ||
      jTx.type === 'entityRegistryCancelAction'
    ) {
      signJTx(jTx.data, jTx.data.intent.actionHash, 'entityRegistryAction');
    } else if (jTx.type === 'entityRegistryProposeControlBoard') {
      const ownVote = jTx.data.supporterVotes.find(vote => vote.entityId === jTx.entityId);
      if (!ownVote || ownVote.hankoSignature) {
        throw new Error(`CONTROL_BOARD_PROPOSAL_OWN_VOTE_INVALID:${jTx.entityId}`);
      }
      signJTx(ownVote, jTx.data.proposalHash, 'entityRegistryAction');
    }
  }

  return attachedCount;
};

export const attachHankoWitnessesToState = (
  state: AccountHankoWitnessState,
  hankoWitness: Map<string, HankoWitnessEntry>,
  entityHeight: number,
  touchedAccountIds: readonly string[],
): number => {
  let attached = 0;
  for (const accountId of [...new Set(touchedAccountIds.map(value => value.toLowerCase()))].sort()) {
    // Witness attachment changes the Account envelope, even when the Account
    // transition itself was read-only. Claim its Entity-frame shell explicitly:
    // mutating the committed Patricia leaf would either throw (frozen base) or
    // change bytes behind the already cached leaf hash.
    const account = getEntityAccountForWrite(state.accounts, accountId);
    if (!account) throw new Error(`HANKO_ATTACHMENT_TOUCHED_ACCOUNT_MISSING:${accountId}`);
    attached += attachSettlementAccountMempoolHankos(account, hankoWitness, entityHeight);
    // Attach the reusable ACK cache first. A bundled pending ack_frame is newer
    // and must leave currentFrameHanko on its proposal, not on the old ACK.
    for (const input of [account.lastOutboundAckFrame?.response, account.pendingAccountInput]) {
      if (input) attached += attachAccountInputHankos(input, state, hankoWitness, entityHeight, account);
    }
    // Settlement witnesses are attached only into an exact AccountTx `hanko`
    // above. Mutating the workspace directly here would bypass bilateral
    // Account ordering and let an Entity frame appear approved before its peer
    // has committed the same authorization.
  }
  return attached;
};

export const accountInputHankos = (input: AccountInput): AccountHankoSlot[] => {
  const refresh = accountInputBoardHankoRefresh(input);
  const ack = accountInputAck(input);
  const proposal = accountInputProposal(input);
  return [
    ...[refresh, ack].flatMap((part): AccountHankoSlot[] =>
      part ? [{ hash: part.frameHash, type: 'accountFrame', hanko: part.frameHanko }] : []),
    ...(proposal
      ? [{ hash: proposal.frame.stateHash, type: 'accountFrame', hanko: proposal.frameHanko } as const]
      : []),
    ...[ack?.disputeHanko, proposal?.disputeHanko, accountInputDisputeHanko(input)].flatMap((part): AccountHankoSlot[] =>
      part ? [{ hash: part.hash, type: 'dispute', hanko: part.hanko }] : []),
  ];
};

export const settlementTxHankos = (txs: readonly AccountTx[]): AccountHankoSlot[] =>
  txs.filter(isSettlementHankoTx).flatMap(({ data }): AccountHankoSlot[] => [
    { hash: data.postProof.disputeHash, type: 'dispute', hanko: data.postProof.hanko },
    ...(data.settlementHash === undefined
      ? []
      : [{ hash: data.settlementHash, type: 'settlement', hanko: data.settlementHanko } as const]),
  ]);

/** Exact post-commit witnesses referenced by one resident Account envelope. */
export const accountHankoWitnessRequirements = (
  account: AccountReplica,
): readonly AccountHankoWitnessRequirement[] => {
  const requirements = new Map<string, AccountHankoWitnessRequirement['type']>();
  const retained = [account.lastOutboundAckFrame?.response, account.pendingAccountInput]
    .flatMap(input => input ? accountInputHankos(input) : []);
  for (const { hash, type } of [...retained, ...settlementTxHankos(account.mempool)]) {
    if (!hash) continue;
    const existing = requirements.get(hash);
    if (existing !== undefined && existing !== type) {
      throw new Error(`ACCOUNT_HANKO_WITNESS_TYPE_CONFLICT:${hash}:${existing}:${type}`);
    }
    requirements.set(hash, type);
  }
  return [...requirements].map(([hash, type]) => ({ hash, type }));
};

export const buildEntityHashesToSign = (
  entityId: string,
  height: number,
  frameHash: string,
  collectedHashes: Array<{ hash: string; type: HashType | string; context: string }> = [],
): HashToSign[] => {
  const frameEntry: HashToSign = {
    hash: frameHash,
    type: 'entityFrame',
    context: `entity:${entityId.slice(-4)}:frame:${height}`,
  };
  const seen = new Map<string, HashToSign>([[frameHash, frameEntry]]);
  const additionalHashes = collectedHashes.map(({ hash, type, context }) => {
    const first = seen.get(hash);
    if (first) {
      throw new Error(
        `SECONDARY_HASH_DUPLICATE:hash=${hash}:first=${first.type}:${first.context}:duplicate=${type}:${context}`,
      );
    }
    const entry: HashToSign = { hash, type: type as HashType, context };
    seen.set(hash, entry);
    return entry;
  });
  return [frameEntry, ...additionalHashes.sort((a, b) => compareCanonicalText(a.hash, b.hash))];
};

export const getEntityHashManifestMismatch = (
  expected: readonly HashToSign[],
  received: readonly HashToSign[] | undefined,
): string | null => {
  if (!received) return 'manifest missing';
  if (received.length !== expected.length) {
    return `length ${received.length} != ${expected.length}`;
  }
  for (let index = 0; index < expected.length; index += 1) {
    const local = expected[index];
    const remote = received[index];
    if (!local || !remote || local.hash !== remote.hash || local.type !== remote.type || local.context !== remote.context) {
      return `entry ${index} differs`;
    }
  }
  return null;
};

/** Compare a received manifest with the one derived here, and report a difference as the fault of its proposer. */
export const isEntityHashManifestRejected = (
  expected: readonly HashToSign[],
  frame: EntityFrame,
  label: 'Secondary' | 'Commit secondary',
): boolean => {
  const mismatch = getEntityHashManifestMismatch(expected, frame.hashesToSign);
  if (!mismatch) return false;
  logError('FRAME_CONSENSUS', `❌ BYZANTINE: ${label} hash manifest mismatch: ${mismatch}`, {
    frame: frame.hash,
    expected,
    received: frame.hashesToSign ?? null,
  });
  return true;
};
