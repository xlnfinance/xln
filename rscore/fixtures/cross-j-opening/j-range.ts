import { hexlify, sha256, toUtf8Bytes } from 'ethers';

import { buildPreparedCrossJurisdictionRoute, withCanonicalCrossJurisdictionRouteHash } from '../../../core/extensions/cross-j';
import { canonicalJurisdictionEventsHash, getJEventJurisdictionRef } from '../../../core/jurisdiction/machine/event-observation';
import { EMPTY_J_HISTORY_ROOT } from '../../../core/jurisdiction/machine/history-consensus';
import { markLocalJAuthorityRuntimeTx } from '../../../core/jurisdiction/machine/registration-evidence';
import { computeCanonicalStateHashFromEnv } from '../../../core/node/storage/canonical-hash';
import { buildStorageLiveReplicaMetaCommitment, buildStorageReplicaMetaCommitment } from '../../../core/node/storage/replica/replicas';
import { storageRefsFromOverlay } from '../../../core/node/storage/schema/overlay-docs';
import { prepareRuntimeOutputRows } from '../../../core/node/storage/wal/outbox-payload';
import { hashHtlcSecret } from '../../../core/protocol/htlc/utils';
import { createDueScheduledWakeInputs, getNextScheduledWakeTimestamp, settleScheduledWakeIndex } from '../../../core/runtime/mempool/scheduled-wake';
import { withDeterministicHtlcTestSecret } from '../../../core/protocol/htlc/test-secret-capability';
import { safeStringify } from '../../../core/protocol/serialization';
import { encodeCanonicalConsensusBytes } from '../../../core/protocol/serialization/binary-codec';
import { admitAtomicCrossJAccountInputs, applyRuntimeInput } from '../../../core/runtime';
import { selectPotentialCrossJAccountInputPairs } from '../../../core/runtime/delivery/topology/entity-routing';
import { createProposeAccountsNowInputs } from '../../../core/runtime/mempool/propose-accounts-now';
import { collectReplicaMempoolWakeInputs } from '../../../core/runtime/mempool/work';
import { isTriggerOnlyOutput, pruneSettledOutputs } from '../../../core/runtime/delivery/pending';
import { buildLocalEntityProfile } from '../../../core/runtime/envelope/gossip/profile';
import { clearRuntimeFrameEvents, readRuntimeFrameEvents } from '../../../core/runtime/observability/env-events';
import { beginRuntimeParityEvidence, finishRuntimeParityEvidence } from '../../../core/runtime/observability/parity-evidence';
import { signAccountFrame } from '../../../core/account/crypto';
import { canonicalAccountTxForFrameHash } from '../../../core/account/consensus/frame/hash';
import { PersistentAccountStateMap } from '../../../core/account/state/persistent-state-map';
import { deriveDelta } from '../../../core/account/utils';
import { registerStructuredLogSink } from '../../../core/support/logger';
import { LIMITS } from '../../../core/config/constants';
import { computeProfileHash, signProfileRuntimeRoute } from '../../../core/entity/profile/profile-signing';
import { buildQuorumHanko } from '../../../core/hanko/signing';
import { getTestAccountForWrite, makeAccount, openWritableEntityAccounts } from '../../../core/__tests__/helpers/cross-j';
import { advanceEntityCommandNonce, prepareLocallyAuthoredEntityTxs } from '../../../core/entity/command';
import { buildCollectiveEntityProposalTx } from '../../../core/entity/auth/authorization';
import { initCrontab } from '../../../core/entity/scheduler';
import { scheduleHook } from '../../../core/entity/scheduler/hook-state';
import { buildAccountProofBody } from '../../../core/protocol/dispute/proof-builder';
import { requireAccountClauseEvaluatorAddress } from '../../../core/account/consensus/helpers';
import type { EntityState } from '../../../core/entity/types';
import type { EntityTx } from '../../../core/types/entity-tx';
import type { JurisdictionEvent } from '../../../core/types/jurisdiction-events';
import type { AccountReplica, AccountTx, RuntimeOverlayRecord } from '../../../core/types/account';
import type { RoutedEntityInput, RuntimeTx } from '../../../core/runtime/types';
import { LAYER_NAMES, sealFor, signAgain } from './sealed';
import { bindOutputsForWal, buildFixtureRuntimes, materializeInput, RIGHT_HUB_SEED, SEED, TIMESTAMP, withSourceFrame, type FixtureRuntime } from './lifecycle';

type Hub = 'source' | 'target';
/** What one watcher saw: nothing above the certified base, a header, or in it an event, the secret of `userPay`, the first signed batch or the dispute of the first user. */
type Scan = 'base' | 'header' | 'event' | 'reveal' | 'mined' | 'started';
/** The target Hub gives `credit`; the source Hub does the rest, or its user replies to the last frame or approves. */
export type Work = 'open' | 'credit' | 'wake' | 'sourceCredit' | 'propose' | 'approve' | 'approveAndCredit' | 'reply' | 'userApprove' | 'userCredit' | 'userPay' | 'userPayThrough' | 'dispute'
  | 'openBook' | 'userOffer' | 'proposeAndSubmit' | 'userApproveAndCancel'
  | 'pairReply' | 'clearFirst' | 'clearSecond'
  | 'transfer' | 'broadcast' | 'abortForTwoTransfers'
  | 'hubPay' | 'profile' | 'resend' | 'targetPaysAll' | 'targetReply' | 'targetDispute'
  | 'loseReply' | 'userCreditAlone' | 'userResend' | 'replyWithForged' | 'oldFrames' | 'impossibleLocks' | 'copiedHashlock' | 'badApprove'
  | 'strangers' | 'oldAck' | 'futureAck' | 'wrongAckHeight' | 'openStranger' | 'copiedAck' | 'sealedLocks' | 'signedBadRoot' | 'copiedSeal' | `pay with ${string}`
  | 'forgedSavings' | 'forgedLock' | 'contradictoryLocks' | 'forgedLockAndPayment' | 'forgedNine' | 'forgedBurst' | 'forgedCancelAndPayment' | 'forgedRivals' | 'forgedLater' | 'badPaymentAndCredit'
  | 'userApproveBelow' | 'userApproveAbove' | `pays ${number}%` | 'proposesToPay' | 'paysBesideBroken' | 'otherDevice' | 'otherDeviceTwoAhead' | 'paysTargetUser' | 'disputeTargetUser' | 'locks' | 'order' | 'refusedPay' | 'refusedPayTarget' | 'targetUserCredit';
/** `later`: how many ms after the frame before it. */
type Frame = Readonly<{ scans?: Partial<Record<Hub, Scan>>; later?: number; work: readonly Work[] }>;
export type Case = Readonly<{
  name: string;
  /** Both Hubs certified J height 1 before, so every frame of theirs owes a certificate. */
  certified?: true;
  /** The chain of the target Hub is that much higher than the chain of the source Hub. */
  targetHeight?: number;
  /** A payment waits in the source Account: one it can pay, one it never can, or one behind a full lock table. */
  payment?: 'fits' | 'never-fits' | 'locks-full';
  /** The target user has an Account at the source Hub too: an open one, a closed one, or one that never had the token. */
  throughSource?: 'open' | 'closed' | 'without the token';
  /** The order names a target user without an Account at the target Hub. */
  strangerTarget?: true;
  /** Two orders, and every Account has room for both. */
  twoOrders?: true;
  /** Peers of the source Hub that renewed no signature: their deadlines fall 4,000 ms after the start, one ms apart, in this order. */
  refresh?: readonly ('user' | 'targetUser' | 'stranger')[];
  /** The source Hub is RIGHT in its Account: a frame of its user beats its own frame of the same height. */
  rightHub?: true;
  frames: readonly Frame[];
}>;

const UNPAYABLE = 10n ** 31n;
const BOOK_TOKENS = ([[1, 'USDC', 6], [2, 'WETH', 18]] as const).map(([tokenId, symbol, decimals]) => ({
  tokenId, symbol, name: symbol, decimals, address: `0x${String(tokenId).repeat(40)}`, tokenType: 0 as const, externalTokenId: 0n,
}));
const open = { work: ['open'] } as const;
const wake = { work: ['wake'] } as const;

/**
 * The next frame of a user repeats the ACK before it, so honest software never sends one without its
 * predecessor. This one has the ACK cut off: it leaves with the forged ones, and the repeat commits.
 */
export const LOST_ACK: Case = { name: 'a frame without its predecessor comes again after a reconnect', frames: [
  { work: ['sourceCredit'] }, { work: ['loseReply', 'userCreditAlone', 'forgedNine'] }, { work: ['userResend', 'resend'] }, { work: ['reply'] },
] };

export const FROZEN_BURST: Case = { name: 'old frames of an Account that froze earlier in the frame leave together', frames: [
  { work: ['sourceCredit'] }, { work: ['reply'] }, { work: ['sourceCredit'] }, { work: ['reply'] }, { work: ['dispute', 'oldFrames', 'profile'] },
] };

