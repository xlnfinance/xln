import { requireBoundaryRecord, requireExactBoundaryKeys } from '../../../../protocol/boundary/boundary-primitives';
import { validateEvmFeeLimits } from '../../../../runtime/j-submit/evm/evm-fee-authorization';

type Fees = Readonly<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
export type JourneyFees = Readonly<{ source: Fees; target: Fees; cover: Fees }>;

export const readJourneyFeeCeilings = (json: string): JourneyFees => {
  const record = requireBoundaryRecord(JSON.parse(json), 'HOSTED_JOURNEY_FEE_CEILINGS');
  requireExactBoundaryKeys(record, ['source', 'target', 'cover'], [], 'HOSTED_JOURNEY_FEE_CEILING_FIELDS');
  const read = (value: unknown) => {
    const limits = validateEvmFeeLimits(value);
    const maxFeePerGas = BigInt(limits.maxFeePerGasWei);
    if (maxFeePerGas <= 0n) throw new Error('HOSTED_JOURNEY_MAX_FEE_INVALID');
    return { maxFeePerGas, maxPriorityFeePerGas: BigInt(limits.maxPriorityFeePerGasWei) };
  };
  return { source: read(record['source']), target: read(record['target']), cover: read(record['cover']) };
};

export const journeyFeeEstimate = ({ maxFeePerGas, maxPriorityFeePerGas }: Fees): Fees => ({
  maxFeePerGas,
  maxPriorityFeePerGas,
});

export const withinJourneyFees = (live: Fees, ceiling: Fees) =>
  live.maxFeePerGas <= ceiling.maxFeePerGas && live.maxPriorityFeePerGas <= ceiling.maxPriorityFeePerGas;
