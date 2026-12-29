import type { JGasCheck } from '@xln/core/node/api/public/runtime-module';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { amountToUsd } from '$lib/utils/assetPricing';
import { formatAmount, formatFee, formatUsd, parseAmount } from '../runtime/format';
import { nativeGasAsset } from '../runtime/financial/move';

export type GasPrice = NonNullable<JGasCheck['price']>;
export type GasSpeed = 'slow' | 'normal' | 'fast' | 'own';
export type GasPick = { speed: GasSpeed; perUnit: string; tip: string };
/** What the network takes for one unit of gas at most, and how much of it goes to the block producer. */
type Fee = { perUnit: bigint; tip: bigint };

const GWEI = asTokenDecimals(9);
const SPEEDS = { slow: 'Low', normal: 'Market', fast: 'High' } as const;

const gwei = (text: string): bigint | null => {
  try {
    return parseAmount(text, GWEI);
  } catch {
    return null;
  }
};

/** A node asks for twice the price of this block and a tip, so the price can double before Market has to wait. */
export function gasFee(price: GasPrice, pick: GasPick): Fee | null {
  if (price.tip === null) return null;
  if (pick.speed === 'own') {
    const perUnit = gwei(pick.perUnit);
    const tip = gwei(pick.tip);
    return perUnit === null || tip === null ? null : { perUnit, tip };
  }
  const now = (price.perUnit - price.tip) / 2n;
  const [perUnit, tip] = pick.speed === 'slow' ? [now * 5n / 4n + price.tip, price.tip]
    : pick.speed === 'fast' ? [now * 3n + price.tip * 2n, price.tip * 2n]
      : [price.perUnit, price.tip];
  const cap = (value: bigint): bigint => (price.highest !== null && value > price.highest ? price.highest : value);
  return { perUnit: cap(perUnit), tip: cap(tip) };
}

/** Why the own price cannot be signed. The three speeds are always good. */
export function gasPickIssue(price: GasPrice, pick: GasPick): string | null {
  if (price.tip === null || pick.speed !== 'own') return null;
  const fee = gasFee(price, pick);
  if (!fee || fee.perUnit === 0n) return 'Enter both fees in gwei, for example 1.5.';
  if (fee.tip > fee.perUnit) return 'The priority fee is a part of the max fee, so it cannot be above it.';
  if (price.highest !== null && fee.perUnit > price.highest) return `This wallet signs no fee above ${formatAmount(price.highest, GWEI, 9)} gwei.`;
  return null;
}

/** The gas of every transaction that one signature sends, now and later. */
export const gasOfAll = ({ units, later }: GasPrice): bigint => later.reduce((sum, gas) => sum + gas, units);

/** The price of the signature, chosen before it: how much gas, for how much, and the most that leaves the address. */
export function GasChoice({ price, pick, onPick, chainId, depository, network, native, sponsored }: {
  price: GasPrice; pick: GasPick; onPick: (pick: GasPick) => void; chainId: number | undefined; depository: string | undefined; network: string; native: bigint | null; sponsored: boolean;
}) {
  const coin = nativeGasAsset(chainId, depository);
  const fee = gasFee(price, pick);
  const issue = gasPickIssue(price, pick);
  const perUnit = fee?.perUnit ?? price.perUnit;
  const total = price.units * perUnit;
  const count = 1 + price.later.length;
  const dollars = (amount: bigint): string | null => {
    if (coin.unpriced) return null;
    const usd = amountToUsd(amount, coin.decimals, coin.symbol);
    return usd < 0.01 ? 'under $0.01' : formatUsd(usd);
  };
  const both = (amount: bigint, text: string): string => [text, dollars(amount)].filter(Boolean).join(', ');
  const now = price.tip === null ? 0n : (price.perUnit - price.tip) / 2n;
  return (
    <div className="gas" data-testid="gas-choice">
      <h4>Jurisdiction fee</h4>
      {price.tip === null ? null : (
        <>
          <div className="gas-speeds" role="group" aria-label="Speed">
            {(Object.keys(SPEEDS) as Array<keyof typeof SPEEDS>).map(speed => {
              const most = price.units * (gasFee(price, { ...pick, speed })?.perUnit ?? 0n);
              return (
                <button key={speed} type="button" className={pick.speed === speed ? 'active' : ''} aria-pressed={pick.speed === speed} data-testid={`gas-${speed}`} onClick={() => onPick({ ...pick, speed })}>
                  <b>{SPEEDS[speed]}</b>
                  <span>{count > 1 ? 'first ' : ''}up to {dollars(most) ?? formatFee(most, coin)}</span>
                </button>
              );
            })}
          </div>
          {pick.speed === 'own' ? (
            <div className="gas-own">
              {([['perUnit', 'Max fee, gwei'], ['tip', 'Priority fee, gwei']] as const).map(([field, label]) => (
                <label key={field} className="field">
                  <span className="field-label">{label}</span>
                  <input className="input" inputMode="decimal" value={pick[field]} onChange={event => onPick({ ...pick, [field]: event.target.value })} data-testid={`gas-own-${field}`} />
                </label>
              ))}
            </div>
          ) : (
            <button type="button" className="more" data-testid="gas-own"
              onClick={() => fee && onPick({ speed: 'own', perUnit: formatAmount(fee.perUnit, GWEI, 9).replaceAll(',', ''), tip: formatAmount(fee.tip, GWEI, 9).replaceAll(',', '') })}>
              Set own value
            </button>
          )}
        </>
      )}
      {issue ? <p className="note issue" role="alert" data-testid="gas-own-issue">{issue}</p>
        : fee && fee.perUnit < now + fee.tip ? <p className="note" role="status">The network takes more than this now. Your J-batch waits five minutes for the price to fall. Then it comes back here, and you sign again.</p> : null}
      <div className="kv"><span className="k">Gas limit, estimated</span><span className="v num">{formatAmount(price.units, asTokenDecimals(0), 0)}</span></div>
      <div className="kv"><span className="k">Most you can pay{count > 1 ? ` for the first of ${count} transactions` : ''}</span><span className="v num" data-testid="gas-total">{both(total, formatFee(total, coin))}</span></div>
      {count > 1 ? (
        <div className="kv"><span className="k">All {count}, if the price stays</span><span className="v num" data-testid="gas-total-all">{both(gasOfAll(price) * perUnit, formatFee(gasOfAll(price) * perUnit, coin))}</span></div>
      ) : null}
      <div className="kv">
        <span className="k">{sponsored ? 'Paid by' : 'You have'}</span>
        <span className="v num">{sponsored ? `another key on ${network || 'this network'}` : native === null ? 'not known now' : both(native, `${formatAmount(native, coin.decimals, 6)} ${coin.symbol}`)}</span>
      </div>
    </div>
  );
}
