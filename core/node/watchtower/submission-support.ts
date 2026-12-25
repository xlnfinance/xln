import type { JsonRpcProvider, Signer, Wallet } from 'ethers';
import { isTronChainId } from '../../jurisdiction/adapter/chain-ids';
import { createTronSigner } from '../../jurisdiction/adapter/operations/tron-signer';

/**
 * The sweep is serial: one RPC that never answers stalled it for every other
 * appointment, so every chain call of a sweep is bounded.
 */
export const withWatchtowerRpcTimeout = async <T>(
  promise: Promise<T>,
  label: string,
  timeoutMs: number,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}_TIMEOUT:${timeoutMs}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/**
 * Validate that a chain can execute watchtower counter-disputes.
 * EVM chains sign via ethers Wallet; native TRON chains sign and broadcast
 * through the canonical `TronSigner` (`triggerSmartContract` + Protobuf
 * `broadcasthex`) using the same secp256k1 tower private key.
 */
export const assertWatchtowerSubmissionSupported = (chainId: number): void => {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error(`WATCHTOWER_CHAIN_ID_INVALID:${String(chainId)}`);
  }
};

export type WatchtowerSignerParams = Readonly<{
  chainId: number;
  rpcUrl: string;
  provider: JsonRpcProvider;
  towerWallet: Wallet;
  /** Operator-trusted TVM chain ids (self-hosted private chains); never taken from an appointment. */
  tronChainIds?: readonly number[];
  tronFullHost?: string;
  tronSolidityHost?: string;
  tronApiKey?: string;
}>;

/**
 * Operator configuration, not appointment data: a client-supplied `watch.chainId`
 * must never choose the signing scheme. Public TRON networks are built in; a
 * self-hosted TVM chain is declared by the tower operator. A malformed list is
 * a loud startup/sweep error because a wrong scheme would sign an EVM
 * transaction for a TVM node and silently fail to defend an offline wallet.
 */
export const parseWatchtowerTronChainIds = (raw: string | undefined): readonly number[] =>
  String(raw ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => {
      const chainId = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(chainId) || chainId <= 0) {
        throw new Error(`WATCHTOWER_TRON_CHAIN_ID_INVALID:${value}`);
      }
      return chainId;
    });

/** Whether the tower signs for this chain as native TRON: a built-in network or one the operator declared. */
export const isWatchtowerTronChain = (chainId: number, tronChainIds?: readonly number[]): boolean =>
  isTronChainId(chainId)
  || (tronChainIds ?? parseWatchtowerTronChainIds(process.env['XLN_WATCHTOWER_TRON_CHAIN_IDS'])).includes(chainId);

/**
 * Build the chain-appropriate signer for `Depository.watchtowerCounterDispute`.
 * On native TRON, `TronSigner` verifies that the derived TRON address equals
 * `towerWallet.address`, binds TAPOS headers, enforces `TRON_MAX_FEE_LIMIT_SUN`,
 * and broadcasts the signed Protobuf wire via `broadcasthex`.
 */
export const createWatchtowerSigner = async (
  params: WatchtowerSignerParams,
): Promise<Signer> => {
  assertWatchtowerSubmissionSupported(params.chainId);
  if (!isWatchtowerTronChain(params.chainId, params.tronChainIds)) {
    return params.towerWallet.connect(params.provider);
  }
  const fullHost = params.tronFullHost ?? process.env['XLN_WATCHTOWER_TRON_FULL_HOST'];
  const solidityHost = params.tronSolidityHost ?? process.env['XLN_WATCHTOWER_TRON_SOLIDITY_HOST'];
  const apiKey = params.tronApiKey ?? (typeof process !== 'undefined' ? (process.env['TRONGRID_API_KEY'] || process.env['TRON_PRO_API_KEY']) : undefined);
  return createTronSigner({
    provider: params.provider,
    privateKey: params.towerWallet.privateKey,
    rpcUrl: params.rpcUrl,
    ...(fullHost ? { fullHost } : {}),
    ...(solidityHost ? { solidityHost } : {}),
    ...(apiKey ? { apiKey } : {}),
  });
};
