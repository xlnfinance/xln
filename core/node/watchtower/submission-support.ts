import type { JsonRpcProvider, Signer, Wallet } from 'ethers';
import { isTronChainId } from '../../jurisdiction/adapter/chain-ids';
import { createTronSigner } from '../../jurisdiction/adapter/operations/tron-signer';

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
  tronFullHost?: string;
  tronSolidityHost?: string;
  tronApiKey?: string;
}>;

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
  if (!isTronChainId(params.chainId)) {
    return params.towerWallet.connect(params.provider);
  }
  const fullHost = params.tronFullHost ?? process.env['XLN_WATCHTOWER_TRON_FULL_HOST'];
  const solidityHost = params.tronSolidityHost ?? process.env['XLN_WATCHTOWER_TRON_SOLIDITY_HOST'];
  const apiKey = params.tronApiKey ?? process.env['TRON_PRO_API_KEY'];
  return createTronSigner({
    provider: params.provider,
    privateKey: params.towerWallet.privateKey,
    rpcUrl: params.rpcUrl,
    ...(fullHost ? { fullHost } : {}),
    ...(solidityHost ? { solidityHost } : {}),
    ...(apiKey ? { apiKey } : {}),
  });
};
