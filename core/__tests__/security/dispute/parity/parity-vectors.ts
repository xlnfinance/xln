/**
 * Neutral vector definitions for the TS == Solidity dispute parity suites.
 *
 * Data only: no expected values and no balance math. Each suite derives its
 * expectation by calling the live production TS function and its verdict by
 * executing the compiled contract (jurisdictions/test/dispute/differential/*)
 * or the production TS decision function (dispute-parity-adversarial.test.ts).
 */
import { INT512_MAX, INT512_MIN } from '../../../../protocol/boundary/integer-ranges';

export type DeltaVector = Readonly<{
  label: string;
  collateral: bigint;
  /** On-chain ondelta. Funding can only create 0 <= ondelta <= collateral. */
  ondelta: bigint;
  offdelta: bigint;
  leftCreditLimit: bigint;
  rightCreditLimit: bigint;
}>;

const vector = (
  label: string,
  collateral: bigint,
  ondelta: bigint,
  offdelta: bigint,
  leftCreditLimit = 0n,
  rightCreditLimit = 0n,
): DeltaVector => ({ label, collateral, ondelta, offdelta, leftCreditLimit, rightCreditLimit });

const P200 = 1n << 200n;
const P254 = 1n << 254n;
const P255 = 1n << 255n;
const P400 = 1n << 400n;

export const DELTA_VECTORS: readonly DeltaVector[] = [
  vector('all-zero', 0n, 0n, 0n),
  vector('credit-only-left-owes', 0n, 0n, -500n),
  vector('credit-only-right-owes', 0n, 0n, 500n),
  vector('inside-collateral', 1_000n, 300n, 200n),
  vector('zero-delta-full-collateral', 1_000n, 0n, 0n),
  vector('delta-equals-collateral', 1_000n, 1_000n, 0n),
  vector('delta-collateral-plus-one', 1_000n, 1_000n, 1n),
  vector('delta-minus-one', 1_000n, 0n, -1n),
  vector('delta-plus-one', 1_000n, 0n, 1n),
  vector('ondelta-cancelled-by-offdelta', 1_000n, 700n, -700n),
  vector('ondelta-full-offdelta-deep-negative', 1_000n, 1_000n, -5_000n),
  vector('credit-limits-do-not-move-payout', 1_000n, 400n, 0n, 1_000_000n, 1_000_000n),
  vector('beyond-rcpan-right-limit', 100n, 0n, 1_000_000_000n, 0n, 10n),
  vector('beyond-rcpan-left-limit', 100n, 50n, -1_000_000_000n, 10n, 0n),
  vector('big-delta-equals-collateral', P255, P254, P254),
  vector('big-negative-beyond-uint256', P200, 0n, -P400),
  vector('big-positive-beyond-uint256', P200, P200, P400),
  vector('int512-min-offdelta', 0n, 0n, INT512_MIN),
  vector('int512-max-offdelta', 0n, 0n, INT512_MAX),
];

/**
 * Counter-dispute sequence against one dispute started at nonce 1 by LEFT
 * with a RIGHT-proposed initial proof. Each step is one counterDisputes entry
 * from the non-starter; `body` selects one of two signed proof bodies.
 */
export type CounterStep = Readonly<{
  label: string;
  counterNonce: number;
  proposerIsLeft: boolean;
  body: 'a' | 'b';
  /** false: the counter names a different initial proof body hash. */
  bindsInitial?: false;
}>;

export const COUNTER_SEQUENCE: readonly CounterStep[] = [
  { label: 'fresher-right-n2', counterNonce: 2, proposerIsLeft: false, body: 'a' },
  { label: 'initial-binding-mismatch', counterNonce: 3, proposerIsLeft: false, body: 'a', bindsInitial: false },
  { label: 'equal-nonce-left-replaces-right', counterNonce: 2, proposerIsLeft: true, body: 'b' },
  { label: 'equal-nonce-right-cannot-replace-left', counterNonce: 2, proposerIsLeft: false, body: 'a' },
  { label: 'stale-lower-nonce', counterNonce: 1, proposerIsLeft: true, body: 'a' },
  { label: 'same-proposer-different-body', counterNonce: 2, proposerIsLeft: true, body: 'a' },
  { label: 'identical-replay-no-op', counterNonce: 2, proposerIsLeft: true, body: 'b' },
  { label: 'fresher-right-n3', counterNonce: 3, proposerIsLeft: false, body: 'a' },
];

/** Dispute-start Hanko counterexamples; built per case by the EVM suite. */
export const START_HANKO_CASES = [
  'valid-quorum-2-of-3',
  'insufficient-quorum-1-of-2-of-3',
  'forged-signer',
  'wrong-entity-starter-self-signed',
  'wrong-chain-domain',
  'wrong-depository-domain',
  'wrong-proposer-side',
  'wrong-proof-body',
] as const;
export type StartHankoCase = (typeof START_HANKO_CASES)[number];

/** Raw Hanko envelopes judged by verifyCanonicalHanko and EntityRegistry.verifyHankoSignature. */
export const RAW_HANKO_CASES = [
  'valid-1-of-1',
  'valid-2-of-3',
  'valid-3-of-3-placeholder-free',
  'insufficient-quorum',
  'forged-signature',
  'wrong-digest',
  'wrong-target-claim',
  'high-s-signature',
  'unused-extra-signature',
  'placeholder-equals-signer',
  'threshold-exceeds-board-power',
  'duplicate-signer',
] as const;
export type RawHankoCase = (typeof RAW_HANKO_CASES)[number];
