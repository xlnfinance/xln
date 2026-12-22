import type { AccountState, AccountTx } from '../../types/account';
import type { PendingAccountJClaim } from '../../types/finance/account-j-claims';
import type { JurisdictionEvent } from '../../types/jurisdiction-events';
import { canonicalJurisdictionEventsHash } from '../../jurisdiction/machine/event-observation';
import {
  canonicalJurisdictionEventKey,
  compareCanonicalJurisdictionEvents,
  requireCanonicalJurisdictionEvents,
} from '../../jurisdiction/machine/events/event-normalization';
import type { AccountCollectionDraft } from '../state/account-overlay-map';

export type AccountJClaimTx = Extract<AccountTx, { type: 'j_event_claim' }>;
type ClaimState = Pick<AccountState, 'lastFinalizedJHeight' | 'pendingJClaims'>;

const canonicalEvents = (value: readonly JurisdictionEvent[]): JurisdictionEvent[] => {
  const events = requireCanonicalJurisdictionEvents(value).sort(compareCanonicalJurisdictionEvents);
  if (events.length === 0) throw new Error('ACCOUNT_J_CLAIM_EVENTS_INVALID');
  if (new Set(events.map(canonicalJurisdictionEventKey)).size !== events.length) {
    throw new Error('ACCOUNT_J_CLAIM_EVENT_DUPLICATE');
  }
  return events;
};

/** The one spelling of a claim: events in canonical order, lower-case block hash. */
export const canonicalAccountJClaimTx = (tx: AccountJClaimTx): AccountJClaimTx => {
  const { jHeight } = tx.data;
  if (!Number.isSafeInteger(jHeight) || jHeight < 1) throw new Error(`ACCOUNT_J_CLAIM_HEIGHT_INVALID:${String(jHeight)}`);
  const jBlockHash = tx.data.jBlockHash.toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(jBlockHash)) throw new Error(`ACCOUNT_J_CLAIM_BLOCK_HASH_INVALID:${jBlockHash || 'missing'}`);
  return { type: 'j_event_claim', data: { jHeight, jBlockHash, events: canonicalEvents(tx.data.events) } };
};

/** The signed frame carries the canonical spelling, or the claim is refused. */
export const isCanonicalAccountJClaimTx = (tx: AccountJClaimTx): boolean => {
  const canonical = canonicalAccountJClaimTx(tx);
  return tx.data.jBlockHash === canonical.data.jBlockHash && canonical.data.events.every((event, index) => {
    const given = requireCanonicalJurisdictionEvents([tx.data.events[index]])[0];
    return given !== undefined && canonicalJurisdictionEventKey(given) === canonicalJurisdictionEventKey(event);
  });
};

const claimOf = (tx: AccountJClaimTx, claimedByLeft: boolean): PendingAccountJClaim => ({
  claimedByLeft,
  jBlockHash: tx.data.jBlockHash,
  eventsHash: canonicalJurisdictionEventsHash(tx.data.events),
});

const sameObservation = (left: PendingAccountJClaim, right: PendingAccountJClaim): boolean =>
  left.jBlockHash === right.jBlockHash && left.eventsHash === right.eventsHash;

export type AccountJClaimDecision =
  /** Not above the finalized height. */
  | Readonly<{ kind: 'stale' }>
  /** This side already claimed the same observation. */
  | Readonly<{ kind: 'idempotent' }>
  /** First claim at this height: keep it until the other side agrees. */
  | Readonly<{ kind: 'pending'; claim: PendingAccountJClaim }>
  /** The other side already claimed the same observation: apply its events. */
  | Readonly<{ kind: 'finalized' }>
  | Readonly<{ kind: 'conflict'; message: string }>;

/** Decide one canonical claim against the Account. Changes nothing. Parity: Rust decide_claim. */
export const decideAccountJClaim = (
  account: ClaimState,
  tx: AccountJClaimTx,
  byLeft: boolean,
): AccountJClaimDecision => {
  const { jHeight } = tx.data;
  if (jHeight <= account.lastFinalizedJHeight) return { kind: 'stale' };
  const claim = claimOf(tx, byLeft);
  const pending = account.pendingJClaims.get(jHeight);
  if (!pending) return { kind: 'pending', claim };
  if (!sameObservation(pending, claim)) {
    const side = pending.claimedByLeft ? 'left' : 'right';
    return { kind: 'conflict', message: `ACCOUNT_J_CLAIM_${side.toUpperCase()}_CONFLICT:${side}:${jHeight}` };
  }
  return { kind: pending.claimedByLeft === byLeft ? 'idempotent' : 'finalized' };
};

/** Finality at a height settles every claim up to it; later claims keep waiting. */
export const pruneAccountJClaimsThrough = (
  pending: AccountCollectionDraft<number, PendingAccountJClaim>,
  height: number,
): void => {
  for (const jHeight of [...pending.keys()]) if (jHeight <= height) pending.del(jHeight);
};

export type AccountJClaimLocalAdmission =
  | Readonly<{ verdict: 'admit' | 'duplicate' }>
  | Readonly<{ verdict: 'conflict'; message: string }>;

/**
 * Admit one canonical claim of this side to its own mempool (Rust: plan_local_claim).
 * An exact repeat, committed or queued, is skipped. A claim that disagrees with
 * committed or queued evidence is rejected alone: an observation never stops the Account.
 */
export const planAccountJClaimLocalAdmission = (
  account: ClaimState,
  queued: readonly AccountTx[],
  tx: AccountJClaimTx,
  localIsLeft: boolean,
): AccountJClaimLocalAdmission => {
  const decision = decideAccountJClaim(account, tx, localIsLeft);
  if (decision.kind === 'conflict') return { verdict: 'conflict', message: decision.message };
  if (decision.kind === 'stale' || decision.kind === 'idempotent') return { verdict: 'duplicate' };
  const { jHeight } = tx.data;
  const earlier = queued.find((row): row is AccountJClaimTx => row.type === 'j_event_claim' && row.data.jHeight === jHeight);
  if (!earlier) return { verdict: 'admit' };
  return sameObservation(claimOf(canonicalAccountJClaimTx(earlier), localIsLeft), claimOf(tx, localIsLeft))
    ? { verdict: 'duplicate' }
    : { verdict: 'conflict', message: `ACCOUNT_J_CLAIM_QUEUED_CONFLICT:${jHeight}` };
};