/** What the Hub does with honest work: due J ranges, waiting payments, repeats and disputes. */
const OWN_WORK: readonly Case[] = [
  { name: 'a header alone is no range before certification', frames: [{ scans: { source: 'header', target: 'header' }, ...open }] },
  { name: 'the ordinary frame takes its event', frames: [{ scans: { source: 'event' }, ...open }] },
  { name: 'the sibling command takes the event of its Hub', frames: [{ scans: { target: 'event' }, ...open }] },
  { name: 'certified Hubs take a header, in front of the sibling command too', certified: true, frames: [{ scans: { source: 'header', target: 'header' }, ...open }] },
  { name: 'certified Hubs take an event, in front of the sibling command too', certified: true, frames: [{ scans: { source: 'event', target: 'event' }, ...open }] },
  { name: 'Account work waits for an event', payment: 'fits', frames: [{ scans: { source: 'event' }, work: ['credit'] }, wake] },
  { name: 'Account work of a certified Hub waits for a header', certified: true, payment: 'fits', frames: [{ scans: { source: 'header', target: 'base' }, work: ['credit'] }, wake] },
  { name: 'Account work of a certified Hub goes when nothing is due', certified: true, payment: 'fits', frames: [{ scans: { source: 'base', target: 'base' }, work: ['credit'] }] },
  { name: 'Account work that proposes nothing leaves no trace', payment: 'never-fits', frames: [{ work: ['credit'] }, wake] },
  { name: 'Account work that proposes nothing leaves no vote', certified: true, payment: 'never-fits', frames: [{ scans: { source: 'base', target: 'base' }, work: ['credit'] }, { scans: { source: 'event' }, ...wake }] },
  { name: 'an ordinary frame follows discarded Account work at the same height', payment: 'never-fits', frames: [{ work: ['credit', 'wake'] }] },
  { name: 'a refused sibling command leaves its range to the next frame', strangerTarget: true, frames: [{ scans: { target: 'event' }, ...open }, { work: ['credit'] }] },
  { name: 'an order whose target user has no Account is no work for its source Hub', strangerTarget: true, frames: [open, wake, wake] },
  { name: 'a leg waits while its sibling still has an event to apply', payment: 'fits', frames: [{ work: ['credit', 'open'] }, { scans: { target: 'event' }, work: ['reply'] }, wake, { work: ['credit'] }, wake] },
  { name: 'a frozen payment beside a waiting opening is no work', strangerTarget: true, frames: [open, { work: ['propose'] }, { work: ['reply'] }, { work: ['userApprove'] }, { work: ['reply'] }, { work: ['sourceCredit'] }, wake] },
  { name: 'an approval does not wait for a waiting opening', strangerTarget: true, frames: [open, { work: ['propose'] }, { work: ['reply'] }, { work: ['approve'] }] },
  { name: 'an approval does not wait for a payment behind a full lock table', payment: 'locks-full', frames: [{ work: ['propose'] }, { work: ['reply'] }, { work: ['approve'] }] },
  { name: 'a leg waits while its sibling pays its room away', payment: 'fits', frames: [
    { work: ['credit', 'open'] }, { work: ['targetPaysAll'] }, { scans: { source: 'event' }, work: ['targetReply'] }, { work: ['reply'] },
  ] },
  { name: 'a leg waits when its sibling Account is disputed', payment: 'fits', frames: [
    { work: ['credit', 'open'] }, { work: ['targetReply'] }, { work: ['targetDispute'] }, { work: ['reply'] },
  ] },
  { name: 'a lost frame is sent again', frames: [{ work: ['sourceCredit'] }, { work: ['resend'] }] },
  { name: 'a lost ACK is sent again', frames: [{ work: ['userCredit'] }, { work: ['resend'] }] },
  { name: 'our unanswered frame with the ACK stays when both sides reconnect at once', frames: [
    { work: ['userCredit', 'sourceCredit'] }, { work: ['resend', 'userResend'] }, { work: ['reply'] }, { work: ['userCredit'] },
  ] },
  { name: 'a frame that its ACK reached first is not sent again', frames: [{ work: ['sourceCredit'] }, { work: ['reply', 'resend'] }] },
  { name: 'a frame is sent again before its ACK arrives', frames: [{ work: ['sourceCredit'] }, { work: ['resend', 'reply'] }] },
  { name: 'honest work goes beside a payment that never fits', payment: 'never-fits', frames: [{ work: ['sourceCredit'] }, { work: ['reply'] }, { work: ['profile'] }] },
  { name: 'an approval does not wait for work of its own frame', frames: [{ work: ['propose'] }, { work: ['reply'] }, { work: ['approveAndCredit'] }, { work: ['reply'] }] },
  { name: 'a reply to an Account that froze earlier in the frame is refused', frames: [
    { work: ['sourceCredit'] }, { work: ['reply'] }, { work: ['propose'] }, { work: ['dispute', 'reply'] },
  ] },
  { name: 'a due settlement goes before the cancel of an offer', frames: [
    { work: ['openBook'] }, { work: ['userOffer'] }, { work: ['reply', 'proposeAndSubmit'] }, { work: ['reply'] }, { work: ['userApproveAndCancel'] },
  ] },
  { name: 'a payment deadline counts the chain of its own Hub', certified: true, targetHeight: 1_000_000, frames: [{ scans: { source: 'base', target: 'base' }, work: ['credit'] }, { work: ['userPay'] }] },
  { name: 'a payment is forwarded', throughSource: 'open', frames: [{ work: ['userPayThrough'] }] },
  { name: 'a reveal on chain marks its payment', frames: [{ work: ['userPay'] }, { scans: { source: 'reveal' }, work: ['profile'] }] },
  { name: 'an ACK and the next frame of one Account', frames: [{ work: ['sourceCredit'] }, { work: ['reply', 'userCredit'] }] },
  { name: 'a payment through the Hub to somebody without an Account there', frames: [{ work: ['userPayThrough'] }] },
  { name: 'a payment through the Hub, then honest work', throughSource: 'open', frames: [{ work: ['userPayThrough'] }, { work: ['sourceCredit'] }] },
  { name: 'a dispute over an open payment wakes its Hub', frames: [{ work: ['userPay'] }, { work: ['dispute'] }] },
  { name: 'a refused payment command takes the next command of its author along', frames: [{ work: ['badPaymentAndCredit'] }, { work: ['sourceCredit'] }] },
  { name: 'two closes stay paired when one Account was busy for the first', twoOrders: true, frames: [
    open, { work: ['pairReply'] }, { work: ['pairReply'] }, { work: ['sourceCredit'] }, { work: ['clearFirst'] }, { work: ['clearSecond'] },
    { work: ['reply'] }, { work: ['pairReply'] }, { work: ['pairReply'] }, wake,
  ] },
  { name: 'the chain mines a batch that its Hub replaced', frames: [
    { scans: { source: 'event' }, work: ['profile'] }, { work: ['transfer', 'broadcast'] }, { work: ['abortForTwoTransfers', 'broadcast'] }, { scans: { source: 'mined' }, work: ['profile'] },
  ] },
  ...(['closed', 'without the token'] as const).map((throughSource): Case => ({
    name: `a payment through the Hub to an Account that is ${throughSource}`, throughSource, frames: [{ work: ['userPayThrough'] }, { work: ['sourceCredit'] }],
  })),
  // The queue goes nowhere after the freeze, so nothing else carries the ACK.
  { name: 'an owed ACK leaves although a dispute empties the queue', frames: [{ work: ['userPay', 'sourceCredit', 'dispute'] }, wake] },
  // A refused request keeps no number, so the one behind it still fits.
  { name: 'a refused opening takes no later request along', frames: [{ work: ['openStranger', 'profile'] }, wake] },
  { name: 'a refused payment takes no later request along', frames: [{ work: ['badPaymentAndCredit', 'profile'] }, wake] },
  { name: 'requests around a repeated command of another device share one number', frames: [
    { work: ['badPaymentAndCredit', 'badApprove', 'badPaymentAndCredit', 'sourceCredit'] }, wake,
  ] },
  { name: 'a dispute frees the place of a settlement that only waits', frames: [
    { work: ['sourceCredit'] }, { work: ['propose'] }, { work: ['dispute', 'propose'] }, wake,
  ] },
  { name: 'a dispute frees the place of a settlement asked for in the same command', frames: [{ work: ['sourceCredit'] }, { work: ['propose', 'dispute', 'propose'] }, wake] },
  { name: 'a dispute keeps the place of a settlement that was sent', frames: [{ work: ['propose'] }, { work: ['dispute', 'propose'] }, wake] },
  { name: 'a payment waits for the ACK that frees its funds', frames: [{ work: ['propose'] }, { work: ['pays 10%', 'profile'] }, { work: ['reply'] }, { work: ['reply'] }] },
  { name: 'a payment that waited for an ACK is refused when the funds are gone', frames: [{ work: ['pays 60%'] }, { work: ['pays 50%'] }, { work: ['reply'] }, wake] },
  { name: 'a payment waits five seconds for a silent peer', frames: [{ work: ['propose'] }, { work: ['pays 10%'] }, { later: 4_999, ...wake }, { later: 1, ...wake }] },
  { name: 'a payment does not wait beside a credit of its author', frames: [{ work: ['propose'] }, { work: ['pays 10%', 'sourceCredit'] }] },
  { name: 'a payment does not wait beside a dispute of its author', frames: [{ work: ['propose'] }, { work: ['pays 10%', 'dispute'] }, wake] },
  { name: 'only the first of two payments fits beside an open one', frames: [{ work: ['pays 30%'] }, { work: ['pays 60%', 'openStranger', 'pays 20%', 'profile'] }, { work: ['reply'] }, wake] },
  { name: 'a later request of the same owner waits behind the payment', frames: [{ work: ['propose'] }, { work: ['pays 10%', 'openStranger'] }, { work: ['reply'] }, wake] },
  { name: 'a payment without a next hop does not free the one beside it', frames: [{ work: ['propose'] }, { work: ['paysBesideBroken'] }, { work: ['reply'] }, wake] },
  { name: 'a repeated command that comes later joins no request that waits', frames: [
    { work: ['propose'] }, { work: ['pays 10%', 'profile'] }, { work: ['otherDevice', 'profile'] }, { work: ['otherDevice', 'profile'] }, { work: ['reply'] }, { work: ['reply'] }, wake,
  ] },
  { name: 'a repeat of a request that waits parts no later requests', frames: [
    { work: ['propose'] }, { work: ['pays 10%'] }, { work: ['profile', 'otherDevice', 'profile'] }, { work: ['reply'] }, { work: ['reply'] }, wake,
  ] },
  // The opening takes a number like every other request.
  { name: 'a repeat of a request behind an opening that waits parts no later requests', frames: [
    { work: ['propose'] }, { work: ['pays 10%', 'openStranger', 'hubPay'] }, { work: ['profile', 'otherDeviceTwoAhead', 'profile'] }, { work: ['reply'] }, { work: ['reply'] }, wake,
  ] },
  { name: 'payments behind a dispute fail and leave it in place', frames: [{ work: ['userPay'] }, { work: ['reply'] }, { work: ['dispute', 'pays 60%', 'pays 60%'] }, wake] },
  { name: 'payments on both sides of a dispute fail and leave it in place', frames: [{ work: ['userPay'] }, { work: ['reply'] }, { work: ['pays 60%', 'dispute', 'pays 60%'] }, wake] },
  { name: 'a payment for the disputed Account fails, the one for another Account of the same command leaves', throughSource: 'open', frames: [
    { work: ['userPay'] }, { work: ['reply'] }, { work: ['pays 60%', 'dispute', 'paysTargetUser'] }, wake,
  ] },
  { name: 'a payment that waits in the Account fails when a dispute freezes it', frames: [{ work: ['userPay'] }, { work: ['pays 10%'] }, { work: ['dispute'] }, wake] },
  { name: 'a payment that waits in the Account fails when a broken frame freezes it', frames: [{ work: ['userPay'] }, { work: ['hubPay'] }, { work: ['reply', 'pay with noTime'] }, wake] },
  { name: 'a lock behind a dispute fails and leaves it in place', frames: [{ work: ['userPay'] }, { work: ['reply'] }, { work: ['dispute', 'locks'] }, wake] },
  { name: 'a lock before a dispute of its command fails', frames: [{ work: ['userPay'] }, { work: ['reply'] }, { work: ['locks', 'dispute'] }, wake] },
  { name: 'a lock that waits in the Account fails when a dispute freezes it', frames: [{ work: ['userPay'] }, { work: ['locks'] }, { work: ['dispute'] }, wake] },
  { name: 'a forwarded lock that waits in the Account goes back to its payer when a dispute freezes it', throughSource: 'open', frames: [
    { work: ['paysTargetUser'] }, { work: ['targetReply'] }, { work: ['paysTargetUser'] }, { work: ['userPayThrough'] }, { work: ['disputeTargetUser'] }, wake,
  ] },
  { name: 'a lock for an Account that this frame froze goes back to its payer', throughSource: 'open', frames: [
    { work: ['paysTargetUser'] }, { work: ['targetReply'] }, { work: ['disputeTargetUser', 'userPayThrough'] }, wake,
  ] },
  // The freeze takes the waiting settlement out of the queue, and the start the sent one too, so later work of the frame finds no settlement.
  { name: 'a bad frame frees the place of a settlement that waits', frames: [{ work: ['userPay'] }, { work: ['propose'] }, { work: ['reply', 'propose', 'pay with freeForward'] }, wake] },
  { name: 'a bad frame behind another one of ours frees the place of a settlement', frames: [
    { work: ['userPay'] }, { work: ['reply'] }, { work: ['sourceCredit'] }, { work: ['propose'] }, { work: ['reply', 'signedBadRoot', 'proposeAndSubmit'] }, wake,
  ] },
  { name: 'the submission of a settlement that waits ends with a bad frame', frames: [
    { work: ['userPay'] }, { work: ['reply'] }, { work: ['sourceCredit'] }, { work: ['proposeAndSubmit'] }, { work: ['reply', 'signedBadRoot', 'propose'] }, wake,
  ] },
  { name: 'the submission of a settlement that was sent ends with the start of a dispute', frames: [
    { work: ['userPay'] }, { work: ['reply'] }, { work: ['proposeAndSubmit'] }, { work: ['dispute'] }, { work: ['dispute'], later: 5_000 }, wake,
  ] },
  { name: 'orders on both sides of a dispute leave it in place', frames: [{ work: ['userPay'] }, { work: ['reply'] }, { work: ['order', 'dispute', 'order'] }, wake] },
  { name: 'an order that waits in the Account goes when a dispute freezes it', frames: [{ work: ['userPay'] }, { work: ['order'] }, { work: ['dispute'] }, wake] },
  { name: 'an answer after the start of its dispute names no work', frames: [{ work: ['userPay'] }, { work: ['dispute'] }, { work: ['wake'], later: 5_000 }, { work: ['dispute', 'reply'] }, wake] },
  { name: 'an opening before a repeated command stays alone', frames: [{ work: ['otherDevice', 'openStranger', 'otherDevice', 'profile'] }, wake] },
  { name: 'an opening after a repeated command stays alone', frames: [{ work: ['otherDevice', 'profile', 'otherDevice', 'openStranger'] }, wake] },
  { name: 'a payment inside a decided proposal waits too', frames: [{ work: ['propose'] }, { work: ['proposesToPay'] }, { work: ['reply'] }, wake] },
  { name: 'a dispute refuses both inputs of its Account behind it in one attempt, not the one of another Account', throughSource: 'open', frames: [
    { work: ['userPayThrough'] }, { work: ['sourceCredit'] }, { work: ['dispute', 'reply', 'userCredit', 'targetReply'] }, wake,
  ] },
  { name: 'a refused opening takes no dispute along', frames: [{ work: ['dispute', 'openStranger'] }, wake] },
  { name: 'work for an Account that prepares its dispute is dropped', frames: [
    { work: ['userCredit', 'dispute'] }, { work: ['sourceCredit'] }, { work: ['hubPay'] }, wake,
  ] },
  { name: 'a dispute empties the queue of its Account for the work before and after it in the frame', frames: [
    { work: ['userCredit'] }, { work: ['sourceCredit', 'dispute', 'sourceCredit', 'hubPay'] }, wake,
  ] },
  { name: 'a signed settlement beats an ordinary frame of the same height', rightHub: true, frames: [
    { work: ['propose'] }, { work: ['reply'] }, { work: ['sourceCredit'] }, { work: ['userApprove'] }, { work: ['reply'] }, { work: ['resend'] }, { work: ['reply'] }, wake,
  ] },
  { name: 'two signatures of one settlement meet at the same height', rightHub: true, frames: [
    { work: ['propose'] }, { work: ['reply'] }, { work: ['approve'] }, { work: ['userApprove'] }, { work: ['reply'] }, { work: ['reply'] }, wake,
  ] },
  { name: 'an approval waits for a proposal in flight', frames: [{ work: ['propose'] }, { work: ['reply'] }, { work: ['sourceCredit'] }, { work: ['approve'] }, { work: ['reply'] }] },
];

