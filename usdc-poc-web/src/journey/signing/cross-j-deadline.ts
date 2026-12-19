import type { CrossJurisdictionSwapRoute } from '../../../../core/types/cross-jurisdiction';

export class CrossJRouteExpired extends Error {}

export function assertCrossJCurrent(expiresAt: number | null): void {
  if (expiresAt === null) return;
  if (!Number.isSafeInteger(expiresAt)) throw new Error('Invalid Cross-J route deadline.');
  if (Date.now() >= expiresAt) throw new CrossJRouteExpired('The Cross-J route expired.');
}

export function crossJDeadline(opening: boolean, route: Pick<CrossJurisdictionSwapRoute, 'expiresAt'>) {
  // Only an explicit close can settle existing Pulls after the opening deadline.
  if (opening === false) return null;
  if (opening !== true || typeof route.expiresAt !== 'number') throw new Error('Invalid Cross-J opening request.');
  assertCrossJCurrent(route.expiresAt);
  return route.expiresAt;
}

export async function signBeforeCrossJDeadline<T>(
  expiresAt: number | null,
  sign: (beforePrompt: () => void) => Promise<T>,
): Promise<T> {
  const check = () => assertCrossJCurrent(expiresAt);
  check();
  const result = await sign(check);
  check();
  return result;
}
