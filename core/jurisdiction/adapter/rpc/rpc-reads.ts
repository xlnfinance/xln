import { createSerialLock } from '../../../support/locks/serial-lock';
import { toEntityId } from '../../../protocol/identity';
import type { Provider } from 'ethers';
import { ethers } from 'ethers';
import type { Depository, EntityRegistry } from '../../../../jurisdictions/typechain-types/index.ts';

import { computeAccountKey } from '../events/contract-codec';
import type { JAdapter, JAdapterConfig, JEvent, JTokenInfo, JWalletSnapshot, JWalletSnapshotRequest } from '../types';
import { readRpcWalletSnapshot } from './wallet/rpc-wallet-snapshot';
import { readNativeTronWalletSnapshot } from './wallet/tron-wallet-snapshot';
import { buildNonFungibleTokenInfo } from '../registry/token-metadata';

type ReadMethods = Omit<
  Pick<
    JAdapter,
    | 'getReserves'
    | 'getCollateral'
    | 'getAccountInfo'
    | 'getEntityNonce'
    | 'hasProcessedBatch'
    | 'getEntityRegistryActionNonce'
    | 'getEntityRegistryActionReceipt'
    | 'isEntityRegistered'
    | 'getTokenRegistry'
    | 'readWalletSnapshot'
    | 'getErc20Balance'
    | 'getErc20Balances'
  >,
  'hasProcessedBatch' | 'getTokenRegistry'
> & {
  hasProcessedBatch: NonNullable<JAdapter['hasProcessedBatch']>;
  /** `refresh` drops rows cached from a chain tip that may have been reorged. */
  getTokenRegistry(refresh?: boolean): Promise<JTokenInfo[]>;
};

type RpcReadDeps = {
  config: JAdapterConfig;
  provider: Provider;
  rpcUrl?: string;
  depository: Depository;
  entityRegistry: EntityRegistry;
  hasProcessedBatch: ReadMethods['hasProcessedBatch'];
  readEntityRegistryActionReceipt(entityId: string, actionNonce: bigint): Promise<JEvent | null>;
};

class TokenRegistryReadError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'TokenRegistryReadError';
  }
}

const ERC20_METADATA_INTERFACE = new ethers.Interface([
  'function symbol() view returns (string)',
  'function name() view returns (string)',
  'function decimals() view returns (uint8)',
]);

// Registry entries are independent read-only calls: overlap only their round
// trips. A cold wallet otherwise paid four sequential RPCs per token per J.
const TOKEN_REGISTRY_READ_CONCURRENCY = 8;

/**
 * Runs bounded concurrent reads, then reports them in input order: the
 * returned values and the first thrown error are exactly those of the
 * equivalent sequential loop, whichever request completed first.
 */
const settleInOrder = async <T>(reads: ReadonlyArray<() => Promise<T>>): Promise<T[]> => {
  const settled: PromiseSettledResult<T>[] = [];
  for (let start = 0; start < reads.length; start += TOKEN_REGISTRY_READ_CONCURRENCY) {
    const chunk = reads.slice(start, start + TOKEN_REGISTRY_READ_CONCURRENCY);
    settled.push(...await Promise.allSettled(chunk.map(read => read())));
  }
  return settled.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
};

const readTokenMetadata = async <T>(tokenId: number, field: string, read: () => Promise<T>): Promise<T> => {
  try {
    return await read();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new TokenRegistryReadError(`TOKEN_METADATA_UNAVAILABLE:${tokenId}:${field}:${reason}`, error);
  }
};

const readOptionalDisplayMetadata = async (
  read: () => Promise<string>,
  placeholder: string,
): Promise<string> => {
  try {
    const trimmed = String(await read()).trim();
    return trimmed.length > 0 ? trimmed : placeholder;
  } catch {
    return placeholder;
  }
};

const readErc20TokenInfo = async (
  provider: Provider,
  tokenId: number,
  contractAddress: string,
  externalTokenId: bigint,
): Promise<JTokenInfo> => {
  const erc20 = new ethers.Contract(contractAddress, ERC20_METADATA_INTERFACE, provider);
  // Only `decimals` is consensus-critical for swap/book math; `symbol` and `name`
  // are display-only so a broken or malicious ERC-20 returning empty/reverting
  // display strings can never crash the jurisdiction watcher and stall disputes.
  const [symbol, name, rawDecimals] = await settleInOrder<string | bigint>([
    () => readOptionalDisplayMetadata(erc20.getFunction('symbol') as () => Promise<string>, `TKN-${tokenId}`),
    () => readOptionalDisplayMetadata(erc20.getFunction('name') as () => Promise<string>, `Token #${tokenId}`),
    () => readTokenMetadata(tokenId, 'decimals', erc20.getFunction('decimals') as () => Promise<bigint>),
  ]);
  const decimals = Number(rawDecimals);
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new TokenRegistryReadError(`TOKEN_METADATA_INVALID:${tokenId}:decimals:${String(decimals)}`);
  }
  return { symbol: String(symbol), name: String(name), address: contractAddress, decimals, tokenId, tokenType: 0, externalTokenId };
};

