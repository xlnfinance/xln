import { samplePosition } from '../rcpan/position';
import { Part } from './Part';
import { ValueBar } from '../value/VisualValue';
import { clampUsdPerPx, USD_PER_PX_MAX, USD_PER_PX_MIN, useApp, type PlaceKey } from '../../runtime/store';

const PRESETS = [0.1, 1, 2, 5, 10, 25, 100, 1000];
const LOG_MIN = Math.log10(USD_PER_PX_MIN);
const LOG_MAX = Math.log10(USD_PER_PX_MAX);

const sliderToUsd = (value: number): number =>
  clampUsdPerPx(Math.pow(10, LOG_MIN + ((LOG_MAX - LOG_MIN) * value) / 1000));
const usdToSlider = (usd: number): number => Math.round(((Math.log10(usd) - LOG_MIN) / (LOG_MAX - LOG_MIN)) * 1000);
const roundUsd = (usd: number): number => (usd >= 10 ? Math.round(usd) : Number(usd.toPrecision(2)));

const PLACES: Array<{ key: PlaceKey; title: string; detail: string }> = [
  {
    key: 'onchain',
    title: 'External on-chain',
    detail: 'In your own address on the network.',
  },
  { key: 'reserve', title: 'Reserve', detail: 'Held for you in the xln contract.' },
  { key: 'accounts', title: 'Accounts', detail: 'With hubs and people, for instant payments.' },
];

const PREVIEW_AMOUNTS = [100, 1_000, 10_000, 100_000];

/** The scale, shown as money: the same bar the whole wallet draws. */
function ScalePreview({ usdPerPx }: { usdPerPx: number }) {
  return (
    <div className="setting stacked">
      <div className="t">At this scale</div>
      {PREVIEW_AMOUNTS.map(amount => (
        <div key={amount} style={{ marginTop: 12 }}>
          <div className="kv" style={{ padding: '0 0 6px', border: 0 }}>
            <span className="k">${amount.toLocaleString('en-US')}</span>
            <span className="v num" style={{ color: 'var(--ink-3)' }}>
              {Math.max(1, Math.round(amount / usdPerPx)).toLocaleString('en-US')} px
            </span>
          </div>
          <ValueBar position={samplePosition(BigInt(amount))} size="account" />
        </div>
      ))}
      <p className="note" style={{ marginTop: 14 }}>
        A bar wider than its card is cut at the edge, and the cut shows. Raise dollars per pixel to fit big balances; lower it to see
        small payments.
      </p>
    </div>
  );
}

export function BalanceSettings() {
  const usdPerPx = useApp(s => s.usdPerPx);
  const setUsdPerPx = useApp(s => s.setUsdPerPx);
  const scaleMode = useApp(s => s.scaleMode);
  const setScaleMode = useApp(s => s.setScaleMode);
  return (
    <Part title="Bars" note="One pixel is worth the same in every bar, so you can compare them.">
      <ScalePreview usdPerPx={usdPerPx} />
      <details data-testid="settings-advanced">
        <summary>
          Advanced · bar scale{' '}
          <span className="num">
            1 px = ${roundUsd(usdPerPx)}
          </span>
        </summary>
        <div className="setting" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 12 }}>
          <div>
            <div className="t">What one pixel of bar is worth</div>
            <div className="s">
              Every bar in the wallet uses this one scale.
              {scaleMode === 'auto'
                ? ' Auto follows your largest balance; pick a value to pin it.'
                : ' Pinned; choose Auto to follow your largest balance.'}
            </div>
          </div>
          <div className="scale-row">
            <input
              type="range"
              min={0}
              max={1000}
              value={usdToSlider(usdPerPx)}
              onChange={event => setUsdPerPx(roundUsd(sliderToUsd(Number(event.target.value))))}
              aria-label="Dollars per pixel"
            />
            <output className="num">1 px = ${roundUsd(usdPerPx)}</output>
          </div>
          <div className="chips">
            <button
              type="button"
              className={scaleMode === 'auto' ? 'active' : ''}
              onClick={() => setScaleMode('auto')}
              title="Fit the longest bar on the screen"
            >
              Auto
            </button>
            {PRESETS.map(value => (
              <button
                key={value}
                type="button"
                className={scaleMode === 'fixed' && usdPerPx === value ? 'active' : ''}
                onClick={() => setUsdPerPx(value)}
              >
                ${value}
              </button>
            ))}
          </div>
        </div>
      </details>
    </Part>
  );
}

export function PlaceSettings() {
  const places = useApp(s => s.places);
  const setPlaceVisible = useApp(s => s.setPlaceVisible);
  return (
    <>
      {PLACES.map(place => (
        <button
          key={place.key}
          type="button"
          role="switch"
          className="setting"
          aria-checked={places[place.key]}
          aria-label={`Show ${place.title}`}
          onClick={() => setPlaceVisible(place.key, !places[place.key])}
        >
          <span>
            <span className="t">{place.title}</span>
            <span className="s">{place.detail}</span>
          </span>
          <span className={`switch${places[place.key] ? ' on' : ''}`} />
        </button>
      ))}
    </>
  );
}
