import { asTokenDecimals, type TokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId, type TokenId } from '@xln/core/protocol/units';
/**
 * The signer's on-chain wallet and the faucets. Balances come straight from
 * the jurisdiction adapter (the same `readWalletSnapshot` the SvelteKit
 * assets tab uses); faucets go to the runtime's HTTP API exactly as the
 * frontend sends them, with the sandbox's local equivalents where the page
 * hosts the chain itself.
 */
import { useEffect, useState } from 'react';
import { requireExternalSnapshotBigInt } from '@xln/frontend/lib/components/Entity/assets/external-wallet-snapshot';
import { isAddress, MaxUint256 } from 'ethers';
import { formatExactMoney } from '../format';
import { postJson, resolveApiBase } from '../http';
import { useApp } from '../store';
import type { TokenCatalogEntry } from '../token-meta';
import { hostedJAdapter } from './move';
import { getAdapter, requireAdapter } from '../adapter';
import {
  walletSnapshotSourceAdvance,
  type WalletSnapshotSourceAdvance,
} from '@xln/core/jurisdiction/adapter/rpc/wallet/snapshot-source';
import type { RuntimeAdapterViewFrame } from '@xln/core/node/api/public/runtime-module';
import {
  fetchExternalTokenCatalog,
  requestExternalWalletSnapshot,
} from '@xln/frontend/lib/components/Entity/external-wallet-reader';

export type ExternalWalletRow = {
  tokenId: TokenId;
  symbol: string;
  name: string;
  address: string;
  decimals: TokenDecimals;
  balance: bigint;
  /** Null means not applicable or unavailable; allowanceError identifies a failed read. */
  allowance: bigint | null;
  error?: string;
  allowanceError?: string;
};

/** What the owner of the address let the Depository take. A person must see this standing permission, also when it is none. */
export function allowanceNote({ allowance, allowanceError, decimals, symbol }: Pick<ExternalWalletRow, 'allowance' | 'allowanceError' | 'decimals' | 'symbol'>): string | null {
  if (allowanceError) return `What the xln contract may take is not known: ${allowanceError}`;
  if (allowance === null) return null;
  if (allowance === 0n) return `The xln contract may take no ${symbol} from here.`;
  return `The xln contract may take ${allowance === MaxUint256 ? 'any amount of' : `up to ${formatExactMoney(allowance, decimals)}`} ${symbol} from here.`;
}

export type ExternalWallet = {
  owner: string;
  depository: string;
  chainId?: number | undefined;
  headBlockNumber: number;
  native: bigint | null;
  rows: ExternalWalletRow[];
  catalog: TokenCatalogEntry[];
};

const normalize = (value: unknown): string =>
  String(value || '')
    .trim()
    .toLowerCase();

