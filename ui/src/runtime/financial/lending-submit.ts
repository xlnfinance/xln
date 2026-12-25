import { withPerfWatchdog } from '../perf-watchdog';
import { sameDisputeEpoch } from '@xln/core/books/lend/policy';
import type { AccountState, EntityTx } from '@xln/core/node/api/public/runtime-module';
import type { CreditRequest } from '@xln/core/node/orchestrator/credit-officer/proof';
import type { RuntimeAdapter } from '@xln/core/node/api/runtime-adapter/types';
import type { LendingBankTerms } from '@xln/core/types/finance/lending';
import type { requestCreditFacility } from '../credit-officer/request';
import { parseAmount } from '../format';
import type { getJson, postJson } from '../http';
import type { TokenCatalogEntry, TokenMeta } from '../token-meta';
import type { sendEntityTxs, waitFor } from '../tx';
import {
  BORROW_REQUEST_MS,
  bankOfferFor,
  buildLendingBorrowTx,
  buildLendingOfferTx,
  percentOf,
  type LendingState,
  type TermId,
} from './lending';
import type { fetchLendingState } from './lending-http';
import type { AccountDoc } from './manage';
import { catalogForDepository, tokenCatalogMeta } from './swap-assets/metadata';

export type LendingAppSnapshot = {
  activeEntityId: string | null;
  externalWallet: { depository?: string | undefined; chainId?: number | undefined } | null;
  tokenCatalog: readonly TokenCatalogEntry[];
};

export type LendingSubmitParams = {
  side: 'lend' | 'borrow';
  entityId: string;
  signerId: string;
  hubId: string;
  hubDomain: { chainId: number; depositoryAddress: string };
  hubJNonce: number;
  tokenId: number;
  termId: TermId;
  amountText: string;
  quotedRate: string;
  meta: TokenMeta;
  bankTerms: LendingBankTerms;
  state: LendingState | null;
  /** Several directors sign for this Entity, so a command can wait for them where the Account shows nothing. */
  coSigned: boolean;
  onCreditDecision: (text: string) => void;
};

/** What became of a deposit after it left the wallet. */
export type DepositOutcome = { status: 'saved' } | { status: 'waiting' } | { status: 'refused'; reason: string };

export type LendingSubmitDeps = {
  getAdapter: () => RuntimeAdapter | null;
  getAppState: () => LendingAppSnapshot;
  resolveApiBase: () => string;
  readAccountState: (entityId: string, counterpartyId: string, adapter?: RuntimeAdapter) => Promise<AccountState | null>;
  requestCreditFacility: typeof requestCreditFacility;
  fetchLendingState: typeof fetchLendingState;
  waitFor: typeof waitFor;
  sendEntityTxs: typeof sendEntityTxs;
  getJson: typeof getJson;
  postJson: typeof postJson;
  solveProof?: ((request: CreditRequest, bits: number) => Promise<CreditRequest>) | undefined;
  now: () => number;
};

const normId = (value: unknown): string => String(value ?? '').trim().toLowerCase();

function assertSessionCurrent(
  deps: LendingSubmitDeps,
  capturedAdapter: RuntimeAdapter,
  capturedApiBase: string,
  capturedEntityId: string,
): LendingAppSnapshot {
  const liveState = deps.getAppState();
  if (
    deps.getAdapter() !== capturedAdapter ||
    deps.resolveApiBase() !== capturedApiBase ||
    normId(liveState.activeEntityId) !== capturedEntityId
  ) {
    throw new Error('Runtime session changed before submission. Review and retry.');
  }
  return liveState;
}

/** Whether the bank would fund this loan now. Open loans of the same asset and term are drawn from the same
 * approval, so they count too: the rule is `approvedLendingDraw` of the bank. */
export function hasBorrowingFacility(
  state: LendingState | null,
  request: Pick<LendingSubmitParams, 'entityId' | 'tokenId' | 'termId' | 'hubJNonce'>,
  amount: bigint,
  now: number,
): boolean {
  if (!state) return false;
  const borrower = normId(request.entityId);
  const same = (row: { borrowerEntityId: string; tokenId: number; termId: string }): boolean =>
    normId(row.borrowerEntityId) === borrower && row.tokenId === request.tokenId && row.termId === request.termId;
  const drawn = state.loans
    .filter(loan => same(loan) && loan.status !== 'repaid' && loan.status !== 'disputed')
    .reduce((sum, loan) => sum + loan.principalAmount, 0n);
  return state.facilities.some(
    facility =>
      same(facility) &&
      facility.maxPrincipal >= drawn + amount &&
      facility.expiresAt > now &&
      sameDisputeEpoch(facility.jNonce, request.hubJNonce),
  );
}

