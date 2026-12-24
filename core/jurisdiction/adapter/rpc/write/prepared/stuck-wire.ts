import type { Provider } from 'ethers';

import { decodeSignedEvmTransaction, type SignedEvmTransaction } from '../../../../../protocol/wire/tron-transaction';
import { suggestReplacementFees } from '../../../../../runtime/j-submit/evm/evm-fees';
import type { JAdapterConfig } from '../../../types';
import type { FeeOverrides } from '../../rpc-boundary';

/** How much more than the pending wire its replacement must offer, as the nodes of this chain are configured. */
export const replacementBumpBps = (config: Pick<JAdapterConfig, 'replacementMinimumBumpBps'>): number =>
  config.replacementMinimumBumpBps ?? Number(process.env['XLN_EVM_REPLACEMENT_BUMP_BPS'] ?? 1250);

export type StuckWire = Readonly<{ nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;

/**
 * The oldest pending wire of this payer that competes for the same Entity nonce, with the fees that replace it.
 * Counterexample: an underpriced batch waits at payer nonce 7 and a dispute answer is signed at 8. The chain takes 8
 * only after 7, so the answer misses its deadline. The contract runs one batch per Entity nonce, so the answer loses
 * nothing when it takes nonce 7. A wire that the node no longer has leaves its nonce free for ordinary allocation.
 */
export const findStuckWire = async (input: Readonly<{
  provider: Pick<Provider, 'getTransaction'>;
  payer: string;
  wires: readonly string[];
  minimumBumpBps: number;
  maxFeePerGasWei: bigint;
}>): Promise<StuckWire | null> => {
  let stuck: SignedEvmTransaction | null = null;
  for (const raw of input.wires) {
    const wire = decodeSignedEvmTransaction(raw);
    if (wire.from.toLowerCase() !== input.payer.toLowerCase()) continue;
    const known = await input.provider.getTransaction(wire.hash);
    if (!known || known.blockNumber !== null) continue;
    if (!stuck || wire.nonce < stuck.nonce
      || (wire.nonce === stuck.nonce && (wire.maxFeePerGas ?? 0n) > (stuck.maxFeePerGas ?? 0n))) stuck = wire;
  }
  if (!stuck) return null;
  const fees = suggestReplacementFees(stuck, {}, input.minimumBumpBps);
  // Above the payer's cap nothing may replace it, so the batch waits behind it as any other transaction does.
  return fees.maxFeePerGas > input.maxFeePerGasWei ? null : { nonce: stuck.nonce, ...fees };
};

const higher = (a: bigint, b: bigint): bigint => a > b ? a : b;

/** The node replaces a pending transaction only when both of its fees rise. */
export const raiseFees = (fees: FeeOverrides, stuck: StuckWire | null): FeeOverrides => stuck ? {
  maxFeePerGas: higher(fees.maxFeePerGas ?? 0n, stuck.maxFeePerGas),
  maxPriorityFeePerGas: higher(fees.maxPriorityFeePerGas ?? 0n, stuck.maxPriorityFeePerGas),
} : fees;
