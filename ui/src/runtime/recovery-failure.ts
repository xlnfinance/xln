import type { RuntimeRecoveryDiscoveryResult } from '@xln/core/node/storage/recovery/discovery/types';
import { walletErrorParts } from '@xln/frontend/lib/utils/ui/walletError';

/** Keep canonical discovery dispositions: an unreachable source cannot prove
 * that a password is wrong or a backup absent. Preserve diagnostics on failure. */
export function recoveryDiscoveryError(result: Pick<RuntimeRecoveryDiscoveryResult, 'failures' | 'errors'>): Error {
  const { failures, errors } = result;
  const empty = failures.length > 0 && failures.every(failure => failure.category === 'ExpectedEmpty');
  const contradicted = failures.some(failure => failure.category === 'Contradiction');
  const transient = failures.some(failure => failure.category === 'TransientRace');
  // Other keys have another place at the tower, so a wrong passphrase and a missing backup look the same there.
  const message = empty ? walletErrorParts('TOWER_BUNDLE_NOT_FOUND').sentence
    : transient && !contradicted ? 'The recovery service is unavailable. Try again shortly.'
    : 'The backup could not be verified. No recovery data was applied.';
  return new Error([message, ...errors].join(' '));
}
