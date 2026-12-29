import { ethers } from 'ethers';
import { BATCH_ABI, type ProofBodyStruct } from './proof-body';

const batchType = ethers.ParamType.from(BATCH_ABI);
const coder = ethers.AbiCoder.defaultAbiCoder();

export type ProofBodyPayment = Readonly<{ hash: string; revealedUntil: bigint }>;

/** The hash-locked payments that our own clause contract settles for this body. Clauses of other contracts are not ours. */
export const proofBodyPayments = (body: Pick<ProofBodyStruct, 'transformers'>, clauseEvaluator: string): ProofBodyPayment[] =>
  body.transformers
    .filter(clause => String(clause.transformerAddress).toLowerCase() === clauseEvaluator.toLowerCase())
    .flatMap(clause => {
      const { payment } = coder.decode([batchType], clause.encodedBatch)[0] as {
        payment: readonly { hash: string; revealedUntilTimestamp: bigint }[];
      };
      return payment.map(({ hash, revealedUntilTimestamp }) => ({
        hash: hash.toLowerCase(), revealedUntil: BigInt(revealedUntilTimestamp),
      }));
    });
