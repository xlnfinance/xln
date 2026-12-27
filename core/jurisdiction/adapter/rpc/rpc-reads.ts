import {
  isRpcExecutionFailure,
  RpcAnswerError,
  RpcTransportUnavailableError,
} from '../../../protocol/errors/j-adapter-failure';
import { createSerialLock } from '../../../support/locks/serial-lock';
import { toEntityId } from '../../../protocol/identity';
import { ethers, type Provider } from 'ethers';
import type { Depository, EntityRegistry } from '../../../../jurisdictions/typechain-types/index.ts';

import { computeAccountKey } from '../events/contract-codec';
import type { JAdapter, JAdapterConfig, JEvent, JTokenInfo, JWalletSnapshot, JWalletSnapshotRequest } from '../types';
import { readRpcWalletSnapshot } from './wallet/rpc-wallet-snapshot';
import { readNativeTronWalletSnapshot } from './wallet/tron-wallet-snapshot';
import { buildNonFungibleTokenInfo } from '../registry/token-metadata';
import { readDepositoryAnchorBase } from './state-anchor/rpc-depository-base';
import { readVerifiedGetProof } from './state-anchor/rpc-state-proof';
import { depositoryTokenCountSlot, depositoryTokenEntrySlot } from './state-anchor/rpc-storage-slots';
import { EVEN_HEX_RE, MAX_RPC_BATCH_CALLS, type JsonRpcBatchSender, type RpcBatchRequest } from '../rpc-utils';

export type AuthenticatedTokenBlock = {
  blockNumber: number;
  blockHash: string;
  stateRoot: string;
};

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
  sendRpc?: (method: string, params: unknown[]) => Promise<unknown>;
  sendRpcBatch?: JsonRpcBatchSender;
  readAuthenticatedTokenBlock?: (refresh?: boolean) => Promise<AuthenticatedTokenBlock>;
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

type PinnedBlockCall = Readonly<{
  sendRpc: (method: string, params: unknown[]) => Promise<unknown>;
  blockHash: string;
}>;

export const readErc20TokenInfo = async (
  provider: Provider,
  tokenId: number,
  contractAddress: string,
  externalTokenId: bigint,
  pinnedBlock?: PinnedBlockCall,
): Promise<JTokenInfo> => {
  const call = async (field: string): Promise<string> => {
    const request = { to: contractAddress, data: ERC20_METADATA_INTERFACE.encodeFunctionData(field) };
    const raw = pinnedBlock
      ? await pinnedBlock.sendRpc('eth_call', [request, { blockHash: pinnedBlock.blockHash }])
      : await provider.call(request);
    if (typeof raw !== 'string' || !raw.startsWith('0x')) throw new Error(`ERC20_CALL_INVALID:${field}`);
    return raw;
  };
  const decode = (field: string, raw: string): unknown => ERC20_METADATA_INTERFACE.decodeFunctionResult(field, raw)[0];
  const unavailable = (field: string, error: unknown): TokenRegistryReadError => new TokenRegistryReadError(
    `TOKEN_METADATA_UNAVAILABLE:${tokenId}:${field}:${error instanceof Error ? error.message : String(error)}`, error,
  );
  // A display string, or the placeholder when the contract has none to give: no contract may stop the watcher. A
  // failure of the node is no answer of the contract. A placeholder committed for it would contradict the real string
  // for good. Rust `read_token_string`.
  const readDisplayText = async (field: string, placeholder: string): Promise<string> => {
    let raw: string;
    try {
      raw = await call(field);
    } catch (error) {
      if (isRpcExecutionFailure(error)) return placeholder;
      throw unavailable(field, error);
    }
    try {
      return String(decode(field, raw)).trim() || placeholder;
    } catch {
      return placeholder;
    }
  };
  const readDecimals = async (): Promise<number> => {
    try {
      return Number(decode('decimals', await call('decimals')));
    } catch (error) {
      throw unavailable('decimals', error);
    }
  };
  const [symbol, name, decimals] = await settleInOrder<string | number>([
    () => readDisplayText('symbol', `TKN-${tokenId}`),
    () => readDisplayText('name', `Token #${tokenId}`),
    readDecimals,
  ]) as [string, string, number];
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new TokenRegistryReadError(`TOKEN_METADATA_INVALID:${tokenId}:decimals:${String(decimals)}`);
  }
  return { symbol, name, address: contractAddress, decimals, tokenId, tokenType: 0, externalTokenId };
};

