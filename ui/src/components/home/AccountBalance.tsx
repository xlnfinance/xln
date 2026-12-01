import { DeltaBar } from '../Bars';
import type { AccountTokenView } from '../../runtime/views';

/** Balance backing and payment limits are different quantities; both use canonical deriveDelta fields. */
export function AccountBalance({
  token,
  disputed,
  closed,
  symbol,
  money,
}: {
  token: AccountTokenView;
  disputed: boolean;
  closed: boolean;
  symbol: string;
  money: (amount: bigint) => string;
}) {
  const d = token.derived;
  return (
    <div className="account-funding">
      <DeltaBar derived={d} tokenId={token.tokenId} />
      <div className="account-backing">
        <span>
          <i className="sw c-coll" />
          Collateral-backed{' '}
          <b className="num">
            {money(d.outCollateral)} {symbol}
          </b>
        </span>
        <span>
          <i className="sw c-risk" />
          At risk{' '}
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
            {money(disputed ? 0n : d.inCapacity)} {symbol}
          </strong>
        </span>
      </div>
      {(d.outTotalHold > 0n || d.inTotalHold > 0n) && (
        <p className="note">
          HTLC in flight: {money(d.outTotalHold)} {symbol} out · {money(d.inTotalHold)} {symbol} in
        </p>
      )}
      <span className="account-link">Inspect RCPAN limits &amp; dispute controls →</span>
    </div>
  );
}