/** One snapshot of the signer's ERC20 balances and Depository allowances at the chain head. */
export async function readExternalWallet(
  entityId: string,
  signerId: string,
  knownDepository?: string,
  knownChainId?: number,
): Promise<ExternalWallet> {
  if (requireAdapter().mode === 'remote') return readRemoteExternalWallet(entityId, signerId, knownDepository, knownChainId);
  const jadapter = await hostedJAdapter(entityId, signerId);
  const depository = normalize(jadapter.addresses.depository);
  const [registry, rawBlock] = await Promise.all([
    jadapter.getTokenRegistry(),
    jadapter.getCurrentBlockNumber?.() ?? jadapter.provider.getBlockNumber(),
  ]);
  // readWalletSnapshot reads ERC-20 balanceOf/allowance. ERC-1155 company
  // classes share one provider address; keep their metadata in the full catalog.
  const tokens = registry.filter(token => token.tokenType === 0 && isAddress(token.address));
  const headBlockNumber = Number(rawBlock);
  const snapshot = await jadapter.readWalletSnapshot({
    owner: signerId,
    tokenAddresses: tokens.map(token => token.address),
    allowances: tokens.map(token => ({ tokenAddress: token.address, spender: depository })),
    includeNativeBalance: true,
    blockTag: headBlockNumber,
  });
  const tokenErrors = new Map(
    (snapshot.tokenErrors ?? []).map(entry => [normalize(entry.tokenAddress), String(entry.error || 'read failed')]),
  );
  const allowanceErrors = new Map(
    (snapshot.allowanceErrors ?? [])
      .filter(entry => normalize(entry.spender) === depository)
      .map(entry => [normalize(entry.tokenAddress), entry.error]),
  );
  const rows: ExternalWalletRow[] = tokens.map((token, index) => {
    const tokenAddr = normalize(token.address);
    const error = tokenErrors.get(tokenAddr);
    const allowanceError = allowanceErrors.get(tokenAddr);
    return {
      tokenId: asTokenId(Number(token.tokenId)),
      symbol: token.symbol,
      name: token.name,
      address: tokenAddr,
      decimals: asTokenDecimals(Number(token.decimals)),
      balance: error ? 0n : requireExternalSnapshotBigInt(snapshot.tokenBalances[index], `tokenBalance:${token.address}`),
      allowance: allowanceError ? null : requireExternalSnapshotBigInt(snapshot.allowances[index], `allowance:${token.address}`),
      ...(allowanceError ? { allowanceError } : {}),
      ...(error ? { error } : {}),
    };
  });
  return {
    owner: normalize(signerId),
    depository,
    ...(Number.isSafeInteger(jadapter.chainId) ? { chainId: jadapter.chainId } : {}),
    headBlockNumber,
    native: snapshot.nativeBalance,
    rows,
    catalog: registry.map(token => ({
      tokenId: asTokenId(Number(token.tokenId)),
      symbol: token.symbol,
      name: token.name,
      decimals: asTokenDecimals(token.decimals),
    })),
  };
}

/** Remote wallets use the same validated HTTP catalog/snapshot reader as the full wallet. */
async function readRemoteExternalWallet(
  entityId: string,
  signerId: string,
  knownDepository?: string,
  knownChainId?: number,
): Promise<ExternalWallet> {
  let depository = String(knownDepository || '');
  let chainId = typeof knownChainId === 'number' && Number.isSafeInteger(knownChainId) ? knownChainId : undefined;
  if (!isAddress(depository) || chainId === undefined) {
    const frame = await requireAdapter().read<RuntimeAdapterViewFrame>('view-frame', {
      entityId,
      accountsLimit: 1,
      booksLimit: 1,
    });
    if (!isAddress(depository)) depository = String(frame.activeEntity?.core?.config.jurisdiction?.depositoryAddress || '');
    const frameChainId = frame.activeEntity?.core?.config.jurisdiction?.chainId;
    if (chainId === undefined && typeof frameChainId === 'number' && Number.isSafeInteger(frameChainId)) chainId = frameChainId;
  }
  if (!isAddress(depository)) throw new Error('JURISDICTION_DEPOSITORY_UNAVAILABLE');
  const apiBase = resolveApiBase();
  const registry = await fetchExternalTokenCatalog(apiBase, entityId);
  const tokens = registry.filter(token => token.tokenType === 0);
  const snapshot = await requestExternalWalletSnapshot(
    apiBase,
    entityId,
    signerId,
    tokens,
    tokens.map(token => ({ tokenAddress: token.address, spender: depository })),
  );
  if (!snapshot) throw new Error('EXTERNAL_WALLET_SNAPSHOT_UNAVAILABLE');
  const headBlockNumber = snapshot.headBlockNumber;
  if (typeof headBlockNumber !== 'number' || !Number.isSafeInteger(headBlockNumber))
    throw new Error('EXTERNAL_WALLET_HEAD_MISSING');
  const normDepository = normalize(depository);
  const tokenErrors = new Map(
    (snapshot.tokenErrors ?? []).map(entry => [normalize(entry.tokenAddress), entry.error]),
  );
  const allowanceErrors = new Map(
    (snapshot.allowanceErrors ?? [])
      .filter(entry => normalize(entry.spender) === normDepository)
      .map(entry => [normalize(entry.tokenAddress), entry.error]),
  );
  const rows = tokens.map((token, index) => {
    const tokenAddr = normalize(token.address);
    const error = tokenErrors.get(tokenAddr);
    const allowanceError = allowanceErrors.get(tokenAddr);
    if (token.tokenId === undefined) throw new Error(`TOKEN_CATALOG_ID_MISSING:${token.address}`);
    const balance = snapshot.balances[index];
    if (balance === undefined) throw new Error(`EXTERNAL_WALLET_BALANCE_MISSING:${token.address}`);
    const allowanceValue = allowanceError ? null : snapshot.allowanceValues[index];
    if (!allowanceError && allowanceValue === undefined) {
      throw new Error(`EXTERNAL_WALLET_ALLOWANCE_MISSING:${token.address}`);
    }
    return {
      tokenId: asTokenId(token.tokenId),
      symbol: token.symbol,
      name: token.symbol,
      address: token.address,
      decimals: asTokenDecimals(token.decimals),
      balance,
      allowance: allowanceError ? null : (allowanceValue ?? null),
      ...(allowanceError ? { allowanceError } : {}),
      ...(error ? { error } : {}),
    };
  });
  return {
    owner: normalize(signerId),
    depository: normDepository,
    ...(chainId !== undefined ? { chainId } : {}),
    headBlockNumber,
    native: snapshot.nativeBalance,
    rows,
    catalog: registry.map(token => ({
      tokenId: asTokenId(Number(token.tokenId)),
      symbol: token.symbol,
      name: token.symbol,
      decimals: asTokenDecimals(token.decimals),
    })),
  };
}

