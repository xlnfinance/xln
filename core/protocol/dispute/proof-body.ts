import { INT512_ABI_COMPONENTS, SIGNED_AMOUNT_ABI_COMPONENTS } from '../crypto/abi-money';

/**
 * ProofBody Types - ABI-compatible types for dispute proofs
 *
 * Re-exports typechain-generated types and adds runtime-specific interfaces.
 * These types MUST match Solidity structs exactly for on-chain dispute resolution.
 *
 * Reference: Types.sol, ClauseEvaluator.sol
 */

// Re-export typechain types for external use
export type { ProofBodyStruct } from '../../../jurisdictions/typechain-types/Depository.sol/Depository.ts';

// Import for internal use
import type { ProofBodyStruct } from '../../../jurisdictions/typechain-types/Depository.sol/Depository.ts';

/**
 * Runtime-friendly ProofBody (uses native types, not BigNumberish)
 * Converted to ProofBodyStruct for ABI encoding
 */
export interface RuntimeProofBody {
  watchSeed: string; // bytes32 - bilateral account seed revealed by dispute start
  leftResponseSeconds: number; // uint32 - frozen left-side response window, seconds
  rightResponseSeconds: number; // uint32 - frozen right-side response window, seconds
  offdeltas: bigint[]; // signed Int512 domain - bilateral offdelta per token
  tokenIds: number[]; // uint256[] - sorted ascending
  transformers: RuntimeTransformerClause[];
}

/**
 * Runtime-friendly TransformerClause
 */
export type RuntimeTransformerClause = RuntimeTypedTransformerClause | RuntimeEncodedTransformerClause;

interface RuntimeTypedTransformerClause {
  transformerAddress: string; // ClauseEvaluator contract address
  batch: RuntimeBatch; // Decoded batch (not encoded bytes)
  allowances: RuntimeAllowance[];
}

interface RuntimeEncodedTransformerClause {
  transformerAddress: string;
  encodedBatch: string; // Opaque bytes for custom transformer deployments
  allowances: RuntimeAllowance[];
}

/**
 * Runtime-friendly stock programs (HTLCs, swaps, pulls and savings)
 */
export interface RuntimeBatch {
  payments: RuntimePayment[];
  swaps: RuntimeSwap[];
  pulls: RuntimePull[];
  loans: RuntimeTermLoan[];
}

export interface RuntimeTermLoan {
  deltaIndex: number;
  creditorIsLeft: boolean;
  principal: bigint;
  interestBps: number;
  openedAt: number;
  accruedAt: number;
  accruedInterest: bigint;
  interestRemainder: bigint;
  termMs: number;
  lateMs: number;
}

/**
 * Runtime-friendly Payment (HTLC)
 * Maps to ClauseEvaluator.PaymentStruct
 */
export interface RuntimePayment {
  deltaIndex: number; // Index in tokenIds array
  amount: bigint; // signed uint256 magnitude - positive = right owes left after reveal
  revealedUntilTimestamp: number; // Unix-second deadline for on-chain/argument secret reveal
  hash: string; // bytes32 hashlock
}

/**
 * Runtime-friendly Swap
 * Maps to ClauseEvaluator.SwapStruct
 */
export interface RuntimeSwap {
  /** Bit 0 (1): ownerIsLeft; Bit 1 (2): fok (Fill-or-Kill); Bit 2 (4): giveIsBase. */
  flags: number;
  addDeltaIndex: number; // Token to add (give token)
  addAmount: bigint; // Amount to add
  subDeltaIndex: number; // Token to subtract (want token)
  subAmount: bigint; // Amount to subtract
}

/**
 * Runtime-friendly Pull
 * Maps to ClauseEvaluator.PullStruct
 */
export interface RuntimePull {
  deltaIndex: number;
  amount: bigint;
  claimedRatio: number;
  deadline: number;
  fullHash: string;
  partialRoot: string;
  /** Signed registry role. */
  targetRole: boolean;
}

