import { DeltaBar } from '../Bars';
import { useApp } from '../../runtime/store';
import type { AccountTokenView } from '../../runtime/views';

/** Balance backing and payment limits are different quantities; both use canonical deriveDelta fields. */
export function AccountBalance({
  token,
  receiveCapacity,
  disputed,
  closed,
  symbol,
  money,
}: {
  token: AccountTokenView;
  receiveCapacity: bigint;
  disputed: boolean;
  closed: boolean;
  symbol: string;
  money: (amount: bigint) => string;
}) {
  const d = token.derived;
  const proMode = useApp(s => s.proMode);
  return (
    <div className="account-funding">
      {!closed && <DeltaBar derived={d} tokenId={token.tokenId} />}
      <div className="account-backing">
        <span>
          <i className="sw c-coll" />
          {proMode ? 'Collateral-backed' : 'Backed in Jurisdiction'}{' '}
          <b className="num">
            {money(d.outCollateral)} {symbol}
          </b>
        </span>
        <span>
          <i className="sw c-risk" />
          {proMode ? 'At risk' : 'Owed to you without collateral'}{' '}
          <b className="num">
            {money(d.outPeerCredit)} {symbol}
          </b>
        </span>
        {d.inOwnCredit > 0n && (
          <span>
            <i className="sw c-debt" />
            You owe{' '}
            <b className="num">
              {money(d.inOwnCredit)} {symbol}
            </b>
          </span>
        )}
      </div>
      {disputed ? (
        <p className="note st-dispute">
          {closed
            ? 'Account permanently closed after dispute. Connect another account to resume payments.'
            : 'Account frozen by dispute. Payments are unavailable.'}
        </p>
      ) : null}
      <div className="account-limits">
        <span>
          Can send now
          <strong className="num">
            {money(disputed ? 0n : d.outCapacity)} {symbol}
          </strong>
        </span>
        <span>
          Can receive now
          <strong className="num">
            {money(disputed ? 0n : receiveCapacity)} {symbol}
          </strong>
        </span>
      </div>
      {(d.outTotalHold > 0n || d.inTotalHold > 0n) && (
        <p className="note">
          {proMode ? 'HTLC in flight' : 'On the way'}: {money(d.outTotalHold)} {symbol} out · {money(d.inTotalHold)} {symbol} in
        </p>
      )}
      <span className="account-link">Manage limits &amp; safety →</span>
    </div>
  );
}