const signedPage = [{ work: ['sourceCredit'] }, { work: ['reply'] }] as const;
const oneMsLater = { work: ['wake'], later: 1 } as const;
/** The target user holds a signed page of its Account at the source Hub, so that Account can be disputed. */
const signedPageOfRecipient = [{ work: ['paysTargetUser'] }, { work: ['targetReply'] }] as const;

/** A dispute that the Hub starts itself is asked for once. Nothing beside it may take it down. */
const OWN_DISPUTES: readonly Case[] = [
  ...([
    ['alone', ['user'], []],
    ['beside a refused payment', ['user'], ['refusedPay']],
    ['beside one of an Account without a signed page', ['user', 'targetUser'], [], 'open'],
    ['behind one of an Account without a signed page', ['targetUser', 'user'], [], 'open'],
    ['behind one of an Account without a signed page and beside a refused payment', ['targetUser', 'user'], ['refusedPay'], 'open'],
    ['beside one of an Account in dispute', ['user', 'targetUser'], [], 'closed'],
    ['behind one of an Account in dispute', ['targetUser', 'user'], [], 'closed'],
    ['beside one of an Account that is gone', ['user', 'stranger'], []],
    ['behind one of an Account that is gone', ['stranger', 'user'], []],
  ] as const).map(([where, refresh, work, throughSource]): Case => ({
    name: `a deadline starts its dispute ${where}`, refresh, ...(throughSource ? { throughSource } : {}), frames: [...signedPage, { later: 5_000, work }, oneMsLater],
  })),
  { name: 'a deadline starts its dispute before a refused payment', refresh: ['user'], frames: [...signedPage, { later: 5_000, work: [] }, { work: ['refusedPay'] }, oneMsLater] },
  { name: 'two deadlines start both disputes', refresh: ['user', 'targetUser'], throughSource: 'open', frames: [...signedPage, ...signedPageOfRecipient, { later: 5_000, work: [] }, oneMsLater] },
  ...([undefined, true] as const).flatMap(certified => (['credit', 'refusedPayTarget', 'refusedPay'] as const).flatMap((other): Case[] => {
    const seen = certified ? { scans: { source: 'base', target: 'base' } } as const : {};
    const opened = [{ ...seen, work: ['open'] }, { ...seen, work: ['pairReply'] }, { ...seen, work: ['pairReply'] }] as const;
    const row = (when: string, frames: readonly Frame[]): Case => ({
      name: `a dispute on chain starts the one of the other leg, ${other} ${when}${certified ? ', certified Hubs' : ''}`, ...(certified ? { certified } : {}), frames: [...opened, ...frames, oneMsLater],
    });
    const started = { source: 'started' } as const;
    return [
      row('one frame before', [{ work: [other] }, { scans: started, work: ['profile'] }]),
      row('in front', [{ scans: started, work: [other, 'profile'] }]),
      row('behind', [{ scans: started, work: ['profile', other] }]),
    ];
  })),
];

/** The Hub must not pay a lock that it gave back, and must not give back one that the next hop holds signed. */
const LOCKS_BESIDE_DISPUTES: readonly Case[] = [
  { name: 'a forward of the frame that then prepares the dispute of its next hop goes back', throughSource: 'open', frames: [...signedPageOfRecipient, { work: ['userPayThrough', 'disputeTargetUser'] }, { work: ['reply'] }, oneMsLater] },
  { name: 'a lock behind the dispute of its next hop goes back', throughSource: 'open', frames: [...signedPageOfRecipient, { work: ['disputeTargetUser', 'userPayThrough'] }, { work: ['reply'] }, oneMsLater] },
  { name: 'a lock beside the due dispute of its next hop goes back', throughSource: 'open', refresh: ['targetUser'], frames: [...signedPageOfRecipient, { later: 5_000, work: ['userPayThrough'] }, { work: ['reply'] }, oneMsLater] },
  { name: 'a forward behind an unanswered frame goes back when a dispute follows', throughSource: 'open', frames: [
    ...signedPageOfRecipient, { work: ['paysTargetUser'] }, { work: ['userPayThrough', 'disputeTargetUser'] }, { work: ['reply'] }, oneMsLater,
  ] },
  { name: 'an own lock in front of a dispute of its command fails', frames: [...signedPage, { work: ['locks', 'dispute'] }, oneMsLater] },
  { name: 'an own lock behind a dispute of its command fails', frames: [...signedPage, { work: ['dispute', 'locks'] }, oneMsLater] },
  { name: 'a sent forward stays with its payer when a dispute follows', throughSource: 'open', frames: [...signedPageOfRecipient, { work: ['userPayThrough'] }, { work: ['disputeTargetUser'] }, { work: ['reply'] }, oneMsLater] },
  { name: 'a forward goes back when other work stands before the dispute', throughSource: 'open', frames: [...signedPageOfRecipient, { work: ['userPayThrough', 'profile', 'disputeTargetUser', 'profile'] }, { work: ['reply'] }, oneMsLater] },
  { name: 'an own lock that was rolled back is in doubt, the new one beside it fails', rightHub: true, frames: [...signedPage, { work: ['locks'] }, { work: ['userPay', 'locks', 'dispute'] }, oneMsLater] },
  { name: 'an own lock that was rolled back is in doubt when a dispute follows', rightHub: true, frames: [...signedPage, { work: ['locks'] }, { work: ['userPay', 'dispute'] }, oneMsLater] },
  { name: 'a forward that was rolled back stays with its payer when a dispute follows', rightHub: true, throughSource: 'open', frames: [
    ...signedPageOfRecipient, { work: ['userPayThrough'] }, { work: ['targetUserCredit', 'disputeTargetUser'] }, { work: ['reply'] }, oneMsLater,
  ] },
  { name: 'a forward that was rolled back and sent again stays with its payer', rightHub: true, throughSource: 'open', frames: [
    ...signedPageOfRecipient, { work: ['userPayThrough'] }, { work: ['targetUserCredit'] }, { work: ['disputeTargetUser'] }, { work: ['reply'] }, oneMsLater,
  ] },
  { name: 'a forward beside a rolled back payment goes back, because it never left', rightHub: true, throughSource: 'open', frames: [
    ...signedPageOfRecipient, { work: ['paysTargetUser'] }, { work: ['targetUserCredit', 'userPayThrough', 'disputeTargetUser'] }, { work: ['reply'] }, oneMsLater,
  ] },
];

