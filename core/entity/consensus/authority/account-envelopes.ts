/**
 * The state root leaves out what an Account needs to go on but no frame certifies: its queue, its open proposal and
 * its last answer. A device that takes the full state from one member must not take these on that member's word, so
 * a board of several seats, and one seat with observers, signs one more hash with each frame. Then each of their
 * devices can hand the full state over. One seat alone signs it only when it hands the full state over itself.
 *
 * The own Hankos of the Entity cannot be under that hash: they are attached after it is signed, and each seat holds
 * its own valid subset of signatures. They prove themselves against the hash that they sign.
 */
import type { AccountFrame, AccountInput, AccountReplica, AccountTx } from '../../../types/account';
import type { HankoString } from '../../../types/hanko';
import type { CertifiedBoardRecord } from '../../../types/entity-board-registry';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityState, HashToSign } from '../../types';
import { assertAccountFrameHash } from '../../../account/consensus/frame/hash';
import {
  accountInputAck,
  accountInputBoardHankoRefresh,
  accountInputDisputeHanko,
  accountInputProposal,
} from '../../../account/consensus/flush';
import { accountTxWithoutPostCommitHankos } from '../../../account/settlement/witness-projection';
import { isValidPeerHankoForHashSync } from '../../../hanko/signing';
import { verifyCanonicalHanko } from '../../../hanko/claims';
import { getCertifiedBoardNodeStore, resolveObserverCertifiedBoardRecord } from '../../../jurisdiction/machine/board-registry';
import { cloneIsolatedAccountInput } from '../../../protocol/state/account-input-clone';
import { keccakBytesHash } from '../../../protocol/crypto/keccak-text';
import { compareStableText } from '../../../protocol/serialization';
import { encodeCanonicalConsensusBytes } from '../../../protocol/serialization/binary-codec';
import { isSingleSignerBoard } from '../config-validation';

const frameWithoutHankos = (frame: AccountFrame): AccountFrame =>
  ({ ...frame, accountTxs: frame.accountTxs.map(accountTxWithoutPostCommitHankos) });

const inputWithoutHankos = (input: AccountInput): AccountInput => {
  const unsigned = cloneIsolatedAccountInput(input);
  const proposal = accountInputProposal(unsigned);
  for (const part of [accountInputAck(unsigned), proposal, accountInputBoardHankoRefresh(unsigned)]) {
    if (!part) continue;
    delete part.frameHanko;
    delete part.disputeHanko?.hanko;
  }
  delete accountInputDisputeHanko(unsigned)?.hanko;
  if (proposal) proposal.frame = frameWithoutHankos(proposal.frame);
  return unsigned;
};

const isOwnerLeft = (account: AccountReplica): boolean =>
  account.proofHeader.fromEntity.toLowerCase() === account.state.leftEntity.toLowerCase();

/** The own half of the settlement in progress. The peer's half is under the state root. */
const ownSettlementHankos = ({ state: { settlementWorkspace: workspace } }: AccountReplica, ownerIsLeft: boolean) => {
  const proof = workspace?.postSettlementDisputeProof;
  return [
    { hanko: ownerIsLeft ? workspace?.leftHanko : workspace?.rightHanko, hash: workspace?.settlementHash },
    { hanko: ownerIsLeft ? proof?.leftHanko : proof?.rightHanko, hash: proof?.disputeHash },
  ];
};

const projectAccountEnvelope = (account: AccountReplica): Record<string, unknown> => ({
  mempool: account.mempool.map(accountTxWithoutPostCommitHankos),
  ...(account.pendingFrame ? { pendingFrame: frameWithoutHankos(account.pendingFrame) } : {}),
  ...(account.pendingAccountInput ? { pendingAccountInput: inputWithoutHankos(account.pendingAccountInput) } : {}),
  ...(account.lastOutboundAckFrame
    ? { lastOutboundAckFrame: {
        ...account.lastOutboundAckFrame,
        response: inputWithoutHankos(account.lastOutboundAckFrame.response),
      } }
    : {}),
  rollbackCount: account.rollbackCount,
  ...(account.lastRollbackFrameHash === undefined ? {} : { lastRollbackFrameHash: account.lastRollbackFrameHash }),
  // An Account frame has a hash only from height 1 on.
  ...(account.currentFrame.height === 0 ? { genesisFrame: account.currentFrame } : {}),
  ownSettlementHankos: ownSettlementHankos(account, isOwnerLeft(account)).map(({ hanko }) => Boolean(hanko)),
});

export const computeAccountEnvelopesHash = (
  { entityId, height, accounts }: Pick<EntityState, 'entityId' | 'height' | 'accounts'>,
  frameHash: string,
): string => keccakBytesHash(encodeCanonicalConsensusBytes({
  domain: 'xln:entity-account-envelopes',
  entityId: entityId.toLowerCase(),
  height,
  frameHash: frameHash.toLowerCase(),
  accounts: [...accounts]
    .map(([accountId, account]): [string, unknown] => [accountId.toLowerCase(), projectAccountEnvelope(account)])
    .sort(([left], [right]) => compareStableText(left, right)),
}));

/** Every hash that the certifying board signs next to the frame itself. */
export const collectBoardHashes = (
  state: EntityState,
  frameHash: string,
  collectedHashes: readonly HashToSign[] = [],
): HashToSign[] => isSingleSignerBoard(state.config) && !state.observers
  ? [...collectedHashes]
  : [...collectedHashes, {
      hash: computeAccountEnvelopesHash(state, frameHash),
      type: 'accountEnvelopes',
      context: `entity:${state.entityId.slice(-4)}:accounts:${state.height}`,
    }];

