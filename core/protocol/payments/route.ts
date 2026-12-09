import { FINANCIAL } from '../../config/constants';
import { rejectFailure } from '../errors/failure-taxonomy';

type DirectPaymentRouteInput = Readonly<{
  sourceEntityId: string;
  targetEntityId: string;
  route: unknown;
}>;

const routeError = (code: string, detail: string): never => {
  const failureCode = `DIRECT_PAYMENT_${code}`;
  throw rejectFailure(failureCode, `${failureCode}:${detail}`);
};

/** Consensus accepts only the exact route already committed by governance. */
export const requireCommittedDirectPaymentRoute = (
  input: DirectPaymentRouteInput,
): string[] => {
  if (!Array.isArray(input.route) || input.route.length === 0) {
    return routeError('ROUTE_REQUIRED', `target=${input.targetEntityId}`);
  }
  if (input.route.length > FINANCIAL.MAX_ROUTE_HOPS) {
    return routeError('ROUTE_TOO_LONG', `${input.route.length}:${FINANCIAL.MAX_ROUTE_HOPS}`);
  }
  const route: string[] = [];
  for (let index = 0; index < input.route.length; index += 1) {
    if (!(index in input.route)) {
      return routeError('ROUTE_ENTRY_INVALID', String(index));
    }
    const entityId: unknown = input.route[index];
    if (typeof entityId !== 'string' || entityId.trim().length === 0) {
      return routeError('ROUTE_ENTRY_INVALID', String(index));
    }
    route.push(entityId);
  }
  if (typeof input.sourceEntityId !== 'string' || route[0] !== input.sourceEntityId) {
    return routeError(
      'ROUTE_START_INVALID',
      `entity=${input.sourceEntityId}:route0=${route[0] ?? ''}:target=${input.targetEntityId}`,
    );
  }
  if (typeof input.targetEntityId !== 'string' || route[route.length - 1] !== input.targetEntityId) {
    return routeError(
      'ROUTE_END_INVALID',
      `entity=${input.sourceEntityId}:last=${route[route.length - 1] ?? ''}:target=${input.targetEntityId}`,
    );
  }
  return route;
};
