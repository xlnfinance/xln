import type { JAdapterConfig } from './types';

/** XLNC QBFT test network uses the production contract stack and explicit signing. */
export const XLNC_CHAIN_ID = 391337;
/** Reserved for the separate mainnet deployment. This id never grants test privileges. */
export const XLNC_MAINNET_CHAIN_ID = 2050;

/** A launch announcement for XLNC needs an explicit active status before clients may use it. */
export function catalogStatus(chainId: unknown, status: unknown): string {
  // Inactive announcements can be incomplete. An active deployment always needs a numeric identity.
  const explicit = typeof status === 'string' ? status.trim().toLowerCase() : undefined;
  if (explicit === 'pending' || explicit === 'disabled') return explicit;
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) return 'invalid';
  if (status === undefined || status === null) return chainId === XLNC_MAINNET_CHAIN_ID ? 'pending' : 'active';
  return explicit ?? 'invalid';
}

/**
 * Chain ids of the networks that anybody starts with the same scripts (`bun run jurisdiction:new`).
 * The id is the one fact about a chain that every wallet, hub and signed record already holds, so it
 * also says which header rules apply: no node can choose them, and no stored format needs a new field.
 */
export const XLNC_NETWORK_IDS = { first: 3_913_370_000, last: 3_913_379_999 } as const;
export const isXlncKindChainId = (chainId: number): boolean =>
  chainId === XLNC_CHAIN_ID || chainId === XLNC_MAINNET_CHAIN_ID ||
  (chainId >= XLNC_NETWORK_IDS.first && chainId <= XLNC_NETWORK_IDS.last);
/**
 * Constitutional block gas limit. The XLNC client rejects every header that carries another value
 * (ops/xlnc/client/consensus.patch); the growth rule is in docs/xlnc-soft-mainnet.md.
 */
export const XLNC_GAS_LIMIT = 10_000_000;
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
  // The isolated fixed-limit client is pinned. Mainnet follows the latest block after each gas vote.
  [XLNC_CHAIN_ID, BigInt(XLNC_GAS_LIMIT)],
]);

/**
 * Invariant: no transaction asks for more gas than this, and the table holds
 * only caps that are confirmed. A listed chain is held to its published rule
 * or to the latest block, whichever is smaller. An unlisted chain is held to
 * the gas limit of its latest block and to nothing lower: no rule is assumed
 * for a chain that has not published one.
 * Counterexample: Polygon has a 30M block and no per-transaction rule. Holding
 * it to EIP-7825 refused a 20M dispute response that the chain would execute.
 * Every sender reads the block from the chain it is connected to.
 */
export const transactionGasCap = (chainId: number, blockGasLimit: bigint): bigint => {
  if (blockGasLimit <= 0n) throw new Error(`J_BLOCK_GAS_LIMIT_INVALID:${blockGasLimit}`);
  const published = TRANSACTION_GAS_CAPS.get(chainId);
  return published !== undefined && published < blockGasLimit ? published : blockGasLimit;
};

/**
 * The most gas a watchtower asks for a transformer counter-dispute: the size
 * Account admission bounds a dispute to (DisputeGasAdmission.t.sol). It is a
 * budget of the protocol, not a rule of any chain, so the chain's own cap
 * still applies on top of it. Native TRON requests it as energy under the
 * signer's fee limit.
 */
export const DISPUTE_GAS_CEILING = EIP_7825_GAS_CAP;

/** The gas limit field of a raw eth_getBlockByNumber answer; a block that reports none cannot bound a transaction. */
export const blockGasLimitOf = (block: unknown): bigint => {
  const raw = typeof block === 'object' && block !== null ? (block as { gasLimit?: unknown }).gasLimit : undefined;
  if (typeof raw !== 'string' || !/^0x[0-9a-f]+$/i.test(raw)) {
    throw new Error(`J_CHAIN_BLOCK_GAS_LIMIT_INVALID:${String(raw)}`);
  }
  return BigInt(raw);
};

/**
 * Invariant: no signed EVM transaction is broadcast with a gas limit above the
 * cap of the chain it is signed for. This is the last check before the node
 * sees the bytes (XlnJsonRpcProvider.broadcastTransaction), so it also holds
 * for a send whose gas limit the signer filled in from the node's own estimate.
 */
export const assertGasLimitWithinCap = (
  { gasLimit, chainId, blockGasLimit }: Readonly<{ gasLimit: bigint; chainId: number; blockGasLimit: bigint }>,
): void => {
  const cap = transactionGasCap(chainId, blockGasLimit);
  if (gasLimit > cap) throw new Error(`J_GAS_LIMIT_OVER_CAP:gasLimit=${gasLimit}:cap=${cap}:chainId=${chainId}`);
};

/** The margin every sender adds to a gas estimate, in basis points of the estimate. */
export const GAS_HEADROOM_BPS = 12_000;

export const applyGasHeadroom = (value: bigint, headroomBps: number): bigint =>
  (value * BigInt(headroomBps) + 9_999n) / 10_000n;

/**
 * Invariant: estimate <= gas limit <= cap for every transaction that is sent.
 * Headroom and the floor are margins above the estimate, so clamping them to
 * the cap is safe. Clamping below the estimate is not: the transaction would
 * run out of gas after it was paid for. An estimate over the cap is therefore
 * refused by name before anything is sent, never cut.
 * Counterexample: an XLNC block holds 6,000,000 gas. An ordinary batch
 * estimated at 5,200,000 asked for 6,240,000 with headroom and no validator
 * could include it; a dispute estimated at 7,000,000 was cut to 6,000,000 and
 * would have reverted out of gas.
 */
export const gasLimitWithinCap = (
  { estimate, cap, headroomBps = GAS_HEADROOM_BPS, floor = 0n }:
    Readonly<{ estimate: bigint; cap: bigint; headroomBps?: number; floor?: bigint }>,
): bigint => {
  if (!Number.isInteger(headroomBps) || headroomBps < 10_000) {
    throw new Error(`J_GAS_HEADROOM_INVALID:${headroomBps}`);
  }
  if (estimate <= 0n) throw new Error(`J_GAS_ESTIMATE_INVALID:${estimate}`);
  if (estimate > cap) throw new Error(`J_GAS_ESTIMATE_OVER_CAP:estimate=${estimate}:cap=${cap}`);
  const padded = applyGasHeadroom(estimate, headroomBps);
  const wanted = padded < floor ? floor : padded;
  return wanted > cap ? cap : wanted;
};

/** Local EVM chains where development-only contract methods are allowed. */
export const DEV_CHAIN_IDS = new Set<number>([31337, 31338]);

/** Chains whose assets carry no value: local development, XLNC testnet and public testnets (Sepolia, Base Sepolia, TRON Nile, Tempo Moderato). */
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

// The desktop adapter canonicalizes 127.0.0.1 to localhost. Those aliases
// must match the primary and cannot be counted as separate providers.
export const rpcEndpointIdentity = (value: string): string => {
  const url = new URL(value);
  if (url.hostname === '127.0.0.1' || url.hostname === '[::1]') url.hostname = 'localhost';
  return url.href;
};
