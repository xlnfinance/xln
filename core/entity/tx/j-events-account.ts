import {
  canonicalJurisdictionEventKey,
  compareCanonicalJurisdictionEvents,
  requireCanonicalJurisdictionEvents,
} from '../../jurisdiction/machine/events/event-normalization';
import { compareStableText } from '../../protocol/serialization';
import type { AccountTx } from '../../types/account';
import type { AccountTxTarget } from './handlers/account';

type JEventClaim = AccountTxTarget & { tx: Extract<AccountTx, { type: 'j_event_claim' }> };

const isJEventClaim = (target: AccountTxTarget): target is JEventClaim => target.tx.type === 'j_event_claim';

/**
 * One claim for each Account and block, in canonical order; other transactions keep their places.
 * Entity owns claim ordering only. Financial application of finalized claims
 * lives in Account handlers, where delta/proof invariants can be enforced.
 */
export function mergeJEventClaimOps(targets: AccountTxTarget[]): void {
  const claims = new Map<string, JEventClaim>();
  const kept = targets.filter(target => {
    if (!isJEventClaim(target)) return true;
    const { jHeight, jBlockHash, events } = target.tx.data;
    const key = `${target.accountId.toLowerCase()}:${jHeight}:${jBlockHash.toLowerCase()}`;
    const claim = claims.get(key);
    if (claim) claim.tx.data.events.push(...requireCanonicalJurisdictionEvents(events));
    else claims.set(key, target);
    return !claim;
  });
  for (const { tx } of claims.values()) {
    tx.data.events = requireCanonicalJurisdictionEvents(tx.data.events).sort(compareCanonicalJurisdictionEvents);
    if (new Set(tx.data.events.map(canonicalJurisdictionEventKey)).size !== tx.data.events.length) {
      throw new Error('ACCOUNT_J_CLAIM_EVENT_DUPLICATE');
    }
  }
  const sorted = [...claims.values()].sort(
    (left, right) =>
      compareStableText(left.accountId, right.accountId) ||
      left.tx.data.jHeight - right.tx.data.jHeight ||
      compareStableText(left.tx.data.jBlockHash, right.tx.data.jBlockHash),
  ).values();
  targets.splice(0, targets.length, ...kept.map(target =>
    isJEventClaim(target) ? sorted.next().value ?? target : target));
}