async function ensureCreditFacility(
  params: LendingSubmitParams,
  amount: bigint,
  capturedAdapter: RuntimeAdapter,
  capturedApiBase: string,
  capturedEntityId: string,
  deps: LendingSubmitDeps,
): Promise<LendingState | null> {
  params.onCreditDecision('Checking what the bank approved for you…');
  const matchesFacility = (current: LendingState | null): boolean =>
    hasBorrowingFacility(current, params, amount, deps.now());

  let latestCommittedState = params.state;
  const approved = matchesFacility(latestCommittedState);
  if (!approved && params.termId !== 'demand') {
    const submitted = await deps.requestCreditFacility(
      {
        hubEntityId: params.hubId,
        borrowerEntityId: params.entityId,
        tokenId: params.tokenId,
        amount,
        termId: params.termId,
      },
      params.onCreditDecision,
      {
        getJson: (path, query) => deps.getJson(path, query, capturedApiBase),
        postJson: (path, body) => deps.postJson(path, body, 20_000, capturedApiBase),
        assertCurrent: () => {
          assertSessionCurrent(deps, capturedAdapter, capturedApiBase, capturedEntityId);
        },
        ...(deps.solveProof ? { solveProof: deps.solveProof } : {}),
      },
    );
    assertSessionCurrent(deps, capturedAdapter, capturedApiBase, capturedEntityId);
    if (submitted) {
      await deps.waitFor(async () => {
        assertSessionCurrent(deps, capturedAdapter, capturedApiBase, capturedEntityId);
        const committed = await deps.fetchLendingState({
          hubEntityId: params.hubId,
          userEntityId: params.entityId,
          tokenId: params.tokenId,
          apiBase: capturedApiBase,
        });
        assertSessionCurrent(deps, capturedAdapter, capturedApiBase, capturedEntityId);
        latestCommittedState = committed;
        return matchesFacility(committed);
      }, 'bank facility commitment', 25_000, 250);
    } else {
      latestCommittedState = await deps.fetchLendingState({
        hubEntityId: params.hubId,
        userEntityId: params.entityId,
        tokenId: params.tokenId,
        apiBase: capturedApiBase,
      });
      assertSessionCurrent(deps, capturedAdapter, capturedApiBase, capturedEntityId);
    }
  }
  params.onCreditDecision(
    matchesFacility(latestCommittedState)
      ? 'The bank approved this amount. Sending your request…'
      : 'The bank has not approved this amount yet. Sending your request anyway…',
  );
  return latestCommittedState;
}

function verifyLiveAccountAndMetadata(
  params: LendingSubmitParams,
  liveState: LendingAppSnapshot,
  liveAccount: AccountState | null,
  capturedDomain: { chainId: number; depositoryAddress: string },
  latestCommittedState: LendingState | null,
  txType: EntityTx['type'],
  deps: LendingSubmitDeps,
): void {
  if (
    !liveAccount ||
    liveAccount.domain.chainId !== capturedDomain.chainId ||
    normId(liveAccount.domain.depositoryAddress) !== capturedDomain.depositoryAddress ||
    !sameDisputeEpoch(liveAccount.jNonce, params.hubJNonce)
  ) {
    throw new Error('Account domain changed before submission. Review and retry.');
  }
  const liveMeta = tokenCatalogMeta(
    catalogForDepository(
      liveState.externalWallet,
      liveState.tokenCatalog,
      liveAccount.domain.depositoryAddress,
      liveAccount.domain.chainId,
    ),
    params.tokenId,
  );
  if (liveMeta.verified !== true || liveMeta.decimals !== params.meta.decimals || liveMeta.symbol !== params.meta.symbol) {
    throw new Error('Token metadata unavailable from Depository');
  }
  if (txType === 'lendingBorrow' && latestCommittedState) {
    const liveOffer = bankOfferFor(latestCommittedState.terms, liveAccount.domain, params.tokenId, params.termId, deps.now());
    if (liveOffer.kind !== 'active' || liveOffer.terms.loanLateMs !== params.bankTerms.loanLateMs) {
      throw new Error('Bank lending terms changed before submission');
    }
  }
}

const depositRefusal = (params: LendingSubmitParams, bank: LendingState, now: number): string => {
  const offer = bankOfferFor(bank.terms, params.hubDomain, params.tokenId, params.termId, now);
  if (offer.kind !== 'active') return 'The bank no longer takes savings for this asset and term.';
  const accepted = Number(params.quotedRate);
  return offer.terms.savingsInterestBps === accepted
    ? 'The deposit was refused.'
    : `The bank changed its rate from ${percentOf(accepted)} to ${percentOf(offer.terms.savingsInterestBps)}.`;
};

const FOLLOW_DEPOSIT_MS = 30_000;
const REFUSED_AFTER_QUIET_MS = 5_000;

/**
 * A sent command proves nothing. A deposit that both sides signed is in the full state of the bank; a refused
 * one leaves the Account with nothing to sign and is not there. That must hold for some seconds: the frame
 * that ran when the command arrived does not know the command yet.
 */
