import type { AccountReplica, AccountTx, SwapOffer } from '../../../../../../types/account';
import {
  accountBaseOutCapacity,
  accountProjectedOutRoom,
  postResolveOfferObligation,
} from '../../../../../../account/validation/lending-risk';
import {
  baseAmountFromLotsForDecimals,
  quoteAmountFromWeightedLotsForDecimals,
  deriveSide,
  type ApplyCommandOptions,
} from '../../../../../../books/swap';
import {
  awaitsTokenDebit,
  fixedTokenDebit,
  matchingDebtorLendingClaim,
  queuedTokenDebit,
  requireSameOfferMeta,
  type SameAccountSubcontractObligations,
  type SameOrderbookPass,
} from './pass';
import { uncommittedAccountTxs } from '../../../../../../account/input/mempool';
import { getAccountPerspective } from '../../../../../../account/state/perspective';
import { lendingCovenantHash } from '../../../../../../protocol/dispute/lending-covenant';
import { swapKey } from '../../../../../../books/swap/swap-execution';

/** One side of an Account that pays one token: every reservation here is counted per payer. */
type Payer = { key: string; account: AccountReplica; accountId: string; tokenId: number; payerIsLeft: boolean };

const payerOf = (account: AccountReplica, accountId: string, tokenId: number, payerIsLeft: boolean): Payer =>
  ({ key: `${accountId}:${tokenId}:${payerIsLeft ? 'L' : 'R'}`, account, accountId, tokenId, payerIsLeft });

type LegCheck = {
  accountId: string;
  key: string;
  offerKey: string;
  giveAmount: bigint;
  wantAmount: bigint;
  baseAvailable: bigint;
  hasSubcontracts: boolean;
  subDelta: bigint;
  nextObl: bigint;
  subRemaining: bigint;
};

const isSubcontractCreationTx = (tx: AccountTx): boolean =>
  tx.type === 'lending_fund' || tx.type === 'lending_disburse';

type OfferObligations = Pick<SameAccountSubcontractObligations, 'offerObligations' | 'offersTotal'>;

/** A queued resolve leaves the resting offer owing less, or nothing. */
const applyQueuedResolve = (
  owed: OfferObligations,
  resting: SwapOffer,
  { offerId, giveAmount, wantAmount, cancelRemainder }: Extract<AccountTx, { type: 'swap_resolve' }>['data'],
): void => {
  const next = postResolveOfferObligation(resting, giveAmount, wantAmount, cancelRemainder);
  owed.offersTotal += next - (owed.offerObligations.get(offerId) ?? 0n);
  owed.offerObligations.set(offerId, next);
};

const initSubcontractObligations = (
  { account, tokenId, payerIsLeft }: Payer,
  queuedTxs: readonly AccountTx[],
): SameAccountSubcontractObligations => {
  const owed: SameAccountSubcontractObligations = { nonOfferQueued: 0n, offerObligations: new Map(), offersTotal: 0n };
  for (const offer of account.state.swapOffers?.values() ?? []) {
    if (offer.makerIsLeft === payerIsLeft || offer.wantTokenId !== tokenId) continue;
    owed.offerObligations.set(offer.offerId, offer.wantAmount);
    owed.offersTotal += offer.wantAmount;
  }
  const { iAmLeft } = getAccountPerspective(account.state, account.proofHeader.fromEntity);
  const seenRateExtra = new Map<string, bigint>();
  for (const tx of queuedTxs) {
    if (tx.type === 'lending_rate') {
      const { tokenId: renewedToken, positionId, claimHash, interestBps } = tx.data;
      if (renewedToken !== tokenId || iAmLeft !== payerIsLeft) continue;
      if (!Number.isSafeInteger(interestBps) || interestBps <= 0 || interestBps > 10_000) continue;
      const claim = account.state.subcontracts?.get(positionId);
      if (!claim || !('kind' in claim) || claim.kind !== 'demand' || claim.tokenId !== tokenId
        || claim.creditorIsLeft === payerIsLeft || claimHash !== lendingCovenantHash(claim)) continue;
      // A renewal can add one full coupon and carry fractional interest. Only one proposal
      // for this covenant revision can commit, so reserve the largest increase once.
      const extra = (claim.principal * BigInt(interestBps)) / 10_000n + 1n;
      const previous = seenRateExtra.get(positionId) ?? 0n;
      if (extra > previous) {
        owed.nonOfferQueued += extra - previous;
        seenRateExtra.set(positionId, extra);
      }
      continue;
    }
    if (tx.type === 'swap_resolve') {
      if (tx.data.wantAmount <= 0n) continue;
      const resting = account.state.swapOffers?.get(tx.data.offerId);
      if (resting && resting.makerIsLeft !== payerIsLeft && resting.wantTokenId === tokenId) {
        applyQueuedResolve(owed, resting, tx.data);
        continue;
      }
      if (resting) continue;
    }
    if (isSubcontractCreationTx(tx)) {
      // Both lending_disburse and lending_fund create an offsetting creditor TermLoan
      // principal claim in projectedRisk; queuedDebitOf still reserves principal cash.
      continue;
    }
    if (matchingDebtorLendingClaim(account, tx, tokenId, payerIsLeft, iAmLeft)) {
      // projectedRisk already reserves lendingMaximumAmount(claim) and settlement caps debit at <= maxClaim.
      continue;
    }
    owed.nonOfferQueued += fixedTokenDebit(tx, tokenId, payerIsLeft, iAmLeft);
  }
  return owed;
};

