import type { JourneyProgress } from '../status';
import type { Offer } from '../terms';

// A read started under the old grant may finish after both SIWE and
// the grant expire. Only the same unsigned step may return to review.
// A changed step or an early loss of authority is still an error.
export function expiredPayoutRead(
  action: 'cover' | 'withdrawal',
  auth: JourneyProgress['authorization'],
  result: Pick<Offer, 'stage' | 'status'>,
  now: number,
) {
  return result.stage === action && auth.status === 'authorized' && auth.expiresAt !== null &&
    now >= auth.expiresAt && (result.status === 'authorized' || result.status === 'awaitingAuthorization');
}

// An ACK can contain the final signed withdrawal batch. Advancing an ordinary
// ACK must not give an expired grant permission to sign that batch.
export function needsBatchReview(type: string | undefined, auth: JourneyProgress['authorization'], now: number) {
  return (
    type === 'DepositoryBatch' && (auth.status !== 'authorized' || auth.expiresAt === null || auth.expiresAt <= now)
  );
}
