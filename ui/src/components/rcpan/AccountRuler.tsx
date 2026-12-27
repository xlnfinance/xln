import { useState, type ComponentProps } from 'react';
import { Icon } from '../Icons';
import { TokenMark } from '../Marks';
import { letOwe } from '../account/manage-parts';
import { TokenSection } from '../account/TokenSection';
import { rowAmount, tokenMoney } from '../home/money';
import { formatUsdMinor } from '../../runtime/format';
import { useApp } from '../../runtime/store';
import { catalogForDepository, getTokenMeta } from '../../runtime/token-meta';
import type { AccountTokenView, AccountView, WalletView } from '../../runtime/views';
import { SimulateDispute } from '../value/DisputeSimulation';
import { creditNotes, ValueKey, ValueLegend, VisualValue } from '../value/VisualValue';
import { tokenWaits, useAccountWaits, type Wait } from '../value/waits';
import { DisputeEstimate } from './DisputeEstimate';
import { accountScale, cappedPosition, usdText } from './position';
import './ruler.css';

type Props = Pick<ComponentProps<typeof TokenSection>, 'preview' | 'onQuickAction'> & {
  wallet: WalletView;
  account: AccountView;
  active: AccountTokenView[];
  empty: AccountTokenView[];
};

/** The balances of one Account: the sum and every token, each with its bar and what a dispute would give back. */
export function AccountRuler({ wallet, account, active, empty, preview, onQuickAction }: Props) {
  const [prefs, setPrefs] = useState(false);
  const [independent, setIndependent] = useState(false);
  const [unused, setUnused] = useState(false);
  const external = useApp(s => s.externalWallet);
  const metadata = useApp(s => s.tokenCatalog);
  const { depositoryAddress, chainId } = account.doc.state.domain;
  const catalog = catalogForDepository(external, metadata, depositoryAddress, chainId);
  const snapshot = account.doc.creditorPolicy;
  const waits = useAccountWaits(account, wallet.entityId, wallet.frame?.activeEntity?.core, catalog);
  const policy =
    snapshot?.entityId === wallet.entityId && snapshot.counterpartyId === account.counterpartyId ? snapshot : null;
  const bounded = policy && policy.status !== 'unconfigured';
  const scale = active.length > 1 ? accountScale(active, account.disputed, catalog, policy) : null;
  const limit = policy?.usdCreditLimitMinor ?? null;
  const single = active.length === 1;
  return (
    <div className="card rc-account">
      <div className="rc-top">
        <ValueLegend />
        {active.length > 1 && (
          <button
            type="button"
            className="rc-settings"
            onClick={() => setPrefs(v => !v)}
            aria-expanded={prefs}
            aria-label="Scale and credit lines"
          >
            <Icon name="settings" size={17} />
          </button>
        )}
      </div>
      {prefs && active.length > 1 && (
        <div className="rc-options">
          {scale && (
            <>
              <div className="rc-modes">
                {['Shared USD', 'Per asset'].map((mode, i) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={independent === Boolean(i)}
                    onClick={() => setIndependent(Boolean(i))}
                  >
                    {mode}
                  </button>
                ))}
              </div>
              <div>The opened numbers, in dollars at reference prices or in each token</div>
              <div>
                Credit to you <b>{usdText(scale.total.ownLimit)}</b>
                {bounded ? ' · “Can receive” is an estimate of the shared credit' : (
                  <>
                    {' '}
                    · to them <b>{usdText(scale.total.peerLimit)}</b>
                  </>
                )}
              </div>
            </>
          )}
          <ValueKey />
        </div>
      )}
      {scale ? (
        // Its tokens stand right below with their bars, so the sum is a number and draws no second one.
        <VisualValue size="account" ownBar="never" name="Account, in dollars" value={usdText(scale.total.signed)} position={scale.total} waits={waits}
          receive={bounded === null ? 'unknown' : bounded ? 'estimate' : 'exact'} dispute={{ wallet, accounts: [account], catalog }} testId="account-ruler"
          notes={account.disputed ? [] : creditNotes(account.label, scale.total, usdText, limit === null ? null : formatUsdMinor(limit))}
          actions={onQuickAction ? (
            <>
              <button type="button" className="btn" onClick={() => onQuickAction('extend')}>{letOwe(account.label)}</button>
              <button type="button" className="btn" onClick={() => onQuickAction('credit')}>You may owe {account.label}</button>
            </>
          ) : null}>
          <DisputeEstimate wallet={wallet} account={account} tokens={active} weights={scale.weights} format={usdText} />
        </VisualValue>
      ) : active.length > 1 ? <span className="note">No total in dollars: a price is not known</span> : null}
      {(unused ? [...active, ...empty] : active).map((token, index) => (
        <TokenRow
          key={token.tokenId}
          {...{ wallet, account, token, catalog, policy, preview, onQuickAction }}
          inDollars={scale !== null && !independent}
          waits={tokenWaits(waits, token.tokenId, scale === null)}
          testId={single && index === 0 ? 'account-ruler' : undefined}
        />
      ))}
      {!scale ? <SimulateDispute scope={{ wallet, accounts: [account], catalog }} /> : null}
      {empty.length > 0 && (
        <button
          type="button"
          className="btn quiet"
          onClick={() => setUnused(v => !v)}
          data-testid="account-unused-lanes"
          data-open={unused ? 'yes' : 'no'}
        >
          {unused ? 'Hide' : 'Show'} {empty.length} unused ·{' '}
          {empty.map(t => getTokenMeta(t.tokenId, catalog).symbol).join(', ')}
        </button>
      )}
    </div>
  );
}

type RowProps = Pick<Props, 'wallet' | 'account'> & {
  preview: Props['preview'];
  onQuickAction: Props['onQuickAction'];
  token: AccountTokenView;
  catalog: ReturnType<typeof catalogForDepository>;
  policy: Parameters<typeof cappedPosition>[2];
  inDollars: boolean;
  waits: readonly Wait[];
  testId: string | undefined;
};

function TokenRow({ wallet, account, token, catalog, policy, preview, onQuickAction, inDollars, waits, testId }: RowProps) {
  const [open, setOpen] = useState(false);
  const id = token.tokenId;
  const meta = getTokenMeta(id, catalog);
  const name = meta.verified ? meta.symbol : '#' + id;
  const format = meta.verified ? tokenMoney(id, catalog) : (value: bigint) => `${value} raw`;
  // The same row as on Home: dollars, with the token and its unit under them.
  const amount = meta.verified ? rowAmount(id, token.signed, catalog) : { value: format(token.signed) };
  const position = accountScale([token], account.disputed, catalog, policy)?.total ?? null;
  const native = { position: cappedPosition(token, account.disputed, policy), format, unit: meta.verified ? meta.symbol : undefined };
  return (
    <section className="rc-asset" data-testid={`account-lane-${name}`}>
      <VisualValue
        name={name}
        {...amount}
        picture={<TokenMark tokenId={id} size={22} catalog={catalog} />}
        position={position}
        waits={waits}
        native={inDollars && position ? undefined : native}
        receive={policy ? 'exact' : 'unknown'}
        open={open}
        onToggle={() => setOpen(!open)}
        testId={testId ?? `asset-ruler-${name}`}
      >
        <DisputeEstimate wallet={wallet} account={account} tokens={[token]} weights={[1n]} format={value => (meta.verified ? `${format(value)} ${meta.symbol}` : format(value))} />
      </VisualValue>
      {meta.verified && (
        <TokenSection
          token={token}
          expanded={open}
          preview={preview?.tokenId === id ? preview : null}
          onQuickAction={onQuickAction}
        />
      )}
    </section>
  );
}
