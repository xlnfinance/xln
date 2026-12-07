import type { AccountState, EntityTx } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapter } from '@xln/core/node/api/runtime-adapter/types';
import type { LendingBankTerms } from '@xln/core/types/finance/lending';
import type { requestCreditFacility } from '../credit-officer/request';
import { parseAmount } from '../format';
import type { getJson, postJson } from '../http';
import type { TokenCatalogEntry, TokenMeta } from '../token-meta';
import type { sendEntityTxs, waitFor } from '../tx';
import {
  bankOfferFor,
  buildLendingBorrowTx,
  buildLendingOfferTx,
  type LendingState,
  type TermId,
} from './lending';
import type { fetchLendingState } from './lending-http';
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
  onCreditDecision: (text: string) => void;
};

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
  now: () => number;
};

async function resolveDefaultDeps(): Promise<LendingSubmitDeps> {
  const [adapterMod, requestMod, httpMod, storeMod, txMod, lendingHttpMod, swapMod] = await Promise.all([
    import('../adapter'),
    import('../credit-officer/request'),
    import('../http'),
    import('../store'),
    import('../tx'),
    import('./lending-http'),
    import('./swap'),
  ]);
  return {
    getAdapter: adapterMod.getAdapter,
    getAppState: () => storeMod.useApp.getState(),
    resolveApiBase: httpMod.resolveApiBase,
    readAccountState: swapMod.readAccountState,
    requestCreditFacility: requestMod.requestCreditFacility,
    fetchLendingState: lendingHttpMod.fetchLendingState,
    waitFor: txMod.waitFor,
    sendEntityTxs: txMod.sendEntityTxs,
    getJson: httpMod.getJson,
    postJson: httpMod.postJson,
    now: () => Date.now(),
  };
}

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

async function ensureCreditFacility(
  params: LendingSubmitParams,
  amount: bigint,
  capturedAdapter: RuntimeAdapter,
  capturedApiBase: string,
  capturedEntityId: string,
  deps: LendingSubmitDeps,
): Promise<LendingState | null> {
  params.onCreditDecision('Checking borrowing facility…');
  const now = deps.now();
  const matchesFacility = (current: LendingState | null): boolean =>
    Boolean(
      current?.facilities.some(
        facility =>
          normId(facility.borrowerEntityId) === capturedEntityId &&
          facility.tokenId === params.tokenId &&
          facility.termId === params.termId &&
          facility.maxPrincipal >= amount &&
          facility.expiresAt > now &&
          facility.jNonce === params.hubJNonce,
      ),
    );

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
        return committed.facilities.some(
          facility =>
            normId(facility.borrowerEntityId) === capturedEntityId &&
            facility.tokenId === params.tokenId &&
            facility.termId === params.termId &&
            facility.maxPrincipal >= amount &&
            facility.expiresAt > deps.now() &&
            facility.jNonce === params.hubJNonce,
        );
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
    approved ? 'Using committed bank approval.' : 'Facility check complete. Submitting the ordinary loan request.',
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
    liveAccount.jNonce !== params.hubJNonce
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

/** Captures the owning adapter/domain before awaits so a Runtime switch never misroutes a loan or deposit. */
export async function submitLendingOrder(
  params: LendingSubmitParams,
  explicitDeps?: LendingSubmitDeps,
): Promise<{ tx: EntityTx; amount: bigint }> {
  const deps = explicitDeps ?? (await resolveDefaultDeps());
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
  const bps = Math.max(0, Math.floor(Number(params.quotedRate) || 0));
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

  assertSessionCurrent(deps, capturedAdapter, capturedApiBase, capturedEntityId);
  const liveAccount = await deps.readAccountState(params.entityId, params.hubId, capturedAdapter);
  const liveState = assertSessionCurrent(deps, capturedAdapter, capturedApiBase, capturedEntityId);
  verifyLiveAccountAndMetadata(params, liveState, liveAccount, capturedDomain, latestCommittedState, tx.type, deps);

  await deps.sendEntityTxs(params.entityId, params.signerId, [tx], { expectedAdapter: capturedAdapter });
  return { tx, amount };
}