async function followDeposit(
  params: LendingSubmitParams,
  positionId: string,
  committedFrom: number,
  adapter: RuntimeAdapter,
  apiBase: string,
  deps: LendingSubmitDeps,
): Promise<DepositOutcome> {
  let outcome: DepositOutcome = { status: 'waiting' };
  let quietSince: number | null = null;
  const deadline = deps.now() + FOLLOW_DEPOSIT_MS;
  await deps.waitFor(async () => {
    try {
      const height = adapter.currentHeight;
      const account = await adapter.read<AccountDoc>(`entity/${params.entityId}/account/${params.hubId}`);
      const bank = await deps.fetchLendingState({
        hubEntityId: params.hubId,
        userEntityId: params.entityId,
        tokenId: params.tokenId,
        apiBase,
      });
      const now = deps.now();
      const quiet = !params.coSigned && height >= committedFrom && !account.pendingFrame && account.mempoolCount === 0;
      quietSince = quiet ? quietSince ?? now : null;
      if (bank.savings.some(row => row.positionId === positionId)) outcome = { status: 'saved' };
      else if (quietSince !== null && now - quietSince >= REFUSED_AFTER_QUIET_MS) {
        outcome = { status: 'refused', reason: depositRefusal(params, bank, now) };
      }
    } catch (cause) {
      // The command is already sent. No answer proves nothing, and an error here
      // would make the person send the money twice: look again until the deadline.
      console.warn('[lending] the deposit cannot be followed right now', cause);
      quietSince = null;
    }
    return outcome.status !== 'waiting' || deps.now() >= deadline;
  }, 'the bank to sign the deposit', 2 * FOLLOW_DEPOSIT_MS, 500);
  return outcome;
}

/** Captures the owning adapter/domain synchronously before awaits so a Runtime switch never misroutes a loan or deposit. */
export async function submitLendingOrder(
  params: LendingSubmitParams,
  deps: LendingSubmitDeps,
): Promise<{ tx: EntityTx; amount: bigint; deposit?: DepositOutcome }> {
  const { tx, amount, follow } = await withPerfWatchdog(`lending_${params.side}`, () => runSubmitLendingOrder(params, deps));
  return follow ? { tx, amount, deposit: await follow() } : { tx, amount };
}

async function runSubmitLendingOrder(
  params: LendingSubmitParams,
  deps: LendingSubmitDeps,
): Promise<{ tx: EntityTx; amount: bigint; follow?: () => Promise<DepositOutcome> }> {
  const capturedAdapter = deps.getAdapter();
  if (!capturedAdapter) throw new Error('Wallet is not connected');
  const capturedApiBase = deps.resolveApiBase();
  const capturedEntityId = normId(params.entityId);
  const capturedDomain = {
    chainId: params.hubDomain.chainId,
    depositoryAddress: normId(params.hubDomain.depositoryAddress),
  };

  const amount = parseAmount(params.amountText, params.meta.decimals);
  if (amount <= 0n) throw new Error('Enter a positive amount');
  const rateText = String(params.quotedRate ?? '').trim();
  const rawRate = rateText === '' ? Number.NaN : Number(rateText);
  if (!Number.isFinite(rawRate) || !Number.isInteger(rawRate) || rawRate < 0 || rawRate > 100_000) {
    throw new Error('Invalid quoted interest rate');
  }
  const bps = rawRate;
  const tx =
    params.side === 'lend'
      ? buildLendingOfferTx({
          hubEntityId: params.hubId,
          tokenId: params.tokenId,
          amount,
          termId: params.termId,
          interestBps: bps,
        })
      : buildLendingBorrowTx({
          hubEntityId: params.hubId,
          tokenId: params.tokenId,
          amount,
          termId: params.termId,
          maxInterestBps: bps,
          maxLateMs: params.bankTerms.loanLateMs,
        });

  const latestCommittedState =
    tx.type === 'lendingBorrow'
      ? await ensureCreditFacility(params, amount, capturedAdapter, capturedApiBase, capturedEntityId, deps)
      : params.state;
  // One minute stays for the way to the bank. Such a request would come back as a refused loan without a reason.
  const bankAheadMs = tx.type === 'lendingBorrow' ? latestCommittedState?.bankAheadMs ?? 0 : 0;
  if (bankAheadMs > BORROW_REQUEST_MS - 60_000) {
    throw new Error(
      `The clock of this device is ${Math.round(bankAheadMs / 60_000)} minutes behind the bank, so the bank would refuse the request as expired. Nothing was sent. Set the date and time of the device to automatic, then ask again.`,
    );
  }

  assertSessionCurrent(deps, capturedAdapter, capturedApiBase, capturedEntityId);
  const liveAccount = await deps.readAccountState(params.entityId, params.hubId, capturedAdapter);
  const liveState = assertSessionCurrent(deps, capturedAdapter, capturedApiBase, capturedEntityId);
  verifyLiveAccountAndMetadata(params, liveState, liveAccount, capturedDomain, latestCommittedState, tx.type, deps);

  const sent = await deps.sendEntityTxs(params.entityId, params.signerId, [tx], { expectedAdapter: capturedAdapter });
  if (tx.type !== 'lendingOffer') return { tx, amount };
  params.onCreditDecision('Sent. Waiting for the bank to sign…');
  const committedFrom = sent.status === 'observed' ? sent.height : sent.height + 1;
  return {
    tx,
    amount,
    follow: () => followDeposit(params, tx.data.positionId, committedFrom, capturedAdapter, capturedApiBase, deps),
  };
}
