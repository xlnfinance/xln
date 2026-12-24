import { useState } from 'react';
import type { TokenDecimals } from '@xln/core/account/tx/units';
import { automaticCollateralStarts, type AutomaticAsset } from '../../runtime/financial/collateral-policy';
import { useSubmission } from '../../runtime/hooks';
import type { TokenCatalogEntry } from '../../runtime/token-meta';
import { Icon } from '../Icons';
import { TokenIcon } from '../TokenPicker';
import { limitFields, parseLimits, sameLimits, type Limits } from './limits';

type Props = {
  limits: Limits;
  decimals: TokenDecimals;
  catalog: readonly TokenCatalogEntry[];
  /** Tokens without a dollar rate. The account limit does not bound them. */
  uncounted: readonly number[];
  /** Assets of this Account for which the wallet asks for collateral by itself. */
  automatic: readonly AutomaticAsset[];
  disabled: boolean;
  changed?: boolean;
  onClose: () => void;
  onSave: (limits: Limits) => Promise<void>;
};

export function CreditLimitForm({
  limits,
  decimals,
  catalog,
  uncounted,
  automatic,
  disabled,
  changed: changedProp = false,
  onClose,
  onSave,
}: Props) {
  const [initial] = useState(limits);
  const [initialFields] = useState(() => limitFields(initial, catalog, decimals));
  const [fields, setFields] = useState(initialFields);
  const { busy, submit } = useSubmission<'limits'>();
  const hasChanged = Boolean(changedProp) || !sameLimits(initial, limits);
  const dirty = fields.usd !== initialFields.usd
    || fields.feePercent !== initialFields.feePercent
    || catalog.some(meta => (fields.tokens[meta.tokenId] ?? '') !== (initialFields.tokens[meta.tokenId] ?? ''));
  const count = Object.keys(initial.tokenHardLimits).length;
  let next: Limits | null = null;
  let error = '';
  try {
    next = parseLimits(fields, initial, catalog, decimals);
  } catch (cause) {
    error = cause instanceof Error ? cause.message : 'Invalid credit limit';
  }
  const locked = disabled || Boolean(busy) || hasChanged;
  return (
    <section className="card inspector-card" role="dialog" aria-label="Credit limit" data-testid="account-credit-form">
      <div className="inspector-head">
        <h3 className="caps">Credit limit</h3>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
          <Icon name="close" size={15} />
        </button>
      </div>
      <form
        onSubmit={event => {
          event.preventDefault();
          const validated = next;
          if (!locked && validated && !sameLimits(initial, validated)) void submit('limits', () => onSave(validated));
        }}
      >
        <label className="field">
          <span className="field-label">Maximum they can owe you</span>
          <span className="field-row">
            <input
              className="input big"
              inputMode="decimal"
              aria-label="Account limit in USD"
              autoComplete="off"
              maxLength={90}
              placeholder="0"
              value={fields.usd}
              disabled={locked}
              autoFocus
              onChange={event => setFields({ ...fields, usd: event.target.value })}
            />
            <span className="muted">USD</span>
          </span>
        </label>
        <details className="rc-caps">
          <summary>Limits per currency{count ? ` · ${count}` : ''}</summary>
          {catalog.map(meta => (
            <label key={meta.tokenId} className="field-row">
              <TokenIcon tokenId={meta.tokenId} catalog={catalog} size="sm" />
              {meta.symbol}
              <input
                className="input"
                inputMode="decimal"
                aria-label={`${meta.symbol} limit`}
                autoComplete="off"
                maxLength={90}
                placeholder="No extra limit"
                disabled={locked}
                value={fields.tokens[meta.tokenId] ?? ''}
                onChange={event =>
                  setFields({ ...fields, tokens: { ...fields.tokens, [meta.tokenId]: event.target.value } })
                }
              />
              {uncounted.includes(meta.tokenId) && <span className="note">Not counted in your dollar limit</span>}
            </label>
          ))}
          <p className="note">Empty means no extra limit. Zero allows no new debt.</p>
        </details>
        <label className="field">
          <span className="field-label">Automatic collateral, for a fee below</span>
          <span className="field-row">
            <input
              className="input"
              inputMode="decimal"
              aria-label="Fee below percent"
              autoComplete="off"
              maxLength={6}
              value={fields.feePercent}
              disabled={locked}
              onChange={event => setFields({ ...fields, feePercent: event.target.value })}
            />
            <span className="muted">%</span>
          </span>
        </label>
        <p className="note">The network fee is included. Zero turns it off.</p>
        {next !== null && next.maxRebalanceFeeBps > 0 && automatic.length > 0 && (
          <p className="note" data-testid="credit-auto-start">{automaticCollateralStarts(automatic, next.maxRebalanceFeeBps)}</p>
        )}
        <p className="note">At the limit they cannot owe you more. They can always pay back.</p>
        {hasChanged && <p role="alert">The limits changed meanwhile. Open this form again.</p>}
        {(dirty || Boolean(fields.usd)) && error && <p role="alert">{error}</p>}
        <button type="submit" className="btn primary" disabled={locked || !next || sameLimits(initial, next)}>
          {busy ? 'Saving…' : 'Save limits'}
        </button>
      </form>
    </section>
  );
}
