import type { AccountReplica, AccountTx } from '../../../../../../types/account';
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
  matchingDebtorLendingClaim,
  outboundDebit,
  queuedTokenDebit,
  requireSameOfferMeta,
  type SameAccountSubcontractObligations,
  type SameOrderbookPass,
} from './pass';
import { getAccountPerspective } from '../../../../../../account/state/perspective';
import { lendingCovenantHash } from '../../../../../../protocol/dispute/lending-covenant';
import { swapKey } from '../../../../../../books/swap/swap-execution';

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

const initSubcontractObligations = (
  account: AccountReplica,
  queuedTxs: readonly AccountTx[],
  tokenId: number,
  payerIsLeft: boolean,
): SameAccountSubcontractObligations => {
  const offerObligations = new Map<string, bigint>();
  let offersTotal = 0n;
  for (const offer of account.state.swapOffers?.values() ?? []) {
    if (offer.makerIsLeft === payerIsLeft || offer.wantTokenId !== tokenId) continue;
    offerObligations.set(offer.offerId, offer.wantAmount);
    offersTotal += offer.wantAmount;
  }
  const { iAmLeft } = getAccountPerspective(account.state, account.proofHeader.fromEntity);
  const seenRateExtra = new Map<string, bigint>();
  let nonOfferQueued = 0n;
  for (const tx of queuedTxs) {
    if (tx.type === 'lending_rate') {
      if (tx.data.tokenId === tokenId && iAmLeft === payerIsLeft) {
        const claim = account.state.subcontracts?.get(tx.data.positionId);
        if (
          claim
          && 'kind' in claim
          && claim.kind === 'demand'
          && claim.tokenId === tokenId
          && claim.creditorIsLeft !== payerIsLeft
          && tx.data.claimHash === lendingCovenantHash(claim)
          && Number.isSafeInteger(tx.data.interestBps)
          && tx.data.interestBps >= 0
          && tx.data.interestBps <= 10_000
        ) {
          const extra = tx.data.interestBps <= 0
            ? 0n
            : (claim.principal * BigInt(tx.data.interestBps)) / 10_000n + 1n;
          const rateKey = `${tx.data.positionId}:${tx.data.claimHash}`;
          const prev = seenRateExtra.get(rateKey) ?? 0n;
          if (extra > prev) {
            nonOfferQueued += extra - prev;
            seenRateExtra.set(rateKey, extra);
          }
        }
      }
      continue;
    }
    if (tx.type === 'swap_resolve') {
      if (tx.data.wantAmount <= 0n) continue;
      const resting = account.state.swapOffers?.get(tx.data.offerId);
      if (resting && resting.makerIsLeft !== payerIsLeft && resting.wantTokenId === tokenId) {
        const prev = offerObligations.get(tx.data.offerId) ?? 0n;
        const next = postResolveOfferObligation(resting, tx.data.giveAmount, tx.data.wantAmount, tx.data.cancelRemainder);
        offerObligations.set(tx.data.offerId, next);
        offersTotal += next - prev;
        continue;
      }
      if (resting) continue;
    }
    if (isSubcontractCreationTx(tx)) {
      // Both lending_disburse and lending_fund create an offsetting creditor TermLoan
      // principal claim in projectedRisk; ensureBaseQueued still reserves principal cash.
      continue;
    }
    if (matchingDebtorLendingClaim(account, tx, tokenId, payerIsLeft, iAmLeft)) {
      // projectedRisk already reserves lendingMaximumAmount(claim) and settlement caps debit at <= maxClaim.
      continue;
    }
    const debit = outboundDebit(tx);
    if (debit && debit !== 'all' && debit.tokenId === tokenId && (debit.payerIsLeft ?? iAmLeft) === payerIsLeft) {
      nonOfferQueued += debit.amount;
    }
  }
  return { nonOfferQueued, offerObligations, offersTotal };
};

const accountHasOrCreatesSubcontracts = (
  pass: SameOrderbookPass,
  accountId: string,
  account: AccountReplica,
): boolean =>
  (account.state.subcontracts?.size ?? 0) > 0
  || Boolean(account.pendingFrame?.accountTxs.some(isSubcontractCreationTx))
  || account.mempool.some(isSubcontractCreationTx)
  || pass.stagedAccountTxs(accountId).some(isSubcontractCreationTx);