export type FaucetKind = 'erc20' | 'gas' | 'reserve' | 'offchain';

/**
 * Faucets, in the frontend's request shapes. `amount` is a decimal string in
 * token units ("100", "0.1"); the server parses it.
 */
export async function requestFaucet(
  kind: FaucetKind,
  input: {
    entityId: string;
    signerId: string;
    runtimeId: string;
    jurisdiction: string;
    hubEntityId?: string;
    tokenId: number;
    tokenSymbol: string;
    amount: string;
  },
): Promise<void> {
  const jurisdiction = input.jurisdiction;
  if ((kind === 'erc20' || kind === 'gas') && !jurisdiction)
    throw new Error('Select a network before requesting test funds.');
  switch (kind) {
    case 'erc20':
      await postJson('/api/faucet/erc20', {
        userAddress: input.signerId,
        tokenSymbol: input.tokenSymbol,
        amount: input.amount,
        jurisdiction,
      });
      return;
    case 'gas':
      // The server sizes a gas grant from current fees and its configured cap.
      await postJson('/api/faucet/gas', { userAddress: input.signerId, jurisdiction });
      return;
    case 'reserve':
      await postJson(
        '/api/faucet/reserve',
        {
          userEntityId: input.entityId,
          tokenId: input.tokenId,
          tokenSymbol: input.tokenSymbol,
          amount: input.amount,
          ...(jurisdiction ? { jurisdiction } : {}),
        },
        90_000,
      );
      return;
    case 'offchain':
      if (!input.hubEntityId) throw new Error('Pick the hub that funds the account');
      await postJson(
        '/api/faucet/offchain',
        {
          userEntityId: input.entityId,
          userRuntimeId: input.runtimeId,
          hubEntityId: input.hubEntityId,
          tokenId: input.tokenId,
          amount: input.amount,
        },
        30_000,
      );
      return;
    default:
      throw new Error(`Unknown faucet ${String(kind)}`);
  }
}

const EXTERNAL_WALLET_REFRESH = 'xln-external-wallet-refresh';

/** One snapshot owner serves Assets, Home and Move, including explicit faucet/refresh requests. */
export function requestExternalWalletRefresh(): void {
  window.dispatchEvent(new Event(EXTERNAL_WALLET_REFRESH));
}