/** What a peer can send wrongly. */
const PEER_INPUTS: readonly Case[] = [
  { name: 'a frame that its Hub refuses beforehand is dropped from an Account that froze earlier', frames: [
    { work: ['sourceCredit'] }, { work: ['reply'] }, { work: ['propose'] }, { work: ['dispute', 'forgedSavings'] }, wake,
  ] },
  { name: 'a frame that its Hub refuses beforehand is dropped from an Account that is frozen', frames: [
    { work: ['sourceCredit'] }, { work: ['reply'] }, { work: ['dispute'] }, { work: ['forgedSavings'] },
  ] },
  { name: 'a frame that its Hub refuses beforehand is refused beside honest work', frames: [{ work: ['forgedSavings', 'sourceCredit'] }] },
  { name: 'a forged payment frame is refused beside honest work', frames: [{ work: ['forgedLock', 'sourceCredit'] }, { work: ['reply'] }] },
  { name: 'nine forged frames of one peer leave in one flush', frames: [{ work: ['forgedNine'] }, wake] },
  { name: 'an ACK and the next frame before forged ones', frames: [{ work: ['sourceCredit'] }, { work: ['reply', 'userCredit', 'forgedLater'] }] },
  { name: 'an ACK and the next frame after forged ones', frames: [{ work: ['sourceCredit'] }, { work: ['forgedBurst', 'forgedRivals', 'reply', 'userCredit'] }] },
  { name: 'forged frames between an ACK and the next frame', frames: [{ work: ['sourceCredit'] }, { work: ['reply', 'forgedRivals', 'forgedLater', 'userCredit'] }] },
  { name: 'a cancel that must wait for the recipient, beside a forged payment', throughSource: 'open', frames: [{ work: ['userPayThrough'] }, { work: ['forgedCancelAndPayment', 'sourceCredit'] }] },
  { name: 'a burst of forged frames is refused beside honest work', frames: [{ work: ['forgedBurst', 'sourceCredit'] }, { work: ['reply'] }] },
  { name: 'two contradictory payment frames are refused beside honest work', frames: [{ work: ['contradictoryLocks', 'sourceCredit'] }, { work: ['reply'] }] },
  { name: 'a refused frame without a payment leaves the record of one with a payment alone', frames: [{ work: ['forgedLockAndPayment'] }, { work: ['sourceCredit'] }] },
  { name: 'a signed payment that cannot start leaves before a forged frame', frames: [{ work: ['badPaymentAndCredit', 'forgedSavings'] }, { work: ['sourceCredit'] }] },
  { name: 'forged frames leave before a command with a used number', frames: [{ work: ['oldAck', 'badPaymentAndCredit', 'copiedAck', 'forgedLockAndPayment'] }, { work: ['sourceCredit'] }] },
  FROZEN_BURST,
  { name: 'forged frames leave before the frames of an Account that froze', frames: [
    { work: ['sourceCredit'] }, { work: ['reply'] }, { work: ['sourceCredit'] }, { work: ['reply'] },
    { work: ['dispute', 'oldFrames', 'forgedRivals', 'forgedLock', 'profile'] }, wake,
  ] },
  { name: 'old frames of an Account that is frozen stay in the frame', frames: [
    { work: ['sourceCredit'] }, { work: ['reply'] }, { work: ['sourceCredit'] }, { work: ['reply'] }, { work: ['dispute'] }, { work: ['oldFrames', 'profile'] },
  ] },
  { name: 'payments with impossible terms are refused beside honest work', frames: [{ work: ['impossibleLocks', 'contradictoryLocks', 'sourceCredit'] }, { work: ['reply'] }] },
  { name: 'contradicting payments copy the hashlock of an honest one', frames: [{ work: ['copiedHashlock', 'userPay'] }] },
  { name: 'forged frames leave before a command that fails', frames: [{ work: ['badApprove', 'forgedLock', 'forgedNine'] }, wake] },
  { name: 'an ACK stays when the frame beside it is forged', frames: [{ work: ['sourceCredit'] }, { work: ['replyWithForged', 'forgedRivals'] }] },
  LOST_ACK,
  { name: 'payments whose layer does not open are refused beside honest work', frames: [{ work: ['sealedLocks', 'sourceCredit'] }, { work: ['reply'] }] },
  ...LAYER_NAMES.map((name): Case => ({ name: `a signed payment with ${name} inside, beside honest work`, frames: [{ work: ['profile', `pay with ${name}`] }, wake] })),
  { name: 'a dispute signature comes before and after the frame it belongs to', frames: [{ work: ['sourceCredit'] }, { work: ['copiedSeal', 'forgedNine'] }, wake] },
  { name: 'an ACK of an old height does nothing', frames: [
    { work: ['sourceCredit'] }, { work: ['reply'] }, { work: ['sourceCredit'] }, { work: ['reply'] }, { work: ['sourceCredit'] }, { work: ['reply'] },
    { work: ['oldAck', 'sourceCredit'] }, { work: ['oldAck', 'reply'] },
  ] },
  { name: 'an ACK of a frame that nobody sent takes the frame beside it along', frames: [
    { work: ['sourceCredit'] }, { work: ['futureAck', 'copiedAck', 'profile'] }, { work: ['wrongAckHeight', 'profile'] }, { work: ['futureAck', 'reply'] },
  ] },
  { name: 'payments of a frozen Account stand in the context in the order of their keys', frames: [
    { work: ['userCredit'] }, { work: ['dispute'] }, { work: ['sealedLocks', 'profile'] },
  ] },
  { name: 'a signed frame freezes its Account before the later ones', frames: [
    { work: ['sourceCredit'] }, { work: ['reply'] }, { work: ['signedBadRoot', 'forgedSavings', 'forgedNine', 'oldFrames', 'profile'] }, { work: ['forgedNine'] },
  ] },
  { name: 'work for an Account whose dispute started is dropped', frames: [
    { work: ['sourceCredit'] }, { work: ['reply'] }, { work: ['signedBadRoot'] }, { work: ['sourceCredit'] }, { work: ['hubPay', 'profile'] }, wake,
  ] },
  ...(['userApproveBelow', 'userApproveAbove'] as const).map((approval): Case => ({
    name: `a settlement with a wrong number does not beat a frame of the same height: ${approval}`, rightHub: true, frames: [
      { work: ['propose'] }, { work: ['reply'] }, { work: ['sourceCredit'] }, { work: [approval] }, { work: ['resend'] }, wake,
    ],
  })),
];

const word = (text: string): string => hexlify(toUtf8Bytes(text.padEnd(32, '.')));

const PAYMENT_SECRET = word('payment');

const certify = (state: EntityState, height: number): void => {
  const jurisdictionRef = getJEventJurisdictionRef(state.config.jurisdiction);
  state.lastFinalizedJHeight = height;
  state.jHistoryFinality = {
    jurisdictionRef, baseHeight: 0, finalizedThroughHeight: height, tipBlockHash: word(`block-${height}`), eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
    proposerSignerId: state.config.validators[0]!, proposerSignature: `0x${'00'.repeat(65)}`, entityHeight: 0,
  };
};

const lock = (index: number) => ({
  lockId: word(`lock-${index}`), hashlock: word(`lock-${index}`), tokenId: 1, amount: 1n, timelock: BigInt(TIMESTAMP + 1_000_000), revealBeforeHeight: 1_000,
});
const fillLockTable = (account: AccountReplica): void => {
  account.state.locks = PersistentAccountStateMap.fromEntries('locks', Array.from({ length: LIMITS.MAX_ACCOUNT_HTLC_LOCKS }, (_, index) => [
    lock(index).lockId, { ...lock(index), senderIsLeft: true, createdHeight: 0, createdTimestamp: TIMESTAMP },
  ]));
};