/** The Account as it is handed over: frames that are named only by their hash carry no Hanko, which no hash covers. */
export const withoutUncoveredBodies = (account: AccountReplica): AccountReplica => {
  const evidence = account.shadow.rejectedFrameEvidence;
  return {
    ...account,
    currentFrame: frameWithoutHankos(account.currentFrame),
    ...(evidence
      ? { shadow: { ...account.shadow, rejectedFrameEvidence: { ...evidence, frame: frameWithoutHankos(evidence.frame) } } }
      : {}),
  };
};

const settlementTxHankos = (txs: readonly AccountTx[]): { hanko: HankoString | undefined; hash: string }[] =>
  txs.flatMap(tx => tx.type !== 'settle_transition' || tx.data.kind !== 'hanko' ? [] : [
    ...(tx.data.settlementHash === undefined
      ? []
      : [{ hanko: tx.data.settlementHanko, hash: tx.data.settlementHash }]),
    { hanko: tx.data.postProof.hanko, hash: tx.data.postProof.disputeHash },
  ]);

const inputHankos = (input: AccountInput): { hanko: HankoString | undefined; hash: string }[] => {
  const proposal = accountInputProposal(input);
  const parts = [accountInputAck(input), accountInputBoardHankoRefresh(input)];
  return [
    ...parts.flatMap(part => part ? [{ hanko: part.frameHanko, hash: part.frameHash }] : []),
    ...(proposal ? [{ hanko: proposal.frameHanko, hash: proposal.frame.stateHash }] : []),
    ...[...parts, proposal].flatMap(part => part?.disputeHanko ?? []).map(({ hanko, hash }) => ({ hanko, hash })),
    ...settlementTxHankos(proposal?.frame.accountTxs ?? []),
  ];
};

/**
 * The chain names the last three boards of an Entity. A board before them cannot be checked, only the signatures.
 * That is enough: the chain and every counterparty refuse a Hanko of a board outside its grace, a made-up one like a
 * real one that expired. So a false one changes nothing for this seat or a counterparty.
 */
const isOwnHankoOfRetiredBoard = (
  hanko: HankoString,
  hash: string,
  entityId: string,
  record: CertifiedBoardRecord,
): boolean => {
  const named = [record.boardHash, record.previousBoardHash, record.previousBoardHash2];
  try {
    verifyCanonicalHanko({
      hanko,
      digest: hash,
      expectedTargetEntityId: entityId,
      validateBoardAuthority: (_, boardHash) => record.boardEpoch >= named.length || named.includes(boardHash),
    });
    return true;
  } catch {
    return false;
  }
};

/**
 * Refuse Accounts whose uncovered bodies or own Hankos do not prove themselves. The new board signs each Account
 * again, one batch at a time; until then, and for a retained message also after it, an honest seat may hold a Hanko
 * of a board whose grace has ended. Such a Hanko must still be a real one of this Entity.
 */
export const assertUncoveredAccountParts = (env: EntityRuntimeContext, state: EntityState): void => {
  const record = resolveObserverCertifiedBoardRecord(state, getCertifiedBoardNodeStore(env), state.entityId);
  for (const [accountId, account] of state.accounts) {
    const refuse = (part: string): never => {
      throw new Error(`FULL_STATE_ACCOUNT_REFUSED:${part}:${accountId}`);
    };
    const check = (part: string, hanko: HankoString | undefined, hashes: readonly (string | undefined)[], retired: boolean) => {
      if (!hanko || !hashes.some(hash => hash !== undefined && (
        isValidPeerHankoForHashSync(hanko, hash, state.entityId, env, state) ||
        (retired && record !== null && isOwnHankoOfRetiredBoard(hanko, hash, state.entityId, record))
      ))) refuse(part);
    };
    const { currentFrame, pendingFrame, lastOutboundAckFrame, pendingAccountInput } = account;
    if (currentFrame.height > 0) assertAccountFrameHash(currentFrame, `FULL_STATE_ACCOUNT_REFUSED:currentFrame:${accountId}`);
    const evidence = account.shadow.rejectedFrameEvidence?.frame;
    if (evidence) assertAccountFrameHash(evidence, `FULL_STATE_ACCOUNT_REFUSED:rejectedFrame:${accountId}`);
    if (settlementTxHankos([...currentFrame.accountTxs, ...evidence?.accountTxs ?? []]).some(({ hanko }) => hanko)) {
      refuse('frameBodyHanko');
    }

    const refresh = account.boardHankoRefreshMigration;
    const awaitsRefresh = refresh !== undefined && refresh.reason !== 'issued';
    if (account.currentFrameHanko || currentFrame.height > 0) {
      check('currentFrameHanko', account.currentFrameHanko,
        [currentFrame.stateHash, pendingFrame?.stateHash, lastOutboundAckFrame?.response.ack.frameHash], awaitsRefresh);
    }
    if (account.currentDisputeProofHanko || account.currentDisputeHash) {
      check('currentDisputeProofHanko', account.currentDisputeProofHanko, [account.currentDisputeHash], awaitsRefresh);
    }
    const retained = [
      ...(lastOutboundAckFrame ? inputHankos(lastOutboundAckFrame.response) : []),
      ...(pendingAccountInput ? inputHankos(pendingAccountInput) : []),
      ...settlementTxHankos([...account.mempool, ...pendingFrame?.accountTxs ?? []]),
      ...ownSettlementHankos(account, isOwnerLeft(account)).filter(({ hanko }) => hanko !== undefined),
    ];
    for (const { hanko, hash } of retained) check('retainedHanko', hanko, [hash], refresh !== undefined);
  }
};