const syncPassQueuedDebits = (
  pass: SameOrderbookPass,
  ensureBaseQueued: (account: AccountReplica, accountId: string, tokenId: number, payerIsLeft: boolean) => bigint,
  ensureSubObligations: (account: AccountReplica, accountId: string, tokenId: number, payerIsLeft: boolean) => SameAccountSubcontractObligations,
): void => {
  for (; pass.nextDebitTx < pass.accountTxs.length; pass.nextDebitTx += 1) {
    const entry = pass.accountTxs[pass.nextDebitTx];
    if (!entry) continue;
    const { accountId, tx } = entry;
    if (tx.type !== 'swap_resolve' || tx.data.wantAmount === 0n) continue;
    const account = pass.hubState.accounts.get(accountId);
    const queuedOffer = account?.state.swapOffers.get(tx.data.offerId)
      ?? pass.orderbookOfferMeta.get(swapKey(accountId, tx.data.offerId));
    if (!account || !queuedOffer) continue;
    const payerIsLeft = !queuedOffer.makerIsLeft;
    const key = `${accountId}:${queuedOffer.wantTokenId}:${payerIsLeft ? 'L' : 'R'}`;
    const queued = ensureBaseQueued(account, accountId, queuedOffer.wantTokenId, payerIsLeft);
    pass.queuedDebits.set(key, queued + tx.data.wantAmount);
    if (!accountHasOrCreatesSubcontracts(pass, accountId, account)) continue;
    const sub = ensureSubObligations(account, accountId, queuedOffer.wantTokenId, payerIsLeft);
    const prev = sub.offerObligations.get(tx.data.offerId) ?? 0n;
    const next = postResolveOfferObligation(queuedOffer, tx.data.giveAmount, tx.data.wantAmount, tx.data.cancelRemainder);
    sub.offerObligations.set(tx.data.offerId, next);
    sub.offersTotal += next - prev;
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
  ensureBaseQueued: (account: AccountReplica, accountId: string, tokenId: number, payerIsLeft: boolean) => bigint,
  ensureSubObligations: (account: AccountReplica, accountId: string, tokenId: number, payerIsLeft: boolean) => SameAccountSubcontractObligations,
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
  const key = `${offer.accountId}:${offer.wantTokenId}:${payerIsLeft ? 'L' : 'R'}`;
  const offerKey = `${key}:${offer.offerId}`;
  const awaiting = awaitsTokenDebit(pass, offer.accountId, account, offer.wantTokenId);
  const sameKeyPrior = prior && prior.key === key ? prior : undefined;
  const baseAvailable = awaiting
    ? 0n
    : accountBaseOutCapacity(account, offer.wantTokenId, payerIsLeft)
      - ensureBaseQueued(account, offer.accountId, offer.wantTokenId, payerIsLeft)
      - (reserve ? scratch.consumedBase.get(key) ?? 0n : 0n)
      - (sameKeyPrior ? sameKeyPrior.wantAmount : 0n);

  const hasSubcontracts = accountHasOrCreatesSubcontracts(pass, offer.accountId, account);
  if (!hasSubcontracts) {
    return { accountId: offer.accountId, key, offerKey, giveAmount, wantAmount, baseAvailable, hasSubcontracts, subDelta: 0n, nextObl: 0n, subRemaining: 0n };
  }
  const sub = ensureSubObligations(account, offer.accountId, offer.wantTokenId, payerIsLeft);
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

const addPendingResolve = (map: Map<string, Set<string>>, accountId: string, orderId: string): void => {
  let set = map.get(accountId);
  if (!set) {
    set = new Set();
    map.set(accountId, set);
  }
  set.add(orderId);
};

/** Command-local reservations disappear with a rejected FOK/fee preview. */
export const sameMatchCapacity = (
  pass: SameOrderbookPass,
  pendingResolves?: CommandPendingResolves,
): NonNullable<ApplyCommandOptions['admitMatch']> => {
  const scratch: CapacityScratch = {
    consumedBase: new Map(),
    commandOfferFills: new Map(),
    commandOfferObligations: new Map(),
    commandExtraObligation: new Map(),
  };
  const { queuedDebits, subcontractObligations } = pass;

  // Our resolve is appended behind everything already in this mempool, and the proposal applies it
  // in that order. An earlier debit the resolve ignores would fail it, and a failed resolve halts
  // the Hub; a debit that gets dropped instead only leaves spare room.
  const ensureBaseQueued = (account: AccountReplica, accountId: string, tokenId: number, payerIsLeft: boolean): bigint => {
    const key = `${accountId}:${tokenId}:${payerIsLeft ? 'L' : 'R'}`;
    let total = queuedDebits.get(key);
    if (total === undefined) {
      total = queuedTokenDebit(account, [...account.mempool, ...pass.stagedAccountTxs(accountId)], tokenId, payerIsLeft);
      queuedDebits.set(key, total);
    }
    return total;
  };

  const ensureSubObligations = (
    account: AccountReplica,
    accountId: string,
    tokenId: number,
    payerIsLeft: boolean,
  ): SameAccountSubcontractObligations => {
    const key = `${accountId}:${tokenId}:${payerIsLeft ? 'L' : 'R'}`;
    let entry = subcontractObligations.get(key);
    if (!entry) {
      entry = initSubcontractObligations(
        account,
        [...account.mempool, ...pass.stagedAccountTxs(accountId)],
        tokenId,
        payerIsLeft,
      );
      subcontractObligations.set(key, entry);
    }
    return entry;
  };

  return (maker, takerOrderId, price, qty, reserve = true) => {
    syncPassQueuedDebits(pass, ensureBaseQueued, ensureSubObligations);
    if (pendingResolves && reserve) pendingResolves.committedStarted = true;
    const targetMap = pendingResolves ? (reserve ? pendingResolves.committed : pendingResolves.dryRun) : undefined;
    const makerLeg = evaluateLegCapacity(pass, scratch, ensureBaseQueued, ensureSubObligations, maker.orderId, price, qty, reserve);
    if (!legFits(makerLeg)) {
      if (targetMap) addPendingResolve(targetMap, makerLeg.accountId, maker.orderId);
      return 'cancel-maker';
    }
    const takerLeg = evaluateLegCapacity(pass, scratch, ensureBaseQueued, ensureSubObligations, takerOrderId, price, qty, reserve, makerLeg);
    if (!legFits(takerLeg)) return 'cancel-taker';
    // Check both counterparties before reserving either: no one-sided resolve.
    if (reserve) {
      commitLeg(scratch, makerLeg);
      commitLeg(scratch, takerLeg);
    }
    if (targetMap) {
      addPendingResolve(targetMap, makerLeg.accountId, maker.orderId);
      addPendingResolve(targetMap, takerLeg.accountId, takerOrderId);
    }
    return 'fill';
  };
};