export type ExternalWalletSnapshotState = Readonly<{
  scopeKey: string;
  error: string;
  sourceAdvance: WalletSnapshotSourceAdvance | null;
}>;

/**
 * Preserve the last verified snapshot for this scope across transient 3s RPC blips,
 * but NEVER mark an unverified scope ready if the first read failed.
 */
export function nextExternalWalletSnapshotOnError(
  prev: ExternalWalletSnapshotState,
  scopeKey: string,
  error: unknown,
): ExternalWalletSnapshotState {
  return {
    scopeKey: prev.scopeKey === scopeKey ? scopeKey : '',
    error: error instanceof Error ? error.message : String(error),
    sourceAdvance: walletSnapshotSourceAdvance(error),
  };
}

export function useExternalWalletSync(entityId: string, signerId: string, knownDepository?: string, knownChainId?: number) {
  const setExternalWallet = useApp(s => s.setExternalWallet);
  const scopeKey = entityId && signerId ? `${entityId}:${signerId}:${normalize(knownDepository ?? '')}:${knownChainId ?? ''}` : '';
  const [snapshot, setSnapshot] = useState<{
    scopeKey: string;
    error: string;
    sourceAdvance: WalletSnapshotSourceAdvance | null;
  }>({ scopeKey: '', error: '', sourceAdvance: null });
  useEffect(() => {
    setExternalWallet(null);
    setSnapshot({ scopeKey: '', error: '', sourceAdvance: null });
    if (!scopeKey) return;
    let cancelled = false;
    let reading = false;
    let requested = false;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (delayMs: number): void => {
      clearTimeout(timer);
      if (cancelled || document.visibilityState === 'hidden') return;
      timer = setTimeout(() => void refresh(), delayMs);
    };
    const refresh = async (): Promise<void> => {
      if (reading) {
        requested = true;
        return;
      }
      clearTimeout(timer);
      reading = true;
      requested = false;
      const startedAdapter = getAdapter();
      try {
        const wallet = await readExternalWallet(entityId, signerId, knownDepository, knownChainId);
        if (
          !cancelled &&
          startedAdapter !== null &&
          getAdapter() === startedAdapter &&
          normalize(useApp.getState().activeEntityId) === normalize(entityId)
        ) {
          setExternalWallet(wallet);
          setSnapshot(prev =>
            prev.scopeKey === scopeKey && prev.error === '' && prev.sourceAdvance === null
              ? prev
              : { scopeKey, error: '', sourceAdvance: null },
          );
        }
      } catch (error) {
        if (
          !cancelled &&
          startedAdapter !== null &&
          getAdapter() === startedAdapter &&
          normalize(useApp.getState().activeEntityId) === normalize(entityId)
        ) {
          setSnapshot(prev => nextExternalWalletSnapshotOnError(prev, scopeKey, error));
        }
      } finally {
        reading = false;
        // An external ERC20 receipt need not create a Runtime frame. Poll only
        // after the previous read completes; pause while hidden to stop idle RPC churn.
        schedule(requested ? 0 : 3_000);
      }
    };
    const request = (): void => {
      void refresh();
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') void refresh();
      else clearTimeout(timer);
    };
    window.addEventListener(EXTERNAL_WALLET_REFRESH, request);
    document.addEventListener('visibilitychange', onVisibility);
    // Defer only to the next turn so cleanup can cancel an abandoned mount;
    // the first verified snapshot is required before any wallet action opens.
    timer = setTimeout(request, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener(EXTERNAL_WALLET_REFRESH, request);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [entityId, signerId, knownDepository, knownChainId, scopeKey, setExternalWallet]);
  return {
    ready: Boolean(scopeKey) && snapshot.scopeKey === scopeKey,
    error: snapshot.error,
    sourceAdvance: snapshot.sourceAdvance,
    retry: requestExternalWalletRefresh,
  };
}
