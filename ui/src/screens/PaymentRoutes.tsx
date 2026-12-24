import { useEffect, useMemo, useReducer, useState } from 'react';
import type { PaymentRouteQuote } from '@xln/core/node/api/payments/command';
import type { TokenDecimals } from '@xln/core/account/tx/units';
import { loadHubDirectory } from '$lib/utils/onboarding/hub-directory';
import { accountNetBalance } from '@xln/frontend/lib/utils/ui/accountBalance';
import { position } from '../components/rcpan/position';
import { LineBar } from '../components/value/VisualValue';
import { peekXLN } from '../runtime/xln-loader';
import { resolveSiteBase } from '../runtime/http';
import { HUB_SAMPLE_MS, hubSamples, type HubSample } from '../runtime/financial/route-capacity';
import { Icon } from '../components/Icons';
import { getAdapter } from '../runtime/adapter';
import { formatAmount, formatExactMoney } from '../runtime/format';
import { formatSettlementDuration } from '../runtime/financial/payment-receipt-view';
import { ROUTE_TIMINGS_KEY, routeKey, routeTimings, type RouteTiming } from '../runtime/financial/route-timings';
import { Identicon } from '../components/Identicon';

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

// Fetch the same public directory for every recipient. A local draft only reads it
// after an explicit profile refresh. Expired measurements disappear without polling.
function useHubSamples(stack: string, tokenId: number, decimals: number, local: boolean, revision: number) {
  const [samples, setSamples] = useState<ReadonlyMap<string, HubSample>>(new Map());
  useEffect(() => {
    const runtime = peekXLN();
    setSamples(new Map());
    if (!runtime || !stack || (local && !revision)) return;
    const cancel = new AbortController();
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(5_000)]);
    let expiry: ReturnType<typeof setTimeout>;
    void loadHubDirectory(resolveSiteBase(), signal).then(hubs => {
      if (signal.aborted) return;
      const next = hubSamples(hubs, stack, tokenId, decimals, runtime.deriveDelta);
      if (!next.size) return;
      setSamples(next);
      const oldest = Math.min(...Array.from(next.values(), sample => sample.at));
      expiry = setTimeout(() => setSamples(new Map()), Math.max(0, oldest + HUB_SAMPLE_MS - Date.now()));
    }).catch(error => {
      if (!cancel.signal.aborted) console.warn('Hub estimates unavailable', error);
    });
    return () => {
      cancel.abort();
      clearTimeout(expiry);
    };
  }, [stack, tokenId, decimals, local, revision]);
  return samples;
}

type Props = {
  testStack: string;
  tokenId: number;
  local: boolean;
  revision: number;
  routes: PaymentRouteQuote[];
  timings: ReadonlyMap<string, RouteTiming>;
  selected: PaymentRouteQuote | undefined;
  manual: boolean;
  manualUnavailable: boolean;
  onSelect: (path: string | null) => void;
  decimals: TokenDecimals;
  symbol: string;
  nameOf: (entity: string) => string;
  instant: boolean;
  sending: boolean;
};

export function PaymentRoutes({
  routes, timings, selected, manual, manualUnavailable, onSelect, decimals, symbol, nameOf, instant, sending,
  testStack, tokenId, local, revision,
}: Props) {
  const samples = useHubSamples(testStack, tokenId, decimals, local, revision);
  const sampleTime = Math.min(...routes.flatMap(route =>
    route.hops.map(hop => samples.get(hop.from + '>' + hop.to)?.at ?? Infinity)));
  const fastest = instant && routes[0] && timings.has(routeKey(routes[0]));
  return (
    <section aria-label="Payment routes" className="pay-paths" data-testid="pay-route-options">
      <div className="pay-heading">
        <h3>Routes</h3>
        {manual ? (
          <button className="btn quiet sm" type="button" disabled={sending} onClick={() => onSelect(null)} data-testid="pay-route-auto">
            Use automatic
          </button>
        ) : routes.length > 0 && (
          <span className="note" data-testid="pay-route-auto">
            {fastest ? 'Auto · Fastest measured' : 'Auto · Lowest fee'}
          </span>
        )}
      </div>
      {manualUnavailable && (
        <p className="note" role="alert">Your selected route is unavailable. Choose another route before paying.</p>
      )}
      {routes.map((route, index) => {
        const key = routeKey(route);
        const duration = instant ? timings.get(key) : undefined;
        const active = route === selected;
        return (
          <button key={key} data-testid={'pay-route-' + index} data-route-path={key}
            data-latency-ms={duration?.ms ?? ''} data-latency-samples={duration?.samples ?? 0}
            type="button" disabled={sending} aria-pressed={active}
            className={'route-card' + (active ? ' active' : '')} onClick={() => onSelect(key)}>
            <span className="pay-path">
              <span className="pay-check">{active && <Icon name="check" size={12} />}</span>
              {route.path.map((hop, i) => (
                <span className="pay-stop" key={hop + i}>
                  {i > 0 && <Icon name="arrow" size={14} />}
                  <span title={hop} className="identity"><Identicon id={hop} size="line" />{nameOf(hop)}</span>
                </span>
              ))}
            </span>
            {route.hops.map(({ from, to }) => {
              const sample = samples.get(from + '>' + to);
              if (!sample) return null;
              return (
                <span key={from + to} className="pay-link-capacity" data-testid="pay-hub-capacity">
                  <span>{nameOf(from)} → {nameOf(to)}</span>
                  <LineBar position={position({ derived: sample.derived, signed: accountNetBalance(sample.derived) }, false)}
                    format={value => formatAmount(value, decimals)} />
                  <span>≈ {formatAmount(sample.derived.outCapacity, decimals)} {symbol}</span>
                </span>
              );
            })}
            <span className="meta">
              <span>{route.totalFee === 0n ? 'No fee' : 'Fee ' + formatExactMoney(route.totalFee, decimals) + ' ' + symbol}</span>
              {duration ? (
                <span data-testid="pay-route-timing" title={'Last 24 hours · ' + duration.samples + ' settled'}>
                  Median {formatSettlementDuration(duration.ms)}
                </span>
              ) : <span>{route.path.length === 2 ? 'Direct' : route.path.length === 3 ? '1 stop' : route.path.length - 2 + ' stops'}</span>}
            </span>
          </button>
        );
      })}
      {Number.isFinite(sampleTime) && (
        <p className="note pay-stamp" data-testid="pay-sample-time">
          Hub estimates at {new Date(sampleTime).toLocaleTimeString()}, before holds.
          {' '}Off-chain balances rounded to the nearest 100 {symbol}.
        </p>
      )}
    </section>
  );
}