const buildTokenRegistryInfo = async (
  deps: RpcReadDeps,
  tokenId: number,
  rawContractAddress: string,
  externalTokenId: bigint,
  rawTokenType: bigint,
  pinnedBlock?: PinnedBlockCall,
): Promise<JTokenInfo> => {
  if (rawContractAddress === ethers.ZeroAddress) {
    throw new TokenRegistryReadError(`TOKEN_REGISTRY_ENTRY_ADDRESS_INVALID:${tokenId}`);
  }
  const contractAddress = ethers.getAddress(rawContractAddress);
  if (Number(rawTokenType) === 0) {
    return readErc20TokenInfo(deps.provider, tokenId, contractAddress, externalTokenId, pinnedBlock);
  }
  return buildNonFungibleTokenInfo({
    tokenId,
    tokenType: rawTokenType,
    contractAddress,
    externalTokenId,
    entityRegistryAddress: await deps.entityRegistry.getAddress(),
  });
};

const readTokenRegistryEntry = async (deps: RpcReadDeps, tokenId: number): Promise<JTokenInfo> => {
  const [rawContractAddress, externalTokenId, rawTokenType] = await deps.depository._tokens(tokenId);
  return buildTokenRegistryInfo(deps, tokenId, rawContractAddress, externalTokenId, rawTokenType);
};

const TOKEN_PROOF_CHUNK_IDS = 80;
const INITIAL_TOKEN_PROOF_HINT_IDS = 16;
const ADDRESS_MASK = (1n << 160n) - 1n;
const EMPTY_CODE_HASH = ethers.keccak256('0x').toLowerCase();

const tokenEntrySlots = (tokenIds: readonly number[]): bigint[] =>
  tokenIds.flatMap(tokenId => {
    const id = BigInt(tokenId);
    return [depositoryTokenEntrySlot(id, 0n), depositoryTokenEntrySlot(id, 1n), depositoryTokenEntrySlot(id, 2n)];
  });

const readInitialTokenAnchorAndEntries = async (
  deps: RpcReadDeps,
  block: AuthenticatedTokenBlock,
  depositoryAddress: string,
) => {
  const sendRpc = deps.sendRpc;
  if (!sendRpc) throw new TokenRegistryReadError('TOKEN_REGISTRY_PROOF_DEPS_MISSING');
  const fail = (code: string, detail?: string): never => {
    throw new TokenRegistryReadError(`TOKEN_REGISTRY_PROOF_${code}${detail ? `:${detail}` : ''}`);
  };
  const address = ethers.getAddress(String(depositoryAddress ?? ''));
  const stateRoot = block.stateRoot;
  const countSlot = depositoryTokenCountSlot();
  const hintIds = Array.from({ length: INITIAL_TOKEN_PROOF_HINT_IDS }, (_, index) => index + 1);
  // Prove _tokens.length and the first 16 entries in one eth_getProof RTT.
  const proven = await readVerifiedGetProof(sendRpc, stateRoot, address, [countSlot, ...tokenEntrySlots(hintIds)], block.blockNumber);
  if (!proven.account || proven.account.codeHash.toLowerCase() === EMPTY_CODE_HASH) fail('CONTRACT_MISSING', address);
  const tokenCount = proven.storage.get(countSlot) ?? fail('SLOT_MISSING', 'tokens');
  if (tokenCount < 1n || tokenCount > BigInt(Number.MAX_SAFE_INTEGER)) fail('TOKEN_COUNT_INVALID', tokenCount.toString());
  const expectedCount = Number(tokenCount) - 1;
  const provenEntries = new Map<number, { contractAddress: string; externalTokenId: bigint; tokenType: bigint }>();
  const covered = Math.min(expectedCount, INITIAL_TOKEN_PROOF_HINT_IDS);
  for (let tokenId = 1; tokenId <= covered; tokenId += 1) {
    provenEntries.set(tokenId, decodeProvenTokenEntry(tokenId, proven.storage));
  }
  return {
    base: { address, blockNumber: block.blockNumber, authenticatedBlockHash: block.blockHash.toLowerCase(), stateRoot, tokenCount },
    provenEntries,
    nextStartId: covered + 1,
  };
};