const shapeHubs = (row: Case) => (source: EntityState, target: EntityState): void => {
  for (const state of [source, target]) {
    // As an import leaves them: one Hub may stay without a frame.
    state.crontabState = initCrontab();
    delete state.prevFrameHash;
    if (row.certified) certify(state, (state === target && row.targetHeight) || 1);
  }
  if (!row.strangerTarget && !row.frames.some(frame => frame.work.includes('open'))) source.crossJurisdictionSwaps = new Map();
  for (const [orderId, { routeHash: _replaced, ...route }] of row.strangerTarget ? [...source.crossJurisdictionSwaps!] : []) {
    source.crossJurisdictionSwaps!.set(orderId, withCanonicalCrossJurisdictionRouteHash({
      ...route, target: { ...route.target, counterpartyEntityId: word('stranger') },
    }));
  }
  for (const [index, peer] of (row.refresh ?? []).entries()) {
    const accountId = peer === 'stranger' ? word('stranger') : [...(peer === 'user' ? source : target).accounts.keys()][0]!;
    scheduleHook(source.crontabState, {
      id: `counterparty-board-refresh:${accountId}`, type: 'counterparty_board_hanko_refresh_deadline', triggerAt: TIMESTAMP + 4_000 + index, data: { accountId, boardEpoch: 1 },
    });
  }
  if (row.throughSource) {
    const recipient = [...target.accounts.keys()][0]!;
    const account = makeAccount(source.entityId, recipient, source.config.jurisdiction);
    account.proofHeader.nextProofNonce = 1;
    if (row.throughSource === 'closed') account.status = 'disputed';
    if (row.throughSource === 'without the token') account.state.deltas = PersistentAccountStateMap.empty('deltas');
    openWritableEntityAccounts(source).set(recipient, account);
  }
  if (!row.payment) return;
  const [peer] = [...source.accounts.keys()];
  const account = getTestAccountForWrite(source, peer!);
  if (row.payment === 'locks-full') {
    fillLockTable(account);
    account.mempool.push({ type: 'htlc_lock', data: lock(LIMITS.MAX_ACCOUNT_HTLC_LOCKS) });
    return;
  }
  const payment: AccountTx = { type: 'direct_payment', data: {
    tokenId: 1, amount: row.payment === 'fits' ? 5n : UNPAYABLE, route: [peer!], deliveryMode: 'direct', fromEntityId: source.entityId, toEntityId: peer!,
  } };
  account.mempool.push(payment);
};

export const hubState = (hub: FixtureRuntime, entityId: string): EntityState =>
  [...hub.env.state.eReplicas.values()].find(replica => replica.entityId === entityId)!.state;

const disputeStarted = (hub: FixtureRuntime, state: EntityState): Extract<JurisdictionEvent, { type: 'DisputeStarted' }>['data'] => {
  const [peer, account] = [...state.accounts][0]!;
  const proof = buildAccountProofBody(account, requireAccountClauseEvaluatorAddress(hub.env.state, account.state));
  return {
    sender: peer, counterentity: state.entityId, proposerIsLeft: peer < state.entityId, watchSeed: account.state.watchSeed,
    nonce: String(account.counterpartyDisputeProofNonce ?? account.proofHeader.nextProofNonce),
    proofbodyHash: proof.proofBodyHash, initialProofbody: proof.proofBodyStruct,
    starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: `0x${'00'.repeat(32)}`,
    disputeStartTimestamp: 1_700_000_000, leftResponseSeconds: 10, rightResponseSeconds: 10, disputeTimeout: 1_700_000_020,
  };
};

const observe = (hub: FixtureRuntime, side: Hub, scan: Scan): RuntimeTx => {
  const [entityId, signerId] = side === 'source' ? [hub.sourceEntityId, hub.sourceSignerId] : [hub.targetEntityId, hub.targetSignerId];
  const state = hubState(hub, entityId);
  const jurisdictionRef = getJEventJurisdictionRef(state.config.jurisdiction);
  const base = state.lastFinalizedJHeight;
  const jHeight = scan === 'base' ? base : base + 1;
  const jBlockHash = word(`block-${jHeight}`);
  const events: JurisdictionEvent[] = scan === 'base' || scan === 'header' ? [] : [{
    blockNumber: jHeight, blockHash: jBlockHash, transactionHash: word(`tx-${jHeight}`), logIndex: 0,
    ...(scan === 'reveal'
      ? { type: 'SecretRevealed', data: { hashlock: hashHtlcSecret(PAYMENT_SECRET), revealer: entityId, secret: PAYMENT_SECRET } }
      : scan === 'mined'
      ? { type: 'HankoBatchProcessed', data: { entityId, batchHash: state.jBatchState!.supersededBatches![0]!.batchHash, nonce: 1 } }
      : scan === 'started' ? { type: 'DisputeStarted', data: disputeStarted(hub, state) }
      : { type: 'ReserveUpdated', data: { entity: entityId, tokenId: 1, newBalance: '10' } }),
  }];
  return markLocalJAuthorityRuntimeTx({ type: 'observeJRange', data: {
    entityId, signerId, jurisdictionRef, scannedThroughHeight: jHeight, tipBlockHash: jBlockHash,
    headers: [{ jHeight, jBlockHash }],
    blocks: events.length > 0 ? [{ jurisdictionRef, jHeight, jBlockHash, eventsHash: canonicalJurisdictionEventsHash(events), events }] : [],
  } });
};

/** The payer knows the certified profiles on its route. */
const announceRoute = async (user: FixtureRuntime, route: ReadonlyArray<readonly [FixtureRuntime, string, Partial<EntityState>?]>): Promise<void> => {
  for (const [{ env }, entityId, seenAs] of route) {
    const replica = [...env.state.eReplicas.values()].find(candidate => candidate.entityId === entityId)!;
    const { signerId } = replica;
    const state = { ...replica.state, ...seenAs };
    const accounts = new Map([...state.accounts].map(([id, account]) => [id, { ...account, publicPinned: true }]));
    const profile = buildLocalEntityProfile(env, { ...state, accounts, profile: { ...state.profile, name: 'route' } });
    const digest = computeProfileHash(profile);
    profile.metadata.profileHanko = await buildQuorumHanko(env, entityId, digest, [{ signerId, signature: signAccountFrame(env, signerId, digest) }], state.config);
    user.env.gossip.announce(await signProfileRuntimeRoute(env, profile, signerId));
  }
  for (const [{ env }] of route) env.infrastructure!.observeOnlineEntityIds = ids => new Set(ids);
};

/** Account frames of a peer that no Account accepts: the Hub prepares their payments before it verifies them. */
export const forgedInput = (hub: FixtureRuntime, peer: string, ...frames: AccountTx[]): RoutedEntityInput => {
  const { currentFrame, state } = hubState(hub, hub.sourceEntityId).accounts.get(peer)!;
  hub.env.infrastructure!.observeOnlineEntityIds = ids => new Set(ids);
  return { entityId: hub.sourceEntityId, signerId: hub.sourceSignerId, entityTxs: frames.map(tx => ({ type: 'accountInput', data: {
    kind: 'ack_frame', fromEntityId: peer, toEntityId: hub.sourceEntityId, domain: state.domain, disputeConfig: state.disputeConfig,
    proposal: { frameHanko: word('forged'), frame: {
      height: currentFrame.height + 1, timestamp: TIMESTAMP, jHeight: 0, accountTxs: [tx],
      prevFrameHash: currentFrame.stateHash || 'genesis', accountStateRoot: word('forged-root'), stateHash: word('forged-hash'),
    } },
  } })) };
};
/** Every way to be refused without a valid signature: a wrong height, a forged frame, contradicting locks and an unknown sender. */
export const forgedBurst = (hub: FixtureRuntime, peer: string, size: number, strangers: readonly string[] = []): RoutedEntityInput => {
  const forged = forgedInput(hub, peer, ...Array.from({ length: size }, (_, index): AccountTx => index % 4 === 0
    ? forgedLock(BigInt(index + 1))
    : { type: 'direct_payment', data: {
      tokenId: 1, amount: BigInt(index + 1), route: [peer, hub.sourceEntityId], fromEntityId: peer, toEntityId: hub.sourceEntityId, deliveryMode: 'direct',
    } }));
  for (const [index, tx] of forged.entityTxs!.entries()) {
    if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') throw new Error('FORGED_FRAME_KIND');
    if (index % 4 === 1 || index % 4 === 2) {
      tx.data.proposal.frame.height += index;
      tx.data.proposal.frame.prevFrameHash = word('forged-parent');
    }
    if (index % 4 === 2) tx.data.fromEntityId = strangers[index % strangers.length] ?? peer;
  }
  return forged;
};
const forgedLock = (amount: bigint) => ({ type: 'htlc_lock' as const, data: {
  lockId: word('forged-lock'), hashlock: word('forged-lock'), tokenId: 1, amount, timelock: BigInt(TIMESTAMP + 100_000), revealBeforeHeight: 100,
  envelope: { version: 'xln:htlc-opaque:aes-gcm' as const, ciphertext: 'A'.repeat(64) },
} });

