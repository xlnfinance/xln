import type { RuntimeRecoveryDiscoveryResult } from '@xln/core/node/storage/recovery/discovery/types';
import { walletErrorParts } from '@xln/frontend/lib/utils/ui/walletError';

const BEFORE_RESET = 'RECOVERY_BUNDLE_BEFORE_RESET';

/** The hash of the copy from before the reset that this failure is about. */
export const copyBeforeReset = (message: string): string | null =>
  new RegExp(`${BEFORE_RESET}:(0x[0-9a-f]{64})`).exec(message)?.[1] ?? null;

/** Keep canonical discovery dispositions: an unreachable source cannot prove
 * that a password is wrong or a backup absent. Preserve diagnostics on failure. */
export function recoveryDiscoveryError(result: Pick<RuntimeRecoveryDiscoveryResult, 'failures' | 'errors'>): Error {
  const { failures, errors } = result;
  const empty = failures.length > 0 && failures.every(failure => failure.category === 'ExpectedEmpty');
  const nonResetContradicted = failures.some(failure => failure.category === 'Contradiction' && failure.code !== BEFORE_RESET);
  const transient = failures.some(failure => failure.category === 'TransientRace');
  // Other keys have another place at the tower, so a wrong passphrase and a missing backup look the same there.
  const old = failures.some(failure => failure.code === BEFORE_RESET);
  const message = nonResetContradicted ? 'The backup could not be verified. No recovery data was applied.'
    : old ? walletErrorParts(BEFORE_RESET).sentence
    : empty ? walletErrorParts('TOWER_BUNDLE_NOT_FOUND').sentence
    : transient ? 'The recovery service is unavailable. Try again shortly.'
    : 'The backup could not be verified. No recovery data was applied.';
  return new Error([message, ...errors].join(' '));
}
