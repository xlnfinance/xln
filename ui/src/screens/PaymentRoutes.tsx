import { useEffect, useMemo, useReducer } from 'react';
import type { PaymentRouteQuote } from '@xln/core/node/api/payments/command';
import type { TokenDecimals } from '@xln/core/account/tx/units';
import { Icon } from '../components/Icons';
import { getAdapter } from '../runtime/adapter';
import { formatExactMoney } from '../runtime/format';
import { formatSettlementDuration } from '../runtime/financial/payment-receipt-view';
import { ROUTE_TIMINGS_KEY, routeKey, routeTimings, type RouteTiming } from '../runtime/financial/route-timings';

export function useRouteTimings(routes: PaymentRouteQuote[], network: string, tokenId: number) {
  const runtimeId = getAdapter()?.runtimeId ?? '';
  const [revision, update] = useReducer((n: number) => n + 1, 0);
  const timings = useMemo(
    () => routeTimings.timings({ runtimeId, network, tokenId }, routes),
    [routes, runtimeId, network, tokenId, revision],
  );
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === ROUTE_TIMINGS_KEY) update();
    };
    const unsubscribe = routeTimings.subscribe(update);
    window.addEventListener('storage', onStorage);
    return () => {
      unsubscribe();
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  useEffect(() => {
    if (!timings.size) return;
    const next = Math.min(...Array.from(timings.values(), timing => timing.expiresAt));
    const timer = setTimeout(update, Math.max(1, next - Date.now()));
    return () => clearTimeout(timer);
  }, [timings]);
  return timings;
}

type Props = {
  routes: PaymentRouteQuote[];
  timings: ReadonlyMap<string, RouteTiming>;
  selected: PaymentRouteQuote | undefined;
  manual: boolean;
  manualUnavailable: boolean;
  onSelect: (path: string | null) => void;
  decimals: TokenDecimals;
  self: string;
  nameOf: (entity: string) => string;
  instant: boolean;
  sending: boolean;
};

function measured(timing: RouteTiming) {
  return formatSettlementDuration(timing.ms) + ' · ' + timing.samples + (timing.samples === 1 ? ' payment' : ' payments');
}

export function PaymentRoutes({
  routes, timings, selected, manual, manualUnavailable, onSelect, decimals, self, nameOf, instant, sending,
}: Props) {
  if (!routes.length) return null;
  const timing = selected && timings.get(routeKey(selected));
  return (
    <>
      <div className="kv">
        <span className="k">{manual ? 'Manual route' : 'Route selection'}</span>
        {manual ? (
          <button className="btn quiet sm" type="button" disabled={sending} onClick={() => onSelect(null)} data-testid="pay-route-auto">
            Use automatic
          </button>
        ) : (
          <span className="v" data-testid="pay-route-auto">
            {timing ? 'Auto · Fastest measured' : 'Auto · Lowest fee'}
          </span>
        )}
      </div>
      {instant && !manualUnavailable && (
        <details className="note" style={{ padding: '4px 0 8px' }}>
          <summary data-testid="pay-route-timing" style={{ cursor: 'pointer' }}>
            {timing ? 'Median settlement ' + measured(timing) : 'No recent settlement timing for this route'}
          </summary>
          <p style={{ margin: '6px 0' }}>
            Time from sending to this wallet seeing final settlement. Based on up to seven successful instant
            payments in 24 hours on the same path, network and asset. Automatic selection uses the lowest median,
            then the lowest fee. With no measurements it uses the lowest fee. No test payments are sent.
          </p>
        </details>
      )}
      {manualUnavailable && (
        <p className="note" role="alert">Your selected route is unavailable. Choose another route before paying.</p>
      )}
      {(routes.length > 1 || manualUnavailable) && (
        <details className="stack" style={{ gap: 6, padding: '8px 0 10px' }}>
          <summary className="caps" data-testid="pay-route-options" style={{ cursor: 'pointer' }}>
            Choose a route · {routes.length} available
          </summary>
          {routes.map((route, index) => {
            const key = routeKey(route);
            const duration = timings.get(key);
            return (
              <button key={key} data-testid={'pay-route-' + index} data-route-path={key}
                data-latency-ms={duration?.ms ?? ''} data-latency-samples={duration?.samples ?? 0}
                type="button" disabled={sending} aria-pressed={route === selected}
                className={'route-card' + (route === selected ? ' active' : '')} onClick={() => onSelect(key)}>
                <span className="hops" style={{ justifyContent: 'flex-start' }}>
                  {route.path.map((hop, hopIndex) => (
                    <span key={hop + hopIndex} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      {hopIndex > 0 ? <Icon name="arrow" size={12} /> : null}
                      <span className={'hop' + (hop === self ? ' me' : '')}>{nameOf(hop)}</span>
                    </span>
                  ))}
                </span>
                {instant && <span className="note">{duration ? measured(duration) : 'No recent timing'}</span>}
                <span className="meta" style={{ flexWrap: 'wrap' }}>
                  <span>Fee {formatExactMoney(route.totalFee, decimals)}</span>
                  <span>You send {formatExactMoney(route.senderAmount, decimals)}</span>
                </span>
              </button>
            );
          })}
        </details>
      )}
    </>
  );
}