const buildWork = (hub: FixtureRuntime, user: FixtureRuntime, targetUser: string) => {
  let locks = 0;
  const source = () => hubState(hub, hub.sourceEntityId);
  const [sourceUser] = [...source().accounts.keys()] as [string];
  const userSigner = [...user.env.state.eReplicas.values()].find(replica => replica.entityId === sourceUser)!.signerId;
  const workspaceHash = () => source().accounts.get(sourceUser)!.state.settlementWorkspace!.workspaceHash;
  const credit = (counterpartyEntityId: string): EntityTx => ({ type: 'extendCredit', data: { counterpartyEntityId, tokenId: 1, amount: 7n } });
  const funds = deriveDelta(source().accounts.get(sourceUser)!.state.deltas.get(1)!, hub.sourceEntityId < sourceUser).outCapacity;
  const sends = (amount: bigint): EntityTx => ({ type: 'directPayment', data: {
    targetEntityId: sourceUser, tokenId: 1, amount, route: [hub.sourceEntityId, sourceUser], deliveryMode: 'direct',
  } });
  const transfer = (amount: bigint): EntityTx => ({ type: 'r2r', data: { toEntityId: sourceUser, tokenId: 1, amount } });
  const approve = (counterpartyEntityId: string): EntityTx => ({ type: 'settle_approve', data: { counterpartyEntityId, workspaceHash: workspaceHash() } });
  // Only a page that the peer has signed can be disputed. The cooldown keeps the start itself out of these frames.
  const dispute = (counterpartyEntityId: string): EntityTx => ({ type: 'prepareDispute', data: { counterpartyEntityId, minCooldownMs: 1_000 } });
  const forgedPayment = (amount: bigint): AccountTx => ({ type: 'direct_payment', data: {
    tokenId: 1, amount, route: [sourceUser, hub.sourceEntityId], fromEntityId: sourceUser, toEntityId: hub.sourceEntityId, deliveryMode: 'direct',
  } });
  const sourceHub = (...entityTxs: EntityTx[]): RoutedEntityInput[] => [{ entityId: hub.sourceEntityId, signerId: hub.sourceSignerId, entityTxs }];
  const fromUser = async (entityInputs: RoutedEntityInput[]): Promise<RoutedEntityInput[]> =>
    withSourceFrame((await applyRuntimeInput(user.env, { runtimeTxs: [], entityInputs })).entityOutbox.filter(output => !isTriggerOnlyOutput(output)), user.env, hub.env);
  const toUser = (outputs: readonly RoutedEntityInput[]) => withSourceFrame(outputs, hub.env, user.env);
  const pay = async (): Promise<RoutedEntityInput[]> => {
    await announceRoute(user, [[user, sourceUser], [hub, hub.sourceEntityId]]);
    return fromUser([{ entityId: sourceUser, signerId: userSigner, entityTxs: [withDeterministicHtlcTestSecret({ type: 'htlcPayment', data: {
      targetEntityId: hub.sourceEntityId, tokenId: 1, amount: 5n, maxSenderDebit: 5n, route: [sourceUser, hub.sourceEntityId], deliveryMode: 'instant',
    } }, PAYMENT_SECRET)] }]);
  };
  // The target user as somebody with an Account on the source chain too.
  const stranger = () => [user, targetUser, {
    config: { ...hubState(user, targetUser).config, jurisdiction: source().config.jurisdiction! },
    accounts: new Map([[hub.sourceEntityId, makeAccount(targetUser, hub.sourceEntityId, source().config.jurisdiction)]]),
  }] as const;
  return async (kind: Work, sentTo: (entityId: string) => readonly RoutedEntityInput[]): Promise<RoutedEntityInput[]> => {
    if (kind.startsWith('pays ')) return sourceHub(sends(funds * BigInt(parseInt(kind.slice('pays '.length), 10)) / 100n));
    if (kind.startsWith('pay with ')) return signAgain(user, hubState(user, sourceUser), await pay(), frame => {
      for (const tx of frame.accountTxs) {
        if (tx.type === 'htlc_lock') tx.data.envelope = sealFor(source(), sourceUser, tx.data, PAYMENT_SECRET, kind.slice('pay with '.length));
      }
    });
    switch (kind) {
      case 'open': return [materializeInput(hub, [...source().crossJurisdictionSwaps!.values()]
        .map(intent => buildPreparedCrossJurisdictionRoute(intent, { runtimeSeed: SEED, now: TIMESTAMP })))];
      case 'credit': return [{ entityId: hub.targetEntityId, signerId: hub.targetSignerId, entityTxs: [credit(targetUser)] }];
      case 'wake': return sourceHub();
      case 'refusedPay': return sourceHub(sends(UNPAYABLE), credit(sourceUser));
      case 'refusedPayTarget': return [{ entityId: hub.targetEntityId, signerId: hub.targetSignerId, entityTxs: [{ type: 'directPayment', data: {
        targetEntityId: targetUser, tokenId: 1, amount: UNPAYABLE, route: [hub.targetEntityId, targetUser], deliveryMode: 'direct',
      } }, credit(targetUser)] }];
      case 'targetUserCredit': {
        const { signerId } = [...user.env.state.eReplicas.values()].find(replica => replica.entityId === targetUser)!;
        return fromUser([{ entityId: targetUser, signerId, entityTxs: [{ type: 'extendCredit', data: { counterpartyEntityId: hub.sourceEntityId, tokenId: 1, amount: 10n ** 20n } }] }]);
      }
      case 'sourceCredit': return sourceHub(credit(sourceUser));
      case 'transfer': return sourceHub(transfer(2n));
      case 'broadcast': return sourceHub({ type: 'j_broadcast', data: {} });
      // The second batch takes the nonce of the first and pays the first transfer too.
      case 'abortForTwoTransfers': return sourceHub({ type: 'j_abort_sent_batch', data: { requeueToCurrent: false } }, transfer(2n), transfer(3n));
      case 'propose':
      case 'proposeAndSubmit': return sourceHub({ type: 'settle_propose', data: {
        counterpartyEntityId: sourceUser, executorIsLeft: hub.sourceEntityId < sourceUser, memo: 'j-range',
        ops: [{ type: 'forgive', leftIsDebtor: true, tokenId: 1, debtIndex: 0, createdSeq: 1n }],
        ...(kind === 'proposeAndSubmit' ? { continuation: { actions: [], broadcast: false } } : {}),
      } });
      case 'openBook':
        for (const replica of hub.env.state.jReplicas.values()) replica.tokenRegistry = BOOK_TOKENS;
        return sourceHub({ type: 'initOrderbookExt', data: {
        name: 'source', spreadDistribution: { makerBps: 0, takerBps: 10_000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
        referenceTokenId: 1, usdQuoteAuthorityEntityId: hub.sourceEntityId, minTradeSize: 1n,
      } });
      case 'userOffer': return fromUser([{ entityId: sourceUser, signerId: userSigner, entityTxs: [
        { type: 'extendCredit', data: { counterpartyEntityId: hub.sourceEntityId, tokenId: 2, amount: 10n ** 18n } },
        { type: 'placeSwapOffer', data: { counterpartyEntityId: hub.sourceEntityId, offerId: 'resting', giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 2_500n * 10n ** 6n,
        wantTokenId: 2, wantTokenDecimals: 18, wantAmount: 10n ** 18n, maxFee: 0n, minNetReceive: 10n ** 18n } },
      ] }]);
      case 'userApproveAndCancel': return fromUser([{ entityId: sourceUser, signerId: userSigner, entityTxs: [
        approve(hub.sourceEntityId), { type: 'proposeCancelSwap', data: { counterpartyEntityId: hub.sourceEntityId, offerId: 'resting' } },
      ] }]);
      case 'approve': return sourceHub(approve(sourceUser));
      case 'approveAndCredit': return sourceHub(approve(sourceUser), credit(sourceUser));
      // This Hub has no bank terms, so it refuses the frame before any worker runs it.
      case 'forgedSavings': return [forgedInput(hub, sourceUser, { type: 'lending_fund', data: {
        positionId: 'forged', hubEntityId: hub.sourceEntityId, lenderEntityId: sourceUser, tokenId: 1, amount: 1n, termId: '1d', interestBps: 1,
      } })];
      case 'forgedLock': return [forgedInput(hub, sourceUser, forgedLock(10n))];
      case 'impossibleLocks': return [forgedInput(hub, sourceUser, ...[
        { amount: 0n }, { amount: -1n }, { timelock: 0n }, { timelock: -1n }, { revealBeforeHeight: 0 }, { amount: 0n, timelock: 0n },
      ].map((terms): AccountTx => ({ type: 'htlc_lock', data: { ...forgedLock(10n).data, ...terms } })))];
      // A payer knows the hashlock of its payment, never the hash of the Account frame that will carry it.
      case 'copiedHashlock': return [forgedInput(hub, sourceUser, ...[10n, 11n].map((amount): AccountTx => ({ type: 'htlc_lock', data: {
        ...forgedLock(amount).data, lockId: hashHtlcSecret(PAYMENT_SECRET), hashlock: hashHtlcSecret(PAYMENT_SECRET),
      } })))];
      case 'badApprove': return sourceHub({ type: 'settle_approve', data: { counterpartyEntityId: sourceUser, workspaceHash: word('no-workspace') } });
      // At-least-once transport may bring a committed frame any number of times.
      case 'oldFrames': {
        const old = forgedInput(hub, sourceUser, ...Array.from({ length: 8 }, (_, index) => forgedPayment(BigInt(index + 1))));
        for (const tx of old.entityTxs!) {
          if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') throw new Error('FORGED_FRAME_KIND');
          tx.data.proposal.frame.height = 1;
          tx.data.proposal.frame.prevFrameHash = 'genesis';
        }
        return [old];
      }
      case 'forgedNine': return [forgedInput(hub, sourceUser, ...Array.from({ length: 9 }, (_, index) => forgedPayment(BigInt(index + 1))))];
      // The height of the next honest frame, and one that nobody has reached.
      case 'forgedRivals':
      case 'forgedLater': {
        const forged = forgedInput(hub, sourceUser, ...Array.from({ length: 8 }, (_, index) => forgedPayment(BigInt(index + 1))));
        for (const tx of forged.entityTxs!) {
          if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') throw new Error('FORGED_FRAME_KIND');
          tx.data.proposal.frame.height += kind === 'forgedRivals' ? 1 : 2;
          tx.data.proposal.frame.prevFrameHash = word('forged-parent');
        }
        return [forged];
      }
      // The Hub refuses the cancel before any worker runs it, and the payment after.
      case 'forgedCancelAndPayment': return [forgedInput(hub, sourceUser, { type: 'htlc_resolve', data: {
        lockId: hashHtlcSecret(PAYMENT_SECRET), outcome: 'error', reason: 'timeout',
      } }, forgedPayment(1n))];
      case 'forgedBurst': return [forgedBurst(hub, sourceUser, 40)];
      case 'contradictoryLocks': return [forgedInput(hub, sourceUser, forgedLock(10n), forgedLock(11n))];
      case 'forgedLockAndPayment': return [forgedInput(hub, sourceUser, forgedLock(10n), forgedPayment(1n))];
      case 'badPaymentAndCredit': {
        await announceRoute(hub, [[hub, hub.sourceEntityId], [user, sourceUser]]);
        const sign = (state: EntityState, tx: EntityTx) => prepareLocallyAuthoredEntityTxs(hub.env, state, hub.sourceSignerId, [tx])[0] as Extract<EntityTx, { type: 'entityCommand' }>;
        const payment = sign(source(), { type: 'htlcPayment', data: {
          targetEntityId: sourceUser, tokenId: 1, amount: 5n, maxSenderDebit: 5n, route: [hub.sourceEntityId, sourceUser], deliveryMode: 'instant', hashlock: word('unknown'),
        } });
        return sourceHub(payment, sign(advanceEntityCommandNonce(source(), payment.data), credit(sourceUser)));
      }
      case 'hubPay': return sourceHub(sends(1n));
      // One command: a payment that fits, and one without a next hop whose ceiling is below its amount.
      case 'paysBesideBroken':
        await announceRoute(hub, [[hub, hub.sourceEntityId], [user, sourceUser]]);
        return sourceHub(sends(funds / 10n), { type: 'htlcPayment', data: {
        targetEntityId: sourceUser, tokenId: 1, amount: 5n, maxSenderDebit: 1n, route: [hub.sourceEntityId], deliveryMode: 'instant', hashlock: word('broken'),
      } });
      // The same signer on another device: always the first command that its Entity expects now.
      case 'otherDevice': return sourceHub(...prepareLocallyAuthoredEntityTxs(hub.env, source(), hub.sourceSignerId, [credit(sourceUser)]));
      case 'otherDeviceTwoAhead': {
        let state = source();
        for (let ahead = 0; ahead < 2; ahead += 1) state = advanceEntityCommandNonce(state, prepareLocallyAuthoredEntityTxs(hub.env, state, hub.sourceSignerId, [credit(sourceUser)])[0]!.data as Parameters<typeof advanceEntityCommandNonce>[1]);
        return sourceHub(...prepareLocallyAuthoredEntityTxs(hub.env, state, hub.sourceSignerId, [credit(sourceUser)]));
      }
      case 'locks':
        await announceRoute(hub, [[hub, hub.sourceEntityId], [user, sourceUser]]);
        return sourceHub(withDeterministicHtlcTestSecret({ type: 'htlcPayment', data: {
          targetEntityId: sourceUser, tokenId: 1, amount: 5n, maxSenderDebit: 5n, route: [hub.sourceEntityId, sourceUser], deliveryMode: 'instant',
        } }, word(`lock-${hub.env.state.height}-${locks++}`)));
      case 'order': return sourceHub({ type: 'placeSwapOffer', data: {
        counterpartyEntityId: sourceUser, offerId: `order-${hub.env.state.height}`, giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 2_500n * 10n ** 6n,
        wantTokenId: 2, wantTokenDecimals: 18, wantAmount: 10n ** 18n, maxFee: 0n, minNetReceive: 10n ** 18n,
      } });
      case 'disputeTargetUser': return sourceHub(dispute(targetUser));
      case 'paysTargetUser': return sourceHub({ type: 'directPayment', data: {
        targetEntityId: targetUser, tokenId: 1, amount: 7n, route: [hub.sourceEntityId, targetUser], deliveryMode: 'direct',
      } });
      case 'proposesToPay': return sourceHub(...prepareLocallyAuthoredEntityTxs(hub.env, source(), hub.sourceSignerId, [
        buildCollectiveEntityProposalTx(hub.sourceSignerId, [sends(funds / 10n)]),
      ]));
      case 'dispute': return sourceHub(dispute(sourceUser));
      case 'profile': return sourceHub({ type: 'profile-update', data: { profile: { entityId: hub.sourceEntityId, bio: 'hub' } } });
      case 'resend':
        await announceRoute(hub, [[user, sourceUser]]);
        return createProposeAccountsNowInputs(hub.env, user.env.runtimeId!);
      case 'targetDispute': return [{ entityId: hub.targetEntityId, signerId: hub.targetSignerId, entityTxs: [dispute(targetUser)] }];
      case 'reply': return fromUser(toUser(sentTo(sourceUser)));
      case 'loseReply':
        await fromUser(toUser(sentTo(sourceUser)));
        return [];
      // Somebody without an Account sends its first frames, or the Hub opens the Account in the same flush.
      case 'openStranger':
        await announceRoute(hub, [stranger()]);
        return sourceHub({ type: 'openAccount', data: {
        targetEntityId: targetUser, accountDomain: source().accounts.get(sourceUser)!.state.domain,
        disputeConfig: source().accounts.get(sourceUser)!.state.disputeConfig, watchSeed: word('watch'),
      } });
      case 'strangers': {
        const forged = forgedInput(hub, sourceUser, forgedPayment(1n), forgedLock(3n), forgedPayment(2n));
        for (const tx of forged.entityTxs!) {
          if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') throw new Error('FORGED_FRAME_KIND');
          tx.data.fromEntityId = targetUser;
          tx.data.watchSeed = word('watch');
          tx.data.proposal.frame.height = 1;
          tx.data.proposal.frame.prevFrameHash = 'genesis';
        }
        return [forged];
      }
      // An ACK of a frame that the Hub never sent, alone and beside a forged frame. `oldAck` is of the first frame, `futureAck` of one far ahead.
      case 'oldAck':
      case 'futureAck':
      case 'copiedAck': {
        const [first, second] = forgedInput(hub, sourceUser, forgedPayment(1n), forgedPayment(2n)).entityTxs!;
        if (first?.type !== 'accountInput' || second?.type !== 'accountInput' || first.data.kind !== 'ack_frame') throw new Error('FORGED_FRAME_KIND');
        const ack = { height: kind === 'oldAck' ? 1 : kind === 'futureAck' ? first.data.proposal.frame.height + 5 : Math.max(1, first.data.proposal.frame.height - 1), frameHash: word('never-sent'), frameHanko: word('forged') };
        const { proposal: _dropped, ...alone } = first.data;
        if (kind !== 'futureAck') first.data.proposal.frame.height = ack.height + 1;
        if (kind !== 'futureAck') first.data.proposal.frame.prevFrameHash = ack.frameHash;
        return [{ entityId: hub.sourceEntityId, signerId: hub.sourceSignerId, entityTxs: [
          { ...first, data: { ...alone, kind: 'ack', ack } }, { ...first, data: { ...first.data, ack } },
        ] }];
      }
      case 'replyWithForged': {
        const [reply] = await fromUser(toUser(sentTo(sourceUser)));
        // The Hub sent nothing, so there is no ACK to spoil.
        if (reply?.entityTxs?.[0]?.type !== 'accountInput' || reply.entityTxs[0].data.kind !== 'ack') return reply ? [reply] : [];
        const [ack] = reply!.entityTxs!;
        const [forged] = forgedInput(hub, sourceUser, forgedPayment(1n)).entityTxs!;
        if (ack?.type !== 'accountInput' || forged?.type !== 'accountInput' || ack.data.kind !== 'ack' || forged.data.kind !== 'ack_frame') throw new Error('FORGED_FRAME_KIND');
        forged.data.proposal.frame.height = ack.data.ack.height + 1;
        forged.data.proposal.frame.prevFrameHash = ack.data.ack.frameHash;
        return [{ ...reply!, entityTxs: [{ ...forged, data: { ...forged.data, ack: ack.data.ack } }] }];
      }
      case 'userResend':
        await announceRoute(user, [[hub, hub.sourceEntityId]]);
        return fromUser(createProposeAccountsNowInputs(user.env, hub.env.runtimeId!));
      case 'pairReply': {
        const { inputs } = await admitAtomicCrossJAccountInputs(user.env, toUser([...sentTo(sourceUser), ...sentTo(targetUser)]), false);
        const [pair] = selectPotentialCrossJAccountInputPairs(inputs);
        const acks = (await fromUser(inputs)).map(ack => ({ ...ack, atomicCrossJurisdictionPair: { phase: 'ack' as const, pairKey: pair!.pairKey } }));
        return (await admitAtomicCrossJAccountInputs(hub.env, acks, false)).inputs;
      }
      case 'clearFirst':
      case 'clearSecond': {
        const orderId = [...source().crossJurisdictionSwaps!.keys()].sort()[kind === 'clearFirst' ? 0 : 1]!;
        return sourceHub({ type: 'requestCrossJurisdictionClear', data: { orderId, cancelRemainder: true } });
      }
      case 'targetReply': return fromUser(toUser(sentTo(targetUser)));
      case 'targetPaysAll': {
        const account = hubState(hub, hub.targetEntityId).accounts.get(targetUser)!;
        const amount = deriveDelta(account.state.deltas.get(1)!, hub.targetEntityId < targetUser).outCapacity;
        return [{ entityId: hub.targetEntityId, signerId: hub.targetSignerId, entityTxs: [{ type: 'directPayment', data: {
          targetEntityId: targetUser, tokenId: 1, amount, route: [hub.targetEntityId, targetUser], deliveryMode: 'direct',
        } }] }];
      }
      case 'userCredit': return fromUser([{ entityId: sourceUser, signerId: userSigner, entityTxs: [credit(hub.sourceEntityId)] }]);
      case 'userCreditAlone': {
        const [sent] = await fromUser([{ entityId: sourceUser, signerId: userSigner, entityTxs: [credit(hub.sourceEntityId)] }]);
        const [tx] = sent!.entityTxs!;
        if (tx?.type !== 'accountInput' || tx.data.kind !== 'ack_frame' || !tx.data.ack) throw new Error('USER_ACK_NOT_REPEATED');
        const { ack: _lost, ...alone } = tx.data;
        return [{ ...sent!, entityTxs: [{ ...tx, data: alone }] }];
      }
      case 'userPay': return pay();
      // A signed frame that no rule can accept is the evidence that freezes the Account.
      case 'signedBadRoot': return signAgain(user, hubState(user, sourceUser),
        await fromUser([{ entityId: sourceUser, signerId: userSigner, entityTxs: [credit(hub.sourceEntityId)] }]),
        frame => { frame.accountStateRoot = word('signed-root'); });
      // The ACK is good, and its own frame comes with it, but it names another height.
      case 'wrongAckHeight': {
        const answer = [...await fromUser(toUser(sentTo(sourceUser))), ...await fromUser([{ entityId: sourceUser, signerId: userSigner, entityTxs: [credit(hub.sourceEntityId)] }])];
        return answer.map(input => ({ ...input, entityTxs: input.entityTxs?.map(tx =>
          tx.type === 'accountInput' && tx.data.kind === 'ack_frame' && tx.data.ack ? { ...tx, data: { ...tx.data, ack: { ...tx.data.ack, height: tx.data.ack.height + 1 } } } : tx) }));
      }
      // The dispute signature of the last reply comes again alone.
      case 'copiedSeal': {
        const [reply] = await fromUser(toUser(sentTo(sourceUser)));
        const tx = reply?.entityTxs?.[0];
        if (tx?.type !== 'accountInput' || (tx.data.kind !== 'ack' && tx.data.kind !== 'ack_frame') || !tx.data.ack?.disputeHanko) return reply ? [reply] : [];
        const { fromEntityId, toEntityId, domain, disputeConfig } = tx.data;
        const seal: EntityTx = { type: 'accountInput', data: { kind: 'dispute', fromEntityId, toEntityId, domain, disputeConfig, disputeHanko: tx.data.ack.disputeHanko } };
        return [{ ...reply!, entityTxs: [seal, tx, seal] }];
      }
      // Every layer that no door can read, each in a forged frame of its own.
      case 'sealedLocks': return [forgedInput(hub, sourceUser, ...LAYER_NAMES.map((name): AccountTx => {
        const hashlock = hashHtlcSecret(word(name));
        const { data } = forgedLock(10n);
        const lock = { ...data, lockId: hashlock, hashlock };
        return { type: 'htlc_lock', data: { ...lock, envelope: sealFor(source(), sourceUser, lock, word(name), name) } };
      }))];
      case 'userPayThrough': {
        const recipient = stranger();
        await announceRoute(hub, [recipient]);
        await announceRoute(user, [[user, sourceUser], [hub, hub.sourceEntityId], recipient]);
        return fromUser([{ entityId: sourceUser, signerId: userSigner, entityTxs: [withDeterministicHtlcTestSecret({ type: 'htlcPayment', data: {
          targetEntityId: targetUser, tokenId: 1, amount: 1_000n, maxSenderDebit: 2_000n, route: [sourceUser, hub.sourceEntityId, targetUser], deliveryMode: 'instant',
        } }, PAYMENT_SECRET)] }]);
      }
      // A signed settlement under a number that is not the next one.
      case 'userApproveBelow':
      case 'userApproveAbove': return signAgain(user, hubState(user, sourceUser),
        await fromUser([{ entityId: sourceUser, signerId: userSigner, entityTxs: [approve(hub.sourceEntityId)] }]), frame => {
          for (const tx of frame.accountTxs) {
            if (tx.type === 'settle_transition' && tx.data.kind === 'hanko') tx.data.settlementNonce += kind === 'userApproveBelow' ? -1 : 1;
          }
        });
      case 'userApprove': return fromUser([{ entityId: sourceUser, signerId: userSigner, entityTxs: [approve(hub.sourceEntityId)] }]);
    }
  };
};

/** The kinds that one unit of an Entity queue carries. TypeScript signs its own requests when they come in and
 * Rust when it builds the frame, so the wrapper and its number are the only things that may differ here. */
const queuedKinds = (tx: EntityTx): string[] => {
  if (tx.type === 'accountInput') return [`accountInput:${tx.data.fromEntityId}`];
  if (tx.type === 'entityCommand') return tx.data.txs.flatMap(queuedKinds);
  if (tx.type === 'propose' && tx.data.action.type === 'entity_transaction') return tx.data.action.data.txs.flatMap(queuedKinds);
  return [tx.type];
};

/** Work that no frame has taken yet. Neither the state hash nor the outbox names it, so an engine that keeps
 * what the other one dropped looks equal without this list. */
const waitingWork = (hub: FixtureRuntime): string[] => [...hub.env.state.eReplicas.values()].flatMap(replica => [
  ...(replica.mempool.length ? [`${replica.entityId} queue ${replica.mempool.flatMap(queuedKinds).join(' ')}`] : []),
  ...[...replica.state.accounts].flatMap(([peer, account]) => {
    const queued = account.mempool.map(tx => `${tx.type}:${sha256(encodeCanonicalConsensusBytes(canonicalAccountTxForFrameHash(tx)))}`);
    const status = account.status ?? 'active';
    return queued.length || account.pendingFrame || status !== 'active'
      ? [`${replica.entityId} ${peer} ${status} ${account.pendingFrame?.height ?? '-'} ${queued.join(' ')}`] : [];
  }),
]).sort();

export const runCase = async (row: Case, watch?: (hub: FixtureRuntime) => () => void) => {
  const seed = row.rightHub ? RIGHT_HUB_SEED : SEED;
  const { hub, user, route, initial } = buildFixtureRuntimes(row.twoOrders && 10n ** 30n, shapeHubs(row), seed);
  if (row.payment === 'locks-full') fillLockTable(getTestAccountForWrite(hubState(user, route.source.entityId), hub.sourceEntityId));
  if (row.throughSource === 'open') {
    // The recipient holds the other side of that Account, so it can answer.
    const recipient = route.target.counterpartyEntityId;
    const account = makeAccount(recipient, hub.sourceEntityId, hubState(hub, hub.sourceEntityId).config.jurisdiction);
    account.proofHeader.nextProofNonce = 1;
    openWritableEntityAccounts(hubState(user, recipient)).set(hub.sourceEntityId, account);
  }
  const watched = watch?.(hub);
  const work = buildWork(hub, user, route.target.counterpartyEntityId);
  const lastSent = new Map<string, RoutedEntityInput[]>();
  const sentTo = (entityId: string) => lastSent.get(entityId) ?? [];
  const frames = [];
  const waiting: Frame[] = [...row.frames];
  for (let frame = waiting.shift(); frame; frame = waiting.shift()) {
    const runtimeTxs = (['source', 'target'] as const).flatMap(side => frame.scans?.[side] ? [observe(hub, side, frame.scans[side])] : []);
    hub.env.state.timestamp += frame.later ?? 0;
    const heightBefore = hub.env.state.height;
    beginRuntimeParityEvidence(hub.env);
    const written = new Map<string, RuntimeOverlayRecord>();
    hub.env.infrastructure!.currentStorageOverlayMarks = written;
    const entityInputs = [];
    for (const kind of frame.work) entityInputs.push(...await work(kind, sentTo));
    // The Runtime loop wakes for every due deadline. Rust gets no such input live: it finds the same wake itself.
    entityInputs.push(...createDueScheduledWakeInputs(hub.env, hub.env.state.timestamp));
    // It wakes a seat with a queue too, when nothing else comes.
    if (entityInputs.length === 0) entityInputs.push(...collectReplicaMempoolWakeInputs(hub.env).entityInputs);
    let refusedAttempts = 0;
    // What a peer costs the Hub. A refused command of its own owner goes another way in each engine.
    const stopCounting = registerStructuredLogSink(({ message, txType }) => {
      if (!['proposal.tx_evicted', 'entity_input.batch_tx_evicted'].includes(message)) return;
      if (txType === 'accountInput') refusedAttempts += 1;
    });
    const result = await applyRuntimeInput(hub.env, { runtimeTxs, entityInputs }).finally(stopCounting);
    // A bare wake of the own Entity stays in memory (`planEntityOutputs`).
    const outputs = result.entityOutbox.filter(output => !isTriggerOnlyOutput(output));
    for (const { entityId } of outputs) lastSent.set(entityId, outputs.filter(output => output.entityId === entityId));
    const { entityFrames } = finishRuntimeParityEvidence(hub.env);
    const failedPayments = readRuntimeFrameEvents(hub.env)
      .flatMap(({ message, data }) => message === 'PaymentFailed' ? [`${data?.['targetEntityId']} ${data?.['amount']} ${data?.['reason']}`]
        : message === 'HtlcFailed' ? [`${data?.['hashlock']} ${data?.['reason']}`] : []);
    clearRuntimeFrameEvents(hub.env);
    frames.push({
      // A wake that found nothing to do writes no Runtime frame.
      ...(hub.env.state.height === heightBefore ? { idle: true } : {}),
      ...(frame.later ? { timestamp: hub.env.state.timestamp } : {}),
      refusedAttempts,
      ...(failedPayments.length > 0 ? { failedPayments } : {}),
      runtimeTxs,
      canonicalEntityInputs: result.appliedRuntimeInput.entityInputs,
      ...(result.appliedRuntimeInput.failedEntityProposals ? { failedEntityProposals: result.appliedRuntimeInput.failedEntityProposals } : {}),
      entityContexts: [...result.entityContexts],
      entityFrames: entityFrames.map(({ entityId, link }) => ({
        entityId, height: link.frame.height, hash: link.frame.hash, txTypes: link.frame.txs.map(tx => tx.type), jPrefix: Boolean(link.frame.jPrefixCertificate),
      })),
      waitingWork: waitingWork(hub),
      // Whom the next loop pass wakes: an opening that cannot go yet wakes nobody.
      accountWakes: collectReplicaMempoolWakeInputs(hub.env).accountInputs.map(({ entityId }) => entityId),
      // The frame record names every Account that the frame wrote, in this order.
      touchedAccounts: [...storageRefsFromOverlay([...written.values()]).touchedAccounts.values()]
        .map(ref => ref.family === 'account' && { entityId: ref.entityId, counterpartyId: ref.counterpartyId }),
      outbox: prepareRuntimeOutputRows(hub.env.state.height, bindOutputsForWal(pruneSettledOutputs(hub.env, outputs), hub.env, user.env)).commitment,
      canonicalRuntimeStateHash: computeCanonicalStateHashFromEnv(hub.env),
      // The first journal frame is a checkpoint and commits whole replicas.
      replicaMetaDigest: (hub.env.state.height === 1 ? buildStorageReplicaMetaCommitment : buildStorageLiveReplicaMetaCommitment)(hub.env).digest,
    });
    settleScheduledWakeIndex(hub.env);
    if (frames.length > row.frames.length + 5) throw new Error('FIXTURE_WAKE_NEVER_SETTLES');
    if (waiting.length === 0 && (getNextScheduledWakeTimestamp(hub.env) ?? Infinity) <= hub.env.state.timestamp) waiting.push({ work: [] });
  }
  watched?.();
  const users = initial.user.entities.map(({ entityId, signerId }) => ({ entityId, signerId }));
  const jReplicas = [...hub.env.state.jReplicas].map(([name, { chainId, contracts }]) => [name, { chainId, contracts }]);
  const setup = { jReplicas, seed, timestamp: TIMESTAMP, route, initial: { hub: initial.hub, user: { entities: users } }, hubRuntimeId: hub.env.runtimeId, userRuntimeId: user.env.runtimeId };
  await hub.accountAuthority.close();
  await user.accountAuthority.close();
  return { name: row.name, setup, frames };
};

const execute = async (canonicalSource: string, rows: readonly Case[]) => {
  const setups: Awaited<ReturnType<typeof runCase>>['setup'][] = [];
  const cases = [];
  for (const row of rows) {
    const { setup, ...executed } = await runCase(row);
    const known = setups.findIndex(candidate => safeStringify(candidate) === safeStringify(setup));
    cases.push({ ...executed, setup: known < 0 ? setups.push(setup) - 1 : known });
  }
  return { version: 1, canonicalSource, setups, cases };
};

/** A due J range against the work that one Runtime frame derives: sibling commands and Account-only frames. */
export const executeJRangeVector = () => execute('TypeScript Runtime: due J range and derived local work', OWN_WORK);
export const executeDisputeVector = () => execute('TypeScript Runtime: disputes a node starts itself and locks beside a dispute', [...OWN_DISPUTES, ...LOCKS_BESIDE_DISPUTES]);
export const executePeerInputVector = () => execute('TypeScript Runtime: hostile, lost and repeated peer inputs', PEER_INPUTS);
