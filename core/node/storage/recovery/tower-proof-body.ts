import type { TowerProofBody } from './bundle/types';
import { decodeInt512 } from '../../../protocol/crypto/abi-money';
import {
  requireArray,
  requireBigInt,
  requireBoundaryRecord,
  requireString,
} from '../../../protocol/boundary-validation';

const requireResponseSeconds = (value: unknown, path: string): bigint => {
  const seconds = typeof value === 'bigint'
    ? value
    : Number.isSafeInteger(value)
      ? BigInt(value as number)
      : (() => { throw new Error(`TOWER_PROOF_BODY_UINT32_REQUIRED:${path}`); })();
  if (seconds < 0n || seconds > 0xffff_ffffn) {
    throw new Error(`TOWER_PROOF_BODY_RESPONSE_SECONDS_INVALID:${path}`);
  }
  return seconds;
};

const field = (path: string): string => `TOWER_PROOF_BODY_FIELD_INVALID:${path}`;

/**
 * Normalize a freshly rebuilt frozen-state ProofBody before giving it to a
 * watchtower. Solidity `uint32` fields are numbers in the generated struct;
 * the encrypted tower payload stores them as bigint with the other ABI ints.
 * Offdeltas cross this boundary as exact Int512 ABI limbs; the encrypted
 * remedy retains its canonical scalar bigint wire format for the tower.
 *
 * A watchtower must never sign or publish an object merely because it resembles
 * a Solidity ProofBody: every field is checked after the frozen hash matched.
 */
export const decodeTowerProofBody = (value: unknown): TowerProofBody => {
  const body = requireBoundaryRecord(value, field('root'));
  const leftResponseSeconds = requireResponseSeconds(body['leftResponseSeconds'], 'leftResponseSeconds');
  const rightResponseSeconds = requireResponseSeconds(body['rightResponseSeconds'], 'rightResponseSeconds');
  if (leftResponseSeconds + rightResponseSeconds > 365n * 24n * 60n * 60n) {
    throw new Error('TOWER_PROOF_BODY_RESPONSE_TOTAL_INVALID');
  }
  return {
    watchSeed: requireString(body['watchSeed'], field('watchSeed')),
    leftResponseSeconds,
    rightResponseSeconds,
    offdeltas: requireArray(body['offdeltas'], field('offdeltas')).map(decodeInt512),
    tokenIds: requireArray(body['tokenIds'], field('tokenIds'))
      .map((item, index) => requireBigInt(item, field(`tokenIds.${index}`))),
    transformers: requireArray(body['transformers'], field('transformers')).map((rawTransformer, index) => {
      const at = `transformers.${index}`;
      const transformer = requireBoundaryRecord(rawTransformer, field(at));
      return {
        transformerAddress: requireString(transformer['transformerAddress'], field(`${at}.transformerAddress`)),
        encodedBatch: requireString(transformer['encodedBatch'], field(`${at}.encodedBatch`)),
        allowances: requireArray(transformer['allowances'], field(`${at}.allowances`)).map((rawAllowance, row) => {
          const rowAt = `${at}.allowances.${row}`;
          const allowance = requireBoundaryRecord(rawAllowance, field(rowAt));
          return {
            deltaIndex: requireBigInt(allowance['deltaIndex'], field(`${rowAt}.deltaIndex`)),
            rightAllowance: requireBigInt(allowance['rightAllowance'], field(`${rowAt}.rightAllowance`)),
            leftAllowance: requireBigInt(allowance['leftAllowance'], field(`${rowAt}.leftAllowance`)),
          };
        }),
      };
    }),
  };
};
