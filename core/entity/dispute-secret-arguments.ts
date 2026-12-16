import { ethers } from 'ethers';
import { BATCH_ABI, type ProofBodyStruct } from '../protocol/dispute/proof-body';
import {
  CLAUSE_EVALUATOR_ARGS_ABI_TYPE,
  encodeClauseEvaluatorArgs,
  wrapTransformerArgs,
  type SwapFillArg,
} from '../protocol/dispute/arguments';
import { collectKnownDisputeSecretsForHashlocks } from './dispute-arguments';
import type { PaybookEntry } from './types';

const coder = ethers.AbiCoder.defaultAbiCoder();
const batchType = ethers.ParamType.from(BATCH_ABI);

// The authenticated body owns clause positions. A retained N8 HTLC can pay
// Alice only if her unpublished preimage reaches the finalizer arguments;
// neither N7 positions nor Bob's start-time arguments authorize that evidence.
export const refreshDisputeSecretArguments = (
  body: ProofBodyStruct,
  existing: string,
  readEntry: (hashlock: string) => PaybookEntry | undefined,
  counterparty: string,
  clauseEvaluator: string,
): string => {
  const previous: readonly string[] = existing === '0x' ? [] : coder.decode(['bytes[]'], existing)[0];
  let changed = false;
  const clauses = body.transformers.map((clause, index) => {
    const original = previous[index] ?? '0x';
    if (String(clause.transformerAddress).toLowerCase() !== clauseEvaluator.toLowerCase()) return original;
    const batch = coder.decode([batchType], clause.encodedBatch)[0];
    const hashlocks = Array.from(batch.payment as readonly { hash: string }[], payment => payment.hash);
    const known = collectKnownDisputeSecretsForHashlocks(hashlocks, readEntry, counterparty);
    if (known.length === 0) return original;
    const decoded = original === '0x'
      ? { swapFills: [] as SwapFillArg[], secrets: [] as string[] }
      : coder.decode([CLAUSE_EVALUATOR_ARGS_ABI_TYPE], original)[0];
    const swapFills: SwapFillArg[] = Array.from(decoded.swapFills, (fill: { give: bigint; want: bigint }) => ({
      give: BigInt(fill.give),
      want: BigInt(fill.want),
    }));
    const secrets = [...new Set<string>([...decoded.secrets, ...known].map(secret => secret.toLowerCase()))];
    changed = true;
    return encodeClauseEvaluatorArgs(swapFills, secrets);
  });
  return changed ? wrapTransformerArgs(clauses) : existing;
};
