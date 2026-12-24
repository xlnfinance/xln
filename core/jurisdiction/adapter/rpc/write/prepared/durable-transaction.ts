import { validatePreparedTransaction } from '../../../../../protocol/wire/tron-transaction';
import type { Signer, TransactionRequest } from 'ethers';

import type {
  JPreparedTransaction,
  JPreparedTransactionAcceptance,
} from '../../../types';
import type { SignerNonceSequencer } from '../rpc-transaction-sequencer';
import type { StuckWire } from './stuck-wire';

export { validatePreparedTransaction };

type DurableTransactionDeps = Readonly<{
  signer: Signer;
  nativeTron: boolean;
  request: Readonly<{ to: string; data: string; value: bigint }>;
  accept: (prepared: JPreparedTransaction) => Promise<JPreparedTransactionAcceptance>;
  sequencer: SignerNonceSequencer;
  /** A pending wire that this transaction takes the payer nonce of. */
  findStuck?: () => Promise<StuckWire | null>;
  buildOverrides: (stuck: StuckWire | null) => Promise<TransactionRequest>;
}>;

/** Hold one EOA nonce until the exact signed bytes are durably accepted. */
export const prepareDurableTransaction = async (
  deps: DurableTransactionDeps,
): Promise<JPreparedTransaction> => deps.sequencer.runFor(deps.signer, async () => {
  let prepared: JPreparedTransaction;
  try {
    const stuck = await deps.findStuck?.() ?? null;
    const transactionNonce = stuck?.nonce ?? await deps.sequencer.allocateFor(deps.signer);
    const overrides = await deps.buildOverrides(stuck);
    // Native TRON skips EVM nonce/EIP-1559 population but must preserve the
    // preflight gasLimit (with Energy headroom) when signing durable batches.
    const populated = deps.nativeTron
      ? { ...deps.request, ...(overrides.gasLimit !== undefined ? { gasLimit: overrides.gasLimit } : {}) }
      : await deps.signer.populateTransaction({
          ...deps.request,
          nonce: transactionNonce,
          ...overrides,
        });
    const rawTransaction = (await deps.signer.signTransaction(populated)).toLowerCase();
    const transactionHash = validatePreparedTransaction(rawTransaction, {
      ...deps.request, nativeTron: deps.nativeTron, from: await deps.signer.getAddress(), nonce: transactionNonce,
      ...('chainId' in populated && populated.chainId != null ? { chainId: BigInt(populated.chainId) } : {}),
    });
    prepared = { rawTransaction, transactionHash, transactionNonce };
  } catch (error) {
    await deps.sequencer.resetFor(deps.signer);
    throw error;
  }

  let acceptance: JPreparedTransactionAcceptance;
  try {
    acceptance = await deps.accept(prepared);
  } catch (error) {
    await deps.sequencer.poisonFor(deps.signer, error);
    throw error;
  }
  if (acceptance === 'accepted') return prepared;
  if (acceptance === 'rejected') {
    await deps.sequencer.resetFor(deps.signer);
    throw new Error('DURABLE_TRANSACTION_ACCEPTANCE_REJECTED');
  }
  const error = new Error(`DURABLE_TRANSACTION_ACCEPTANCE_INVALID:${String(acceptance)}`);
  await deps.sequencer.poisonFor(deps.signer, error);
  throw error;
});
