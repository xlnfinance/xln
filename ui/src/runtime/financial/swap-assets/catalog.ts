import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import { useEffect, useState } from 'react';
import { getJurisdictionStackId } from '@xln/core/node/api/public/runtime-module';
import { fetchExternalTokenCatalog } from '@xln/frontend/lib/components/Entity/external-wallet-reader';
import { requireAdapter } from '../../adapter';
import { resolveApiBase } from '../../http';
import { useApp } from '../../store';
import { useViewFrame } from '../../views';
import { getTokenMeta, type TokenCatalogEntry, type TokenMeta } from '../../token-meta';
import { hostedJAdapter } from '../move';

const EMPTY_CATALOG: readonly TokenCatalogEntry[] = [];
const RETRY_FIRST_MS = 1_000;
const RETRY_LONGEST_MS = 30_000;

async function readCatalog(entityId: string, signerId: string): Promise<TokenCatalogEntry[]> {
  if (requireAdapter().mode === 'remote') {
    const registry = await fetchExternalTokenCatalog(resolveApiBase(), entityId);
    return registry.map(token => ({
      tokenId: asTokenId(Number(token.tokenId)),
      symbol: token.symbol,
      name: token.symbol,
      decimals: asTokenDecimals(token.decimals),
    }));
  }
  const registry = await (await hostedJAdapter(entityId, signerId)).getTokenRegistry();
  return registry.map(token => ({
    tokenId: asTokenId(Number(token.tokenId)),
    symbol: token.symbol,
    name: token.name,
    decimals: asTokenDecimals(token.decimals),
  }));
}

const reads = new Map<string, Promise<TokenCatalogEntry[]>>();
/** Token lists by stack, for records that name a token of another network. */
const listed = new Map<string, readonly TokenCatalogEntry[]>();

/** The form and every row of a waiting order name tokens of the same networks at once. One registry read serves them all. */
function readCatalogOnce(key: string, entityId: string, signerId: string): Promise<TokenCatalogEntry[]> {
  const running = reads.get(key) ?? readCatalog(entityId, signerId).finally(() => reads.delete(key));
  reads.set(key, running);
  return running;
}

/** A token id is local to its Depository. Never reuse the active wallet's catalog for another leg. */
export function useSwapTokenCatalog(entityId: string, signerId: string, stack: string) {
  const vaultId = useApp(s => s.activeVaultId);
  const status = useApp(s => s.adapterStatus);
  const key = [vaultId, status, entityId, signerId, stack].join('|');
  const enabled = Boolean(entityId && signerId && stack) && status === 'connected';
  const [result, setResult] = useState<{ key: string; catalog: readonly TokenCatalogEntry[]; error: string } | null>(
    null,
  );
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const read = (failures: number): void => {
      readCatalogOnce(key, entityId, signerId).then(
        catalog => {
          listed.set(stack, catalog);
          if (!cancelled) setResult({ key, catalog, error: '' });
        },
        (error: unknown) => {
          if (cancelled) return;
          // The sentence is for the person, the console line is for whoever looks for the cause.
          console.warn('[swap-tokens]', error);
          setResult({ key, catalog: EMPTY_CATALOG, error: 'The tokens of this network could not be read. Trying again.' });
          retry = setTimeout(() => read(failures + 1), Math.min(RETRY_LONGEST_MS, RETRY_FIRST_MS * 2 ** failures));
        },
      );
    };
    read(0);
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [key, enabled, entityId, signerId, stack]);
  const current = enabled && result?.key === key ? result : null;
  return {
    catalog: current?.catalog ?? EMPTY_CATALOG,
    error: current?.error ?? '',
    ready: Boolean(current) && !current?.error,
  };
}

/** Reads the token list of another network through this wallet's own Entity there. Without a stack it reads nothing. */
export function useNetworkTokens(stack: string | undefined): void {
  const activeEntityId = useApp(s => s.activeEntityId);
  const frame = useViewFrame(stack ? activeEntityId : null).data;
  const owner = frame?.entities.find(
    ({ signerId, jurisdiction }) => signerId && jurisdiction && getJurisdictionStackId(jurisdiction) === stack,
  );
  useSwapTokenCatalog(owner?.entityId ?? '', owner?.signerId ?? '', stack ?? '');
}

/** A token of a record: of the named network, or of the active one when the record names none. */
export const networkTokenMeta = (tokenId: number, stack: string | undefined): TokenMeta =>
  stack ? getTokenMeta(tokenId, listed.get(stack) ?? EMPTY_CATALOG) : getTokenMeta(tokenId);