const decodeProvenTokenEntry = (
  tokenId: number,
  storage: ReadonlyMap<bigint, bigint>,
): { contractAddress: string; externalTokenId: bigint; tokenType: bigint } => {
  const id = BigInt(tokenId);
  const word0 = storage.get(depositoryTokenEntrySlot(id, 0n));
  const word1 = storage.get(depositoryTokenEntrySlot(id, 1n));
  const word2 = storage.get(depositoryTokenEntrySlot(id, 2n));
  if (word0 === undefined || word1 === undefined || word2 === undefined) {
    throw new TokenRegistryReadError(`TOKEN_REGISTRY_PROOF_SLOT_MISSING:${tokenId}`);
  }
  if ((word0 >> 160n) !== 0n || (word2 >> 8n) !== 0n) {
    throw new TokenRegistryReadError(`TOKEN_REGISTRY_PROOF_WORD_INVALID:${tokenId}`);
  }
  return {
    contractAddress: ethers.getAddress(ethers.toBeHex(word0 & ADDRESS_MASK, 20)),
    externalTokenId: word1,
    tokenType: word2,
  };
};

const MAX_ERC20_BATCH_TOKENS = Math.floor(MAX_RPC_BATCH_CALLS / 3);

export const readBatchedErc20TokenInfos = async (
  sendRpcBatch: JsonRpcBatchSender,
  blockHash: string,
  entries: ReadonlyArray<{ tokenId: number; contractAddress: string; externalTokenId: bigint }>,
): Promise<Map<number, JTokenInfo>> => {
  const results = new Map<number, JTokenInfo>();
  const symbolData = ERC20_METADATA_INTERFACE.encodeFunctionData('symbol');
  const nameData = ERC20_METADATA_INTERFACE.encodeFunctionData('name');
  const decimalsData = ERC20_METADATA_INTERFACE.encodeFunctionData('decimals');
  for (let start = 0; start < entries.length; start += MAX_ERC20_BATCH_TOKENS) {
    const chunk = entries.slice(start, start + MAX_ERC20_BATCH_TOKENS);
    const batch: RpcBatchRequest[] = chunk.flatMap((entry, index) => {
      const baseId = index * 3;
      return [
        { id: baseId + 1, jsonrpc: '2.0', method: 'eth_call', params: [{ to: entry.contractAddress, data: symbolData }, { blockHash }] },
        { id: baseId + 2, jsonrpc: '2.0', method: 'eth_call', params: [{ to: entry.contractAddress, data: nameData }, { blockHash }] },
        { id: baseId + 3, jsonrpc: '2.0', method: 'eth_call', params: [{ to: entry.contractAddress, data: decimalsData }, { blockHash }] },
      ];
    });
    const responses = await sendRpcBatch(batch);
    for (let index = 0; index < chunk.length; index += 1) {
      const entry = chunk[index];
      if (!entry) throw new TokenRegistryReadError(`TOKEN_METADATA_ENTRY_MISSING:${start + index}`);
      const baseId = index * 3;
      const unavailable = (field: string, cause: unknown): TokenRegistryReadError => new TokenRegistryReadError(
        `TOKEN_METADATA_UNAVAILABLE:${entry.tokenId}:${field}:${cause instanceof Error ? cause.message : String(cause)}`, cause,
      );
      const decodeText = (id: number, field: string, placeholder: string): string => {
        const item = responses.get(id);
        if (!item) throw new RpcTransportUnavailableError(`TOKEN_METADATA_BATCH_RESPONSE_MISSING:${entry.tokenId}:${field}`);
        if (item.error) {
          const err = new RpcAnswerError(
            `TOKEN_METADATA_UNAVAILABLE:${entry.tokenId}:${field}:${String(item.error.message || 'unknown')}`,
          );
          if (isRpcExecutionFailure(err)) return placeholder;
          throw err;
        }
        if (!Object.hasOwn(item, 'result')) {
          throw new RpcTransportUnavailableError(`TOKEN_METADATA_BATCH_RESULT_MISSING:${entry.tokenId}:${field}`);
        }
        if (typeof item.result !== 'string' || !EVEN_HEX_RE.test(item.result)) {
          throw new RpcTransportUnavailableError(`ERC20_CALL_INVALID:${entry.tokenId}:${field}`);
        }
        try {
          return String(ERC20_METADATA_INTERFACE.decodeFunctionResult(field, item.result)[0]).trim() || placeholder;
        } catch {
          return placeholder;
        }
      };
      // Match readErc20TokenInfo order: symbol -> name -> decimals.
      const symbol = decodeText(baseId + 1, 'symbol', `TKN-${entry.tokenId}`);
      const name = decodeText(baseId + 2, 'name', `Token #${entry.tokenId}`);
      const decimalsItem = responses.get(baseId + 3);
      if (!decimalsItem) throw new RpcTransportUnavailableError(`TOKEN_METADATA_BATCH_RESPONSE_MISSING:${entry.tokenId}:decimals`);
      if (decimalsItem.error) {
        throw new RpcAnswerError(
          `TOKEN_METADATA_UNAVAILABLE:${entry.tokenId}:decimals:${String(decimalsItem.error.message || 'unknown')}`,
        );
      }
      if (!Object.hasOwn(decimalsItem, 'result')) {
        throw new RpcTransportUnavailableError(`TOKEN_METADATA_BATCH_RESULT_MISSING:${entry.tokenId}:decimals`);
      }
      if (typeof decimalsItem.result !== 'string' || !EVEN_HEX_RE.test(decimalsItem.result)) {
        throw new RpcTransportUnavailableError(`ERC20_CALL_INVALID:${entry.tokenId}:decimals`);
      }
      let decimals: number;
      try {
        decimals = Number(ERC20_METADATA_INTERFACE.decodeFunctionResult('decimals', decimalsItem.result)[0]);
      } catch (cause) {
        throw unavailable('decimals', cause);
      }
      if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255) {
        throw new TokenRegistryReadError(`TOKEN_METADATA_INVALID:${entry.tokenId}:decimals:${String(decimals)}`);
      }
      results.set(entry.tokenId, {
        symbol,
        name,
        address: entry.contractAddress,
        decimals,
        tokenId: entry.tokenId,
        tokenType: 0,
        externalTokenId: entry.externalTokenId,
      });
    }
  }
  return results;
};

