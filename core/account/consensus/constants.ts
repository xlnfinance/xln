import { LIMITS } from '../../config/constants';

export const MEMPOOL_LIMIT = LIMITS.ACCOUNT_MEMPOOL_SIZE;
export const ACCOUNT_NETWORK_ALLOWANCE_MS = 30_000;
/**
 * A refused frame younger than this by its signer's clock means that the two
 * clocks disagree. Signing it again would be refused again, at network speed.
 */
export const REFUSED_FRAME_MIN_AGE_MS = ACCOUNT_NETWORK_ALLOWANCE_MS / 3;
/** An honest proof nonce is one above every nonce both sides know; the rest is slack. */
export const MAX_REFUSED_PROOF_NONCE_STEP = 1_000;
