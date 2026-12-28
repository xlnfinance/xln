import type { RuntimeAdapter } from '../../api/runtime-adapter/types';
import { sameDisputeEpoch } from '../../../books/lend/policy';
import type { readLendingEvidence } from '../../api/runtime-adapter/read/lending-evidence';
import type { AccountFrame } from '../../../types/account';
import type { LendingBankTerms, LendingFacility, LendingLoan } from '../../../types/finance/lending';
import { creditFacilityKey, creditUsd, type CreditFacts } from './policy';
import type { CreditRequest } from './proof';
import type { CreditLedger } from './ledger';

type CreditBook = { loans: LendingLoan[]; facilities: LendingFacility[]; terms: LendingBankTerms[] };

/** Only committed adapter reads supply reputation. The bounded signed frame
 * sample gives a volume lower bound, never a claim of complete history.
 * Registration age belongs only to the officer's durable observation clock.
 * Transfers involving the bank or borrower themselves earn no volume points. */
export async function readCreditEvidence(adapter: RuntimeAdapter, r: CreditRequest, now: number, ledger: CreditLedger) {
  const path = `/entity/${r.hubEntityId}`;
  const snapshot = await adapter.read<ReturnType<typeof readLendingEvidence>>(`${path}/lending`, {
    accountId: r.borrowerEntityId,
  });
  const { atHeight, account, book, signerId, isHub } = snapshot;
  if (!isHub || !signerId || atHeight < 1) throw new Error('HUB_AUTHORITY_UNAVAILABLE');
  if (account.status !== 'active' || !account.state.deltas.has(r.tokenId)) throw new Error('ACCOUNT_UNAVAILABLE');
  const firstSeenAt = ledger.observe(r, now);
  const frames = await adapter.read<AccountFrame[]>(`${path}/account/${r.borrowerEntityId}/frames`, { limit: 500 });
  const committedFrames = frames.filter(frame => frame.height <= account.currentHeight);
  const terms = book.terms.find(
    row =>
      row.tokenId === r.tokenId &&
      row.termId === r.termId &&
      row.chainId === account.state.domain.chainId &&
      row.depositoryAddress === account.state.domain.depositoryAddress,
  );
  if (!terms || terms.expiresAt <= now) throw new Error('BANK_TERMS_UNAVAILABLE');
  const drawn = book.loans
    .filter(row => row.status !== 'repaid' && creditFacilityKey(row) === creditFacilityKey(r))
    .reduce((sum, row) => sum + row.principalAmount, 0n);
  // Open loans are drawn from the facility too, so it has to cover them and the new one.
  const maxPrincipal = drawn + BigInt(r.amount);
  // The sum is read first: a reservation of another process after it makes the ledger refuse the decision.
  const spentUsd = ledger.spent(r);
  const facts = creditFacts(account, book, committedFrames, now, r, firstSeenAt, ledger.facilities(r));
  return { signerId, maxPrincipal, spentUsd, atHeight, jNonce: account.state.jNonce, accountRoot: account.currentFrame.accountStateRoot, firstSeenAt, facts, terms };
}

/** Loans are drawn from the facility of their asset and term, and today's reservation is the approval of that same
 * facility. So the three are one exposure and the largest counts, never the sum. For the asset and term asked for,
 * the new facility covers the open loans and the request; only what an earlier approval exceeds it by is added. */
function creditExposureUsd(
  book: CreditBook,
  now: number,
  request: CreditRequest,
  reservedUsd: ReadonlyMap<string, bigint>,
): bigint {
  const approvedUsd = new Map(reservedUsd);
  for (const row of book.facilities) {
    if (row.expiresAt <= now || row.maxPrincipal <= 0n) continue;
    const usd = creditUsd(row.tokenId, row.maxPrincipal);
    if (usd > (approvedUsd.get(creditFacilityKey(row)) ?? 0n)) approvedUsd.set(creditFacilityKey(row), usd);
  }
  const drawnUsd = new Map<string, bigint>();
  for (const row of book.loans) {
    if (row.status === 'repaid' || row.principalAmount <= 0n) continue;
    const key = creditFacilityKey(row);
    drawnUsd.set(key, (drawnUsd.get(key) ?? 0n) + creditUsd(row.tokenId, row.principalAmount));
  }
  const requested = creditFacilityKey(request);
  const requestUsd = creditUsd(request.tokenId, BigInt(request.amount));
  let exposureUsd = 0n;
  for (const key of new Set([...approvedUsd.keys(), ...drawnUsd.keys()])) {
    const approved = (approvedUsd.get(key) ?? 0n) - (key === requested ? requestUsd : 0n);
    const drawn = drawnUsd.get(key) ?? 0n;
    exposureUsd += approved > drawn ? approved : drawn;
  }
  return exposureUsd;
}

function creditFacts(
  account: ReturnType<typeof readLendingEvidence>['account'],
  book: CreditBook,
  frames: AccountFrame[],
  now: number,
  request: CreditRequest,
  firstSeenAt: number,
  reservedUsd: ReadonlyMap<string, bigint>,
): CreditFacts {
  let volumeUsd = 0n;
  for (const frame of frames)
    for (const tx of frame.accountTxs) {
      if (tx.type !== 'direct_payment' || tx.data.amount <= 0n) continue;
      // A trusted source leg debits this borrower once; the bank's outgoing
      // hop is not another commercial payment or evidence of GDP attribution.
      if (
        tx.data.deliveryMode !== 'trusted' ||
        tx.data.fromEntityId !== request.borrowerEntityId ||
        tx.data.toEntityId !== request.hubEntityId ||
        tx.data.route.length !== 2 ||
        tx.data.route[1] === request.borrowerEntityId ||
        tx.data.route[1] === request.hubEntityId
      )
        continue;
      volumeUsd += creditUsd(tx.data.tokenId, tx.data.amount);
    }
  const loans = book.loans;
  return {
    chainId: account.state.domain.chainId,
    ageDays: Math.max(0, Math.floor((now - firstSeenAt) / 86_400_000)),
    volumeUsd,
    exposureUsd: creditExposureUsd(book, now, request, reservedUsd),
    repaid: loans.filter(row => row.status === 'repaid' && row.updatedAt <= row.dueAt).length,
    epochChanged: !sameDisputeEpoch(account.state.jNonce, 0),
    // A zero limit stops new loans until the bank grants a new line, even when expiresAt is zero.
    facilityRevoked: book.facilities.some(row =>
      row.maxPrincipal === 0n &&
      row.borrowerEntityId === request.borrowerEntityId &&
      creditFacilityKey(row) === creditFacilityKey(request) &&
      row.chainId === account.state.domain.chainId &&
      row.depositoryAddress === account.state.domain.depositoryAddress &&
      sameDisputeEpoch(row.jNonce, account.state.jNonce)
    ),
    adverse:
      account.status !== 'active' ||
      Boolean(account.activeDispute) ||
      loans.some(
        row =>
          row.status === 'defaulted' ||
          row.status === 'disputed' ||
          (row.status !== 'repaid' && row.dueAt <= now) ||
          (row.status === 'repaid' && row.updatedAt > row.dueAt),
      ),
  };
}
