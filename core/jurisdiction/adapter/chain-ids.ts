import type { JAdapterConfig } from './types';

/** XLNC QBFT test network uses the production contract stack and explicit signing. */
export const XLNC_CHAIN_ID = 391337;
/**
 * Constitutional block gas limit. The XLNC client rejects every header that carries another value
 * (ops/xlnc/client/consensus.patch); the growth rule is in docs/xlnc-soft-mainnet.md.
 */
export const XLNC_GAS_LIMIT = 10_000_000;
export const XLNC_RPC_PORTS = [19451, 19452, 19453, 19454, 19455] as const;

/** Only the isolated full-node launchers have addresses in this profile. */
export const isXlncLocalRpc = (url: string): boolean =>
  XLNC_RPC_PORTS.some(port => url === `http://127.0.0.1:${port}` || url === `http://127.0.0.1:${port}/`);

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
