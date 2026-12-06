import { DEV_CHAIN_IDS } from '../chain-ids';
import type { JAdapterConfig } from '../types';

const DEFAULT_EVM_FINALITY_DEPTH_BY_CHAIN = new Map<number, number>([
  [1, 12], // Ethereum Mainnet (~144s)
  [137, 64], // Polygon PoS (~128s checkpoint safety)
  [56, 15], // BNB Chain (~45s fast finality)
  [42161, 4], // Arbitrum One L2
  [10, 4], // Optimism L2
  [11155111, 2], // Ethereum Sepolia testnet
  [84532, 2], // Base Sepolia testnet
  [42431, 2], // Tempo Moderato testnet
]);

const CONSERVATIVE_UNKNOWN_EVM_FINALITY_DEPTH = 12;

export const resolveRpcFinalityDepth = (
  config: JAdapterConfig,
  scenarioMode: boolean,
): number => {
  if (config.confirmationDepth !== undefined &&
      (!Number.isSafeInteger(config.confirmationDepth) || config.confirmationDepth < 0)) {
    throw new RangeError(`RPC_CONFIRMATION_DEPTH_INVALID:${config.confirmationDepth}`);
  }
  if (scenarioMode || DEV_CHAIN_IDS.has(config.chainId)) return 0;
  if (config.confirmationDepth !== undefined) {
    const depth = config.confirmationDepth;
    if (config.mode === 'tron' && depth !== 0) {
      throw new Error('TRON_CONFIRMATION_DEPTH_FORBIDDEN: use the SolidityNode solidified head');
    }
    return depth;
  }
  if (config.mode === 'tron') return 0;
  return DEFAULT_EVM_FINALITY_DEPTH_BY_CHAIN.get(config.chainId) ?? CONSERVATIVE_UNKNOWN_EVM_FINALITY_DEPTH;
};