const readAuthenticatedTokenRegistry = async (
  deps: RpcReadDeps,
  cached: { blockNumber: number; blockHash: string; tokens: readonly JTokenInfo[] } | null,
  refresh = false,
): Promise<{ blockNumber: number; blockHash: string; tokens: readonly JTokenInfo[] }> => {
  const sendRpc = deps.sendRpc;
  const readBlock = deps.readAuthenticatedTokenBlock;
  if (!sendRpc || !readBlock) {
    throw new TokenRegistryReadError('TOKEN_REGISTRY_PROOF_DEPS_MISSING');
  }
  const block = await readBlock(refresh);
  const { blockNumber, blockHash } = block;
  const depositoryAddress = await deps.depository.getAddress();
  const canPrefetchInitial = cached === null;
  const prefetched = canPrefetchInitial
    ? await readInitialTokenAnchorAndEntries(deps, block, depositoryAddress)
    : null;
  const base = prefetched
    ? prefetched.base
    : await readDepositoryAnchorBase({
        send: sendRpc,
        chainId: deps.config.chainId,
        depositoryAddress,
        blockNumber,
        authenticatedBlockHash: blockHash,
        ...(block.stateRoot ? { verifiedStateRoot: block.stateRoot } : {}),
        fail: (code, detail) => {
          throw new TokenRegistryReadError(`TOKEN_REGISTRY_PROOF_${code}${detail ? `:${detail}` : ''}`);
        },
      });
  const length = Number(base.tokenCount);
  if (!Number.isSafeInteger(length) || length < 1) {
    throw new TokenRegistryReadError(`TOKEN_REGISTRY_LENGTH_INVALID:${String(length)}`);
  }
  const expectedCount = length - 1;
  // Re-validate the full prefix whenever block continuity is not proven
  // (e.g., first read, lower/reorged block, or different block hash at same height).
  const sameBlock = cached !== null && cached.blockNumber === blockNumber && cached.blockHash.toLowerCase() === blockHash.toLowerCase();
  const current = sameBlock && expectedCount >= cached.tokens.length ? cached.tokens : [];
  if (expectedCount <= current.length) return { blockNumber, blockHash, tokens: current };
  const startId = current.length + 1;
  const tokenIds = Array.from({ length: expectedCount - current.length }, (_, index) => startId + index);
  const provenEntries = prefetched?.provenEntries ?? new Map<number, { contractAddress: string; externalTokenId: bigint; tokenType: bigint }>();
  const missingIds = prefetched ? tokenIds.filter(id => id >= prefetched.nextStartId) : tokenIds;
  for (let start = 0; start < missingIds.length; start += TOKEN_PROOF_CHUNK_IDS) {
    const chunkIds = missingIds.slice(start, start + TOKEN_PROOF_CHUNK_IDS);
    const slots = tokenEntrySlots(chunkIds);
    const proven = await readVerifiedGetProof(sendRpc, base.stateRoot, base.address, slots, blockNumber);
    if (!proven.account || proven.account.codeHash.toLowerCase() === EMPTY_CODE_HASH) {
      throw new TokenRegistryReadError(`TOKEN_REGISTRY_PROOF_CONTRACT_MISSING:${base.address}`);
    }
    for (const tokenId of chunkIds) {
      provenEntries.set(tokenId, decodeProvenTokenEntry(tokenId, proven.storage));
    }
  }
  const pinnedBlock: PinnedBlockCall = { sendRpc, blockHash };
  let batchedErc20: Map<number, JTokenInfo> | null = null;
  if (deps.sendRpcBatch) {
    const erc20Entries: Array<{ tokenId: number; contractAddress: string; externalTokenId: bigint }> = [];
    for (const tokenId of tokenIds) {
      const entry = provenEntries.get(tokenId);
      if (!entry) throw new TokenRegistryReadError(`TOKEN_REGISTRY_PROOF_ENTRY_MISSING:${tokenId}`);
      if (entry.contractAddress === ethers.ZeroAddress) {
        throw new TokenRegistryReadError(`TOKEN_REGISTRY_ENTRY_ADDRESS_INVALID:${tokenId}`);
      }
      if (Number(entry.tokenType) === 0) {
        erc20Entries.push({
          tokenId,
          contractAddress: ethers.getAddress(entry.contractAddress),
          externalTokenId: entry.externalTokenId,
        });
      }
    }
    if (erc20Entries.length > 0) {
      batchedErc20 = await readBatchedErc20TokenInfos(deps.sendRpcBatch, blockHash, erc20Entries);
    }
  }
  const added = await settleInOrder(tokenIds.map(tokenId => () => {
    const predecoded = batchedErc20?.get(tokenId);
    if (predecoded) return Promise.resolve(predecoded);
    const entry = provenEntries.get(tokenId);
    if (!entry) throw new TokenRegistryReadError(`TOKEN_REGISTRY_PROOF_ENTRY_MISSING:${tokenId}`);
    return buildTokenRegistryInfo(
      deps, tokenId, entry.contractAddress, entry.externalTokenId, entry.tokenType, pinnedBlock,
    );
  }));
  return { blockNumber, blockHash, tokens: [...current, ...added] };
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
  let cachedAuthTokenRegistry: { blockNumber: number; blockHash: string; tokens: readonly JTokenInfo[] } | null = null;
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
          if (refresh) {
            cachedTokenRegistry = [];
            cachedAuthTokenRegistry = null;
          }
          if (deps.config.mode !== 'tron' && deps.sendRpc && deps.readAuthenticatedTokenBlock) {
            cachedAuthTokenRegistry = await readAuthenticatedTokenRegistry(deps, cachedAuthTokenRegistry, refresh);
            cachedTokenRegistry = cachedAuthTokenRegistry.tokens;
            return cachedTokenRegistry.map(token => ({ ...token }));
          }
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