/**
 * Runtime-friendly Allowance
 */
export interface RuntimeAllowance {
  deltaIndex: number;
  rightAllowance: bigint;
  leftAllowance: bigint;
}

/**
 * ProofBody build result - contains both runtime and ABI-encoded forms
 */
export interface ProofBodyResult {
  // Runtime representation (for storage/display)
  runtimeProofBody: RuntimeProofBody;

  // ABI-encoded representation (for on-chain submission)
  proofBodyStruct: ProofBodyStruct;
  encodedProofBody: string; // ABI-encoded bytes

  // Hash for signing
  proofBodyHash: string; // keccak256(encodedProofBody)
}

/**
 * ABI fragment for ProofBody encoding
 * Must match Types.sol ProofBody struct exactly
 */
export const PROOF_BODY_ABI = {
  components: [
    { name: 'watchSeed', type: 'bytes32' },
    { name: 'leftResponseSeconds', type: 'uint32' },
    { name: 'rightResponseSeconds', type: 'uint32' },
    { name: 'offdeltas', type: 'tuple[]', components: INT512_ABI_COMPONENTS },
    { name: 'tokenIds', type: 'uint256[]' },
    {
      name: 'transformers',
      type: 'tuple[]',
      components: [
        { name: 'transformerAddress', type: 'address' },
        { name: 'encodedBatch', type: 'bytes' },
        {
          name: 'allowances',
          type: 'tuple[]',
          components: [
            { name: 'deltaIndex', type: 'uint256' },
            { name: 'rightAllowance', type: 'uint256' },
            { name: 'leftAllowance', type: 'uint256' },
          ],
        },
      ],
    },
  ],
  name: 'proofBody',
  type: 'tuple',
} as const;

/**
 * ABI fragment for ClauseEvaluator.Batch encoding
 * Must match ClauseEvaluator.sol Batch struct exactly
 */
export const BATCH_ABI = {
  components: [
    {
      name: 'payment',
      type: 'tuple[]',
      components: [
        { name: 'deltaIndex', type: 'uint256' },
        { name: 'amount', type: 'tuple', components: SIGNED_AMOUNT_ABI_COMPONENTS },
        { name: 'revealedUntilTimestamp', type: 'uint256' },
        { name: 'hash', type: 'bytes32' },
      ],
    },
    {
      name: 'swap',
      type: 'tuple[]',
      components: [
        { name: 'flags', type: 'uint8' },
        { name: 'addDeltaIndex', type: 'uint256' },
        { name: 'addAmount', type: 'uint256' },
        { name: 'subDeltaIndex', type: 'uint256' },
        { name: 'subAmount', type: 'uint256' },
      ],
    },
    {
      name: 'pull',
      type: 'tuple[]',
      components: [
        { name: 'deltaIndex', type: 'uint256' },
        { name: 'amount', type: 'tuple', components: SIGNED_AMOUNT_ABI_COMPONENTS },
        { name: 'claimedRatio', type: 'uint16' },
        { name: 'deadline', type: 'uint256' },
        { name: 'fullHash', type: 'bytes32' },
        { name: 'partialRoot', type: 'bytes32' },
        { name: 'targetRole', type: 'bool' },
      ],
    },
    {
      name: 'loans',
      type: 'tuple[]',
      components: [
        { name: 'deltaIndex', type: 'uint256' },
        { name: 'creditorIsLeft', type: 'bool' },
        { name: 'principal', type: 'uint256' },
        { name: 'interestBps', type: 'uint256' },
        { name: 'openedAt', type: 'uint256' },
        { name: 'accruedAt', type: 'uint256' },
        { name: 'accruedInterest', type: 'uint256' },
        { name: 'interestRemainder', type: 'uint256' },
        { name: 'termMs', type: 'uint256' },
        { name: 'lateMs', type: 'uint256' },
      ],
    },
  ],
  name: 'batch',
  type: 'tuple',
} as const;