const accountHasOrCreatesSubcontracts = (
  pass: SameOrderbookPass,
  { account, accountId }: Payer,
): boolean =>
  (account.state.subcontracts?.size ?? 0) > 0
  || uncommittedAccountTxs(account, pass.stagedAccountTxs(accountId)).some(isSubcontractCreationTx);

const uncommittedTxs = (pass: SameOrderbookPass, { account, accountId }: Payer): AccountTx[] =>
  [...account.mempool, ...pass.stagedAccountTxs(accountId)];

// Our resolve is appended behind everything already in this mempool, and the proposal applies it
// in that order. An earlier debit the resolve ignores would fail it, and a failed resolve halts
// the Hub; a debit that gets dropped instead only leaves spare room.
const queuedDebitOf = (pass: SameOrderbookPass, payer: Payer): bigint => {
  let total = pass.queuedDebits.get(payer.key);
  if (total === undefined) {
    total = queuedTokenDebit(payer.account, uncommittedTxs(pass, payer), payer.tokenId, payer.payerIsLeft);
    pass.queuedDebits.set(payer.key, total);
  }
  return total;
};

const subcontractObligationsOf = (pass: SameOrderbookPass, payer: Payer): SameAccountSubcontractObligations => {
  let entry = pass.subcontractObligations.get(payer.key);
  if (!entry) {
    entry = initSubcontractObligations(payer, uncommittedTxs(pass, payer));
    pass.subcontractObligations.set(payer.key, entry);
  }
  return entry;
};

const syncPassQueuedDebits = (pass: SameOrderbookPass): void => {
  for (; pass.nextDebitTx < pass.accountTxs.length; pass.nextDebitTx += 1) {
    const entry = pass.accountTxs[pass.nextDebitTx];
    if (!entry) continue;
    const { accountId, tx } = entry;
    if (tx.type !== 'swap_resolve' || tx.data.wantAmount === 0n) continue;
    const account = pass.hubState.accounts.get(accountId);
    const queuedOffer = account?.state.swapOffers.get(tx.data.offerId)
      ?? pass.orderbookOfferMeta.get(swapKey(accountId, tx.data.offerId));
    if (!account || !queuedOffer) continue;
    const payer = payerOf(account, accountId, queuedOffer.wantTokenId, !queuedOffer.makerIsLeft);
    pass.queuedDebits.set(payer.key, queuedDebitOf(pass, payer) + tx.data.wantAmount);
    if (!accountHasOrCreatesSubcontracts(pass, payer)) continue;
    applyQueuedResolve(subcontractObligationsOf(pass, payer), queuedOffer, tx.data);
  }
};

type CapacityScratch = {
  consumedBase: Map<string, bigint>;
  commandOfferFills: Map<string, { filledGive: bigint; filledWant: bigint }>;
  commandOfferObligations: Map<string, bigint>;
  commandExtraObligation: Map<string, bigint>;
};

