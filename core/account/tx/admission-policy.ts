import type { AccountInputRejectionCode } from '../input/input-rejection';
import type { AccountTx } from '../../types/account';
import { TOKENS } from '../../config/constants';

/**
 * FX-1 (proofs/fixes.md, decision D2): `RebalancePolicy.policyVersion` is
 * protocol-bound to `0..=MAX_POLICY_VERSION` — `Number.MAX_SAFE_INTEGER`.
 *
 * SECURITY: above 2^53 a TypeScript `number` silently rounds, so TS would hash
 * a distorted value while Rust rejects the same `u64` as an unsafe integer:
 * the engines would diverge on one frame hash with no local error. The bound
 * is therefore enforced at admission, before the mempool, in both engines
 * (Rust: `MAX_POLICY_VERSION` in `engine/src/consensus/frame/hash.rs`), and
 * again by the frame-hash layer as an admission-bug tripwire. The protocol
 * range is normative in `docs/fints.md`.
 */
export const MAX_POLICY_VERSION = 9_007_199_254_740_991;

const ACCOUNT_TX_POLICY_VERSION_OUT_OF_RANGE = 'ACCOUNT_TX_POLICY_VERSION_OUT_OF_RANGE' as const;
const ACCOUNT_TX_TOKEN_ID_OUT_OF_RANGE = 'ACCOUNT_TX_TOKEN_ID_OUT_OF_RANGE' as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const safeFormatValue = (value: unknown): string => {
  if (typeof value === 'symbol') return value.description ? `Symbol(${value.description})` : 'Symbol()';
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
};

export type AccountTxAdmissionErrorCode =
  typeof ACCOUNT_TX_POLICY_VERSION_OUT_OF_RANGE | typeof ACCOUNT_TX_TOKEN_ID_OUT_OF_RANGE;

/** Typed local-admission violation. Thrown before any mempool mutation. */
export class AccountTxAdmissionError extends Error {
  readonly code: AccountTxAdmissionErrorCode;
  readonly txType: AccountTx['type'];
  /** Only set for `ACCOUNT_TX_POLICY_VERSION_OUT_OF_RANGE`. */
  readonly policyVersion?: number;
  /** Only set for `ACCOUNT_TX_TOKEN_ID_OUT_OF_RANGE`. */
  readonly tokenId?: number;

  constructor(code: AccountTxAdmissionErrorCode, txType: AccountTx['type'], policyVersion?: number, tokenId?: number) {
    super(
      code === ACCOUNT_TX_POLICY_VERSION_OUT_OF_RANGE
        ? `${ACCOUNT_TX_POLICY_VERSION_OUT_OF_RANGE}:${safeFormatValue(txType)}:${safeFormatValue(policyVersion)} ` +
            `(protocol range 0..=${MAX_POLICY_VERSION})`
        : `${ACCOUNT_TX_TOKEN_ID_OUT_OF_RANGE}:${safeFormatValue(txType)}:${safeFormatValue(tokenId)} ` +
            `(protocol range 0..=${TOKENS.MAX_TOKEN_ID})`,
    );
    this.name = 'AccountTxAdmissionError';
    this.code = code;
    this.txType = txType;
    if (policyVersion !== undefined) this.policyVersion = policyVersion;
    if (tokenId !== undefined) this.tokenId = tokenId;
  }
}

/** `0..=MAX_POLICY_VERSION`, integral. Non-numbers and negatives fail closed. */
const isPolicyVersionInRange = (policyVersion: unknown): boolean =>
  typeof policyVersion === 'number' && Number.isSafeInteger(policyVersion) && policyVersion >= 0;

/**
 * FX-1 alone: an out-of-range `RebalancePolicy.policyVersion`. The frame-hash
 * layer uses this narrower probe as its admission-bug tripwire, so it must
 * stay independent of transaction-specific financial validation.
 */
export const policyVersionOutOfRangeError = (tx: AccountTx): AccountTxAdmissionError | undefined => {
  if (!isRecord(tx) || tx.type !== 'rebalance_policy') return undefined;
  const policyVersion = isRecord(tx.data) ? tx.data.policyVersion : undefined;
  return !isPolicyVersionInRange(policyVersion)
    ? new AccountTxAdmissionError(
        ACCOUNT_TX_POLICY_VERSION_OUT_OF_RANGE,
        tx.type,
        policyVersion as number | undefined,
      )
    : undefined;
};

const tokenIdOutOfRangeError = (tx: AccountTx): AccountTxAdmissionError | undefined => {
  if (!isRecord(tx) || tx.type !== 'set_credit_limit') return undefined;
  const tokenId = isRecord(tx.data) ? tx.data.tokenId : undefined;
  return typeof tokenId === 'number' && Number.isSafeInteger(tokenId) && tokenId >= 0 && tokenId <= TOKENS.MAX_TOKEN_ID
    ? undefined
    : new AccountTxAdmissionError(
        ACCOUNT_TX_TOKEN_ID_OUT_OF_RANGE,
        tx.type,
        undefined,
        tokenId as number | undefined,
      );
};

/** First admission violation in the batch, or `undefined` if all are admissible. */
export const accountTxAdmissionError = (tx: AccountTx): AccountTxAdmissionError | undefined =>
  policyVersionOutOfRangeError(tx) ?? tokenIdOutOfRangeError(tx);

/**
 * Loud local-admission gate for the enqueue path. Nothing is admitted when
 * this throws: the caller must invoke it before any mempool write, mirroring
 * Rust `AccountConsensus::admit_txs`, which rejects the whole batch on its
 * first violation.
 */
export const assertAccountTxsAdmissible = (txs: readonly AccountTx[]): void => {
  if (!Array.isArray(txs)) {
    throw new Error('ACCOUNT_TX_ADMISSION_BATCH_INVALID');
  }
  for (let i = 0; i < txs.length; i += 1) {
    if (!(i in txs)) {
      throw new Error('ACCOUNT_TX_ADMISSION_BATCH_INVALID');
    }
    const error = accountTxAdmissionError(txs[i]!);
    if (error) throw error;
  }
};

/** Peer-frame counterpart of a local admission violation. */
export const accountTxAdmissionInputCode = (error: AccountTxAdmissionError): AccountInputRejectionCode => {
  if (error.code === ACCOUNT_TX_TOKEN_ID_OUT_OF_RANGE) {
    return 'ACCOUNT_INPUT_FRAME_TX_TOKEN_ID_OUT_OF_RANGE';
  }
  return 'ACCOUNT_INPUT_FRAME_TX_POLICY_VERSION_OUT_OF_RANGE';
};
