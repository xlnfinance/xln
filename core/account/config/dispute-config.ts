import type { AccountState } from '../../types/account';

export type AccountDisputeConfig = AccountState['disputeConfig'];

/**
 * The worst case for putting evidence on a chain: a full mempool, a slow finality, a restart, a night. Every window in
 * which somebody has to do it is this long, so nobody can be pushed out of one. The same in Rust `RESPONSE_SECONDS`.
 */
export const RESPONSE_SECONDS = 24 * 60 * 60;
const MAX_ACCOUNT_DISPUTE_SECONDS = 365 * 24 * 60 * 60;

const requireResponseSeconds = (value: unknown, side: 'left' | 'right'): number => {
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > 0xffff_ffff) {
    throw new Error(`ACCOUNT_DISPUTE_${side.toUpperCase()}_RESPONSE_SECONDS_INVALID:${String(value)}`);
  }
  return seconds;
};

/**
 * Validate the exact bilateral clock committed by every Account state root.
 * Zero is shape-valid: a party may waive its own window. Inbound genesis never
 * adopts a peer-chosen own window below the receiver's committed floor
 * (`accountDisputeOwnFloorSeconds`). The only
 * protocol ceiling prevents an accidental account from remaining disputed for
 * more than one year; there is deliberately no jurisdiction-wide substitute.
 */
export const canonicalAccountDisputeConfig = (value: AccountDisputeConfig): AccountDisputeConfig => {
  if (!value || typeof value !== 'object') {
    throw new Error(`ACCOUNT_DISPUTE_CONFIG_INVALID:${String(value)}`);
  }
  const leftResponseSeconds = requireResponseSeconds(value.leftResponseSeconds, 'left');
  const rightResponseSeconds = requireResponseSeconds(value.rightResponseSeconds, 'right');
  if (leftResponseSeconds + rightResponseSeconds > MAX_ACCOUNT_DISPUTE_SECONDS) {
    throw new Error(
      `ACCOUNT_DISPUTE_RESPONSE_TOTAL_EXCEEDED:${leftResponseSeconds + rightResponseSeconds}`,
    );
  }
  return { leftResponseSeconds, rightResponseSeconds };
};

/**
 * The lowest own-side response window this Entity accepts from a peer-proposed
 * Account genesis. It comes only from the receiver's committed policy: an
 * explicit `accountDisputeFloorSeconds` in its committed jurisdiction config,
 * else `RESPONSE_SECONDS`. A floor below one second is never valid: a zero own
 * window leaves no block in which to counter a stale-proof dispute.
 */
export const canonicalAccountDisputeFloorSeconds = (value: unknown): number => {
  const seconds = Number(value);
  if (
    typeof value !== 'number'
    || !Number.isSafeInteger(seconds)
    || seconds < 1
    || seconds > MAX_ACCOUNT_DISPUTE_SECONDS
  ) {
    throw new Error(`ACCOUNT_DISPUTE_FLOOR_SECONDS_INVALID:${String(value)}`);
  }
  return seconds;
};

export const accountDisputeOwnFloorSeconds = (configuredFloorSeconds: number | undefined): number =>
  configuredFloorSeconds === undefined ? RESPONSE_SECONDS : canonicalAccountDisputeFloorSeconds(configuredFloorSeconds);

/** Written into an Account when it opens, and signed. */
export const defaultAccountDisputeConfig = (): AccountDisputeConfig => ({
  leftResponseSeconds: RESPONSE_SECONDS,
  rightResponseSeconds: RESPONSE_SECONDS,
});