const evaluateLegCapacity = (
  pass: SameOrderbookPass,
  scratch: CapacityScratch,
  orderId: string,
  price: bigint,
  qty: bigint,
  reserve: boolean,
  prior?: LegCheck,
): LegCheck => {
  const offer = requireSameOfferMeta(pass, orderId);
  const account = pass.hubState.accounts.get(offer.accountId);
  if (!account) throw new Error(`ORDERBOOK_ACCOUNT_LOOKUP_FAILED:${offer.accountId}`);
  const ask = deriveSide(offer.giveTokenId, offer.wantTokenId) === 1;
  const baseDecimals = ask ? offer.giveTokenDecimals : offer.wantTokenDecimals;
  const quoteDecimals = ask ? offer.wantTokenDecimals : offer.giveTokenDecimals;
  const baseAmt = baseAmountFromLotsForDecimals(baseDecimals, qty);
  const quoteAmt = quoteAmountFromWeightedLotsForDecimals(baseDecimals, quoteDecimals, price * qty);
  const giveAmount = ask ? baseAmt : quoteAmt;
  const wantAmount = ask ? quoteAmt : baseAmt;
  const payerIsLeft = !offer.makerIsLeft;
  const payer = payerOf(account, offer.accountId, offer.wantTokenId, payerIsLeft);
  const { key } = payer;
  const offerKey = `${key}:${offer.offerId}`;
  const awaiting = awaitsTokenDebit(pass, offer.accountId, account, offer.wantTokenId);
  const sameKeyPrior = prior && prior.key === key ? prior : undefined;
  const baseAvailable = awaiting
    ? 0n
    : accountBaseOutCapacity(account, offer.wantTokenId, payerIsLeft)
      - queuedDebitOf(pass, payer)
      - (reserve ? scratch.consumedBase.get(key) ?? 0n : 0n)
      - (sameKeyPrior ? sameKeyPrior.wantAmount : 0n);

  const hasSubcontracts = accountHasOrCreatesSubcontracts(pass, payer);
  if (!hasSubcontracts) {
    return { accountId: offer.accountId, key, offerKey, giveAmount, wantAmount, baseAvailable, hasSubcontracts, subDelta: 0n, nextObl: 0n, subRemaining: 0n };
  }
  const sub = subcontractObligationsOf(pass, payer);
  const sameOfferPrior = prior && prior.offerKey === offerKey ? prior : undefined;
  const prevFill = reserve ? scratch.commandOfferFills.get(offerKey) : undefined;
  const cumGive = (prevFill?.filledGive ?? 0n) + (sameOfferPrior?.giveAmount ?? 0n) + giveAmount;
  const cumWant = (prevFill?.filledWant ?? 0n) + (sameOfferPrior?.wantAmount ?? 0n) + wantAmount;
  const liveOffer = account.state.swapOffers?.get(offer.offerId) ?? offer;
  const nextObl = postResolveOfferObligation(liveOffer, cumGive, cumWant, false);
  const prevObl = sameOfferPrior
    ? sameOfferPrior.nextObl
    : (reserve ? scratch.commandOfferObligations.get(offerKey) : undefined)
      ?? sub.offerObligations.get(offer.offerId)
      ?? 0n;
  const subDelta = nextObl - prevObl;
  const subLimit = awaiting
    ? 0n
    : accountProjectedOutRoom(account, offer.wantTokenId, payerIsLeft, { includeSwapOffers: false });
  const committedSub = sub.nonOfferQueued + sub.offersTotal
    + (reserve ? scratch.commandExtraObligation.get(key) ?? 0n : 0n)
    + (sameKeyPrior ? sameKeyPrior.subDelta : 0n);
  return {
    accountId: offer.accountId,
    key,
    offerKey,
    giveAmount,
    wantAmount,
    baseAvailable,
    hasSubcontracts,
    subDelta,
    nextObl,
    subRemaining: subLimit - committedSub,
  };
};

const legFits = (entry: LegCheck): boolean =>
  entry.wantAmount <= entry.baseAvailable
  && (!entry.hasSubcontracts || entry.subDelta <= 0n || entry.subDelta <= entry.subRemaining);

const commitLeg = (scratch: CapacityScratch, entry: LegCheck): void => {
  scratch.consumedBase.set(entry.key, (scratch.consumedBase.get(entry.key) ?? 0n) + entry.wantAmount);
  if (!entry.hasSubcontracts) return;
  const prevFill = scratch.commandOfferFills.get(entry.offerKey) ?? { filledGive: 0n, filledWant: 0n };
  scratch.commandOfferFills.set(entry.offerKey, {
    filledGive: prevFill.filledGive + entry.giveAmount,
    filledWant: prevFill.filledWant + entry.wantAmount,
  });
  scratch.commandOfferObligations.set(entry.offerKey, entry.nextObl);
  if (entry.subDelta !== 0n) {
    scratch.commandExtraObligation.set(entry.key, (scratch.commandExtraObligation.get(entry.key) ?? 0n) + entry.subDelta);
  }
};

export type CommandPendingResolves = {
  dryRun: Map<string, Set<string>>;
  committed: Map<string, Set<string>>;
  committedStarted: boolean;
};

const addPendingResolve = (pending: Map<string, Set<string>>, accountId: string, orderId: string): void => {
  pending.set(accountId, (pending.get(accountId) ?? new Set()).add(orderId));
};

/** Command-local reservations disappear with a rejected FOK/fee preview. */
export const sameMatchCapacity = (
  pass: SameOrderbookPass,
  pendingResolves: CommandPendingResolves = { dryRun: new Map(), committed: new Map(), committedStarted: false },
): NonNullable<ApplyCommandOptions['admitMatch']> => {
  const scratch: CapacityScratch = {
    consumedBase: new Map(),
    commandOfferFills: new Map(),
    commandOfferObligations: new Map(),
    commandExtraObligation: new Map(),
  };
  return (maker, takerOrderId, price, qty, reserve = true) => {
    syncPassQueuedDebits(pass);
    if (reserve) pendingResolves.committedStarted = true;
    const pending = reserve ? pendingResolves.committed : pendingResolves.dryRun;
    const makerLeg = evaluateLegCapacity(pass, scratch, maker.orderId, price, qty, reserve);
    if (!legFits(makerLeg)) {
      addPendingResolve(pending, makerLeg.accountId, maker.orderId);
      return 'cancel-maker';
    }
    const takerLeg = evaluateLegCapacity(pass, scratch, takerOrderId, price, qty, reserve, makerLeg);
    if (!legFits(takerLeg)) return 'cancel-taker';
    // Check both counterparties before reserving either: no one-sided resolve.
    if (reserve) {
      commitLeg(scratch, makerLeg);
      commitLeg(scratch, takerLeg);
    }
    addPendingResolve(pending, makerLeg.accountId, maker.orderId);
    addPendingResolve(pending, takerLeg.accountId, takerOrderId);
    return 'fill';
  };
};
