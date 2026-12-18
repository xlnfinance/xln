import type { JAdapterConfig } from './types';

/** XLNC QBFT test network uses the production contract stack and explicit signing. */
export const XLNC_CHAIN_ID = 391337;
export const XLNC_GAS_LIMIT = 6_000_000;
export const XLNC_RPC_PORTS = [19451, 19452, 19453, 19454, 19455] as const;

/** Only the isolated full-node launchers have addresses in this profile. */
export const isXlncLocalRpc = (url: string): boolean =>
  XLNC_RPC_PORTS.some(port => url === `http://127.0.0.1:${port}` || url === `http://127.0.0.1:${port}/`);

const EIP_7825_GAS_CAP = 1n << 24n;
const TEMPO_GAS_CAP = 30_000_000n;

/**
 * Published per-transaction gas rules by chain id. Every entry cites the rule
 * that sets it. A chain is absent when no primary source confirms a cap that
 * is live there (Arbitrum and Polygon: only proposals were found).
 */
export const TRANSACTION_GAS_CAPS: ReadonlyMap<number, bigint> = new Map([
  // Ethereum mainnet and Sepolia: https://eips.ethereum.org/EIPS/eip-7825
  [1, EIP_7825_GAS_CAP],
  [11155111, EIP_7825_GAS_CAP],
  // Base mainnet and Sepolia: https://docs.base.org/base-chain/specs/upgrades/azul/exec-engine
  [8453, EIP_7825_GAS_CAP],
  [84532, EIP_7825_GAS_CAP],
  // BNB Smart Chain (BEP-652): https://docs.bnbchain.org/announce/mendel-bsc/
  [56, EIP_7825_GAS_CAP],
  // Tempo mainnet and Moderato (TIP-1010): https://tips.sh/1010
  [4217, TEMPO_GAS_CAP],
  [42431, TEMPO_GAS_CAP],
  // XLNC has no separate rule: one transaction may fill the genesis block limit (tools/xlnc/network.ts).
  [XLNC_CHAIN_ID, BigInt(XLNC_GAS_LIMIT)],
]);

/**
 * Invariant: no deployment or dispute transaction asks for more gas than this.
 * A listed chain uses its published rule. An unlisted chain is held to
 * EIP-7825: the smallest published rule, and the one Account admission sizes
 * a dispute for (DisputeGasAdmission.t.sol). A caller that has read the latest
 * block passes its gas limit, and the cap never exceeds that block.
 * Dispute submission passes none: it clamps an estimate inside a synchronous
 * function, and a chain whose block is smaller than the cap rejects the
 * transaction itself.
 */
export const transactionGasCap = (chainId: number, blockGasLimit?: bigint): bigint => {
  const published = TRANSACTION_GAS_CAPS.get(chainId) ?? EIP_7825_GAS_CAP;
  return blockGasLimit !== undefined && blockGasLimit < published ? blockGasLimit : published;
};

/** Local EVM chains where development-only contract methods are allowed. */
export const DEV_CHAIN_IDS = new Set<number>([31337, 31338]);

/** Chains whose assets carry no value: local development, XLNC and public testnets (Sepolia, Base Sepolia, TRON Nile, Tempo Moderato). */
export const VALUELESS_CHAIN_IDS = new Set<number>([...DEV_CHAIN_IDS, XLNC_CHAIN_ID, 11155111, 84532, 3448148188, 42431]);

const LOOPBACK_RPC_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The development key is public, so it can pay only a node no one else can
 * reach. A watch-only Runtime on a shared endpoint (a hosted wallet) submits
 * with its own Entity signer, as on any other chain.
 */
export const sponsorsWithPublicDevKey = (config: JAdapterConfig): boolean => {
  if (!DEV_CHAIN_IDS.has(config.chainId)) return false;
  if (!config.watchOnly || config.mode === 'browservm') return true;
  try {
    return LOOPBACK_RPC_HOSTS.has(new URL(config.rpcUrl ?? '').hostname);
  } catch {
    return false;
  }
};

/** TRON networks exposed through the shared JAdapter interface. */
export const TRON_CHAIN_IDS = new Set<number>([728126428, 3448148188]);

export const isTronChainId = (chainId: number): boolean => TRON_CHAIN_IDS.has(chainId);