const readTokenRegistryEntry = async (deps: RpcReadDeps, tokenId: number): Promise<JTokenInfo> => {
  const [rawContractAddress, externalTokenId, rawTokenType] = await deps.depository._tokens(tokenId);
  if (rawContractAddress === ethers.ZeroAddress) {
    throw new TokenRegistryReadError(`TOKEN_REGISTRY_ENTRY_ADDRESS_INVALID:${tokenId}`);
  }
  const contractAddress = ethers.getAddress(rawContractAddress);
  if (Number(rawTokenType) === 0) {
    return readErc20TokenInfo(deps.provider, tokenId, contractAddress, externalTokenId);
  }
  return buildNonFungibleTokenInfo({
    tokenId,
    tokenType: rawTokenType,
    contractAddress,
    externalTokenId,
    entityRegistryAddress: await deps.entityRegistry.getAddress(),
  });
};

/** Canonical chain reads. These methods never mutate adapter lifecycle state. */
export const createRpcReadMethods = (deps: RpcReadDeps): ReadMethods => {
  const { provider, rpcUrl, hasProcessedBatch, readEntityRegistryActionReceipt } = deps;
  // Depository._tokens is append-only on-chain (tokenId 1..length-1 never mutate);
  // caching verified entries avoids re-fetching ERC-20 metadata every poll while
  // immediately picking up newly registered share classes when length grows.
  // Bootstrap and wallet requests can race. Read length under the same lock as
  // publication so every caller sees a fresh snapshot and appends each ID once.
  const withRegistryLock = createSerialLock();
  let cachedTokenRegistry: readonly JTokenInfo[] = [];
  const methods: ReadMethods = {
    async getReserves(entityId: string, tokenId: number): Promise<bigint> {
      return deps.depository._reserves(entityId, tokenId);
    },

    async getCollateral(entity1: string, entity2: string, tokenId: number): Promise<bigint> {
      const key = computeAccountKey(entity1, entity2);
      const result = await deps.depository._collaterals(key, tokenId);
      return result.collateral;
    },

    async getAccountInfo(
      entityId: string,
      counterpartyId: string,
    ): Promise<{ nonce: bigint; disputeHash: string; disputeTimeout: bigint }> {
      const key = computeAccountKey(entityId, counterpartyId);
      const result = await deps.depository._accounts(key);
      return {
        nonce: result.nonce,
        disputeHash: result.disputeHash,
        disputeTimeout: result.disputeTimeout,
      };
    },

    async getEntityNonce(entityId: string): Promise<bigint> {
      return deps.depository.entityNonces(toEntityId(entityId));
    },

    hasProcessedBatch,

    async getEntityRegistryActionNonce(entityId: string): Promise<bigint> {
      return deps.entityRegistry.entityActionNonces(toEntityId(entityId));
    },

    async getEntityRegistryActionReceipt(entityId: string, actionNonce: bigint): Promise<JEvent | null> {
      return await readEntityRegistryActionReceipt(entityId, actionNonce);
    },

    async isEntityRegistered(entityId: string): Promise<boolean> {
      const info = await deps.entityRegistry.entities(entityId);
      // registrationBlock > 0 means entity was registered
      return info.registrationBlock !== 0n;
    },

    getTokenRegistry: (refresh = false) =>
      withRegistryLock(async () => {
        try {
          if (refresh) cachedTokenRegistry = [];
          const length = Number(await deps.depository.getTokensLength());
          if (!Number.isSafeInteger(length) || length < 1) {
            throw new TokenRegistryReadError(`TOKEN_REGISTRY_LENGTH_INVALID:${String(length)}`);
          }
          const expectedCount = length - 1;
          if (expectedCount < cachedTokenRegistry.length) {
            cachedTokenRegistry = [];
          }
          if (expectedCount > cachedTokenRegistry.length) {
            const startId = cachedTokenRegistry.length + 1;
            const tokenIds = Array.from(
              { length: expectedCount - cachedTokenRegistry.length },
              (_, index) => startId + index,
            );
            const added = await settleInOrder(tokenIds.map(tokenId => () => readTokenRegistryEntry(deps, tokenId)));
            cachedTokenRegistry = [...cachedTokenRegistry, ...added];
          }
          return cachedTokenRegistry.map(token => ({ ...token }));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (err instanceof TokenRegistryReadError) throw err;
          throw new TokenRegistryReadError(`TOKEN_REGISTRY_FETCH_FAILED:${message}`, err);
        }
      }),

    async readWalletSnapshot(request: JWalletSnapshotRequest): Promise<JWalletSnapshot> {
      if (deps.config.mode === 'tron') return readNativeTronWalletSnapshot(deps.config, provider, request);
      return readRpcWalletSnapshot({ provider, ...(rpcUrl ? { rpcUrl } : {}) }, request);
    },

    async getErc20Balance(tokenAddress: string, owner: string): Promise<bigint> {
      const erc20 = new ethers.Contract(
        tokenAddress,
        ['function balanceOf(address owner) view returns (uint256)'],
        provider,
      );
      const balanceOf = erc20.getFunction('balanceOf') as (owner: string) => Promise<bigint>;
      return balanceOf(owner);
    },

    async getErc20Balances(tokenAddresses: string[], owner: string): Promise<bigint[]> {
      return (
        await methods.readWalletSnapshot({
          owner,
          tokenAddresses,
          includeNativeBalance: false,
        })
      ).tokenBalances;
    },
  };
  return methods;
};
