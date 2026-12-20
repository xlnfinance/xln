import { useState, type ComponentProps, type ReactNode } from 'react';
import { Icon } from '../Icons';
import { TokenIcon } from '../TokenPicker';
import { TokenSection } from '../account/TokenSection';
import { formatAmount } from '../../runtime/format';
import { useApp } from '../../runtime/store';
import { catalogForDepository, getTokenMeta } from '../../runtime/token-meta';
import type { AccountTokenView, AccountView, WalletView } from '../../runtime/views';
import { DisputeEstimate } from './DisputeEstimate';
import { accountScale, geometry, cappedPosition, valueAt, type Position } from './position';
import './ruler.css';

const colors = ['room', 'secure', 'owed', 'debt', 'secure', 'room'];
type Format = (amount: bigint) => string;

function Rail({ row, scale }: { row: Position; scale: Position }) {
  const g = geometry(row, scale);
  if (!g) return <span className="rc-rail rc-empty" />;
  const { left, span, max, marker, percent } = g;
  const bracket = (start: bigint, width: bigint) =>
    width > 0n && <span className="rc-bracket" style={{ left: percent(start), width: percent(width) }} />;
  return (
    <span className="rc-rail" aria-hidden="true">
      <span className="rc-band" style={{ left: percent(left), width: percent(span) }}>
        {row.parts.map(
          (n, i) =>
            n > 0n && (
              <i key={i} className={`rc-${colors[i]}`} style={{ width: Number((n * 1000000n) / span) / 10000 + '%' }} />
            ),
        )}
      </span>
      <span className="rc-ticks" style={{ clipPath: `inset(0 ${percent(max - left - span)} 0 ${percent(left)})` }} />
      {bracket(left, valueAt(row.parts, 0))}
      {bracket(left + span - valueAt(row.parts, 5), valueAt(row.parts, 5))}
      <i className="rc-marker" style={{ left: percent(marker) }} />
    </span>
  );
}

function RulerButton({
  row,
  scale,
  format,
  name,
  open,
  toggle,
  children,
  summary = false,
  bounded,
}: {
  row: Position;
  scale: Position;
  format: Format;
  name: string;
  open: boolean;
  toggle: () => void;
  children: ReactNode;
  summary?: boolean;
  bounded: boolean | null;
}) {
  const send = format(row.out);
  const receive = bounded === null ? '—' : (bounded && row.incoming ? '≤ ' : '') + format(row.incoming);
  const balance = format(row.signed);
  return (
    <button
      type="button"
      className={summary ? 'rc-row rc-summary' : 'rc-row'}
      aria-expanded={open}
      data-testid={summary ? 'account-ruler' : `asset-ruler-${name}`}
      onClick={toggle}
      aria-label={`${name} · net ${balance} · send ${send} · receive ${receive} · dispute estimate`}
    >
      <span className="rc-head">
        {children}
        {row.out !== row.signed && (
          <b title="Net" className={row.signed < 0n ? 'rc-negative' : ''}>
            {balance}
          </b>
        )}
      </span>
      <Rail row={row} scale={scale} />
      <span className="rc-ends">
        <strong title={row.out === row.signed ? 'Net and can send' : 'Can send'}>{send} ↗</strong>
        <span
          title={
            bounded ? 'Receive estimate · shared limit at reference prices, subject to a fresh quote' : 'Can receive'
          }
        >
          ← {receive}
        </span>
      </span>
    </button>
  );
}

type Props = Pick<ComponentProps<typeof TokenSection>, 'preview' | 'onQuickAction'> & {
  wallet: WalletView;
  account: AccountView;
  active: AccountTokenView[];
  empty: AccountTokenView[];
};

export function AccountRuler({ wallet, account, active, empty, preview, onQuickAction }: Props) {
  const [open, setOpen] = useState<number | 'all' | null>(null);
  const [prefs, setPrefs] = useState(false);
  const [independent, setIndependent] = useState(false);
  const [unused, setUnused] = useState(false);
  const external = useApp(s => s.externalWallet);
  const metadata = useApp(s => s.tokenCatalog);
  const { depositoryAddress, chainId } = account.doc.state.domain;
  const catalog = catalogForDepository(external, metadata, depositoryAddress, chainId);
  const snapshot = account.doc.creditorPolicy;
  const policy =
    snapshot?.entityId === wallet.entityId && snapshot.counterpartyId === account.counterpartyId ? snapshot : null;
  const bounded = policy && policy.status !== 'unconfigured';
  const scale = active.length > 1 ? accountScale(active, account.disputed, catalog, policy) : null;
  const single = active.length === 1;
  const toggle = (id: number | 'all') => setOpen(current => (current === id ? null : id));
  return (
    <div className="card rc-account">
      {active.length > 1 && (
        <div className="rc-top">
          <button
            type="button"
            className="rc-settings"
            onClick={() => setPrefs(v => !v)}
            aria-expanded={prefs}
            aria-label="Scale and credit lines"
          >
            <Icon name="settings" size={17} />
          </button>
          {scale ? (
            <RulerButton
              bounded={bounded}
              summary
              row={scale.total}
              scale={scale.total}
              name="Account, reference USD"
              format={scale.usd}
              open={open === 'all'}
              toggle={() => toggle('all')}
            >
              <span>≈ USD</span>
            </RulerButton>
          ) : (
            <span className="note">Account total unavailable · missing price or token data</span>
          )}
          {prefs && (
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
                  <div>Reference prices · ↗ send · ← receive</div>
                  <div>
                    Credit to you <b>{scale.usd(scale.total.ownLimit)}</b>
                    {!bounded && (
                      <>
                        {' '}
                        · to them <b>{scale.usd(scale.total.peerLimit)}</b>
                      </>
                    )}
                    {bounded && ' · ← shared credit estimate'}
                  </div>
                </>
              )}
              <div className="rc-key">
                <span>
                  <i className="rc-secure" />
                  Collateral
                </span>
                <span>
                  <i className="rc-owed" />
                  Owed to you
                </span>
                <span>
                  <i className="rc-debt" />
                  You owe
                </span>
                <span>
                  <i className="rc-room" />
                  Unused credit
                </span>
              </div>
            </div>
          )}
          {open === 'all' && scale && (
            <DisputeEstimate
              wallet={wallet}
              account={account}
              tokens={active}
              weights={scale.weights}
              format={scale.usd}
            />
          )}
        </div>
      )}
      {(unused ? [...active, ...empty] : active).map((token, index) => {
        const id = token.tokenId;
        const meta = getTokenMeta(id, catalog);
        const name = meta.verified ? meta.symbol : '#' + id;
        const format = (value: bigint) => {
          if (!meta.verified) return value.toString() + ' raw';
          const amount = formatAmount(value, meta.decimals, 6);
          return value && (amount === '0' || amount === '−0') ? (value < 0n ? '−' : '') + '<0.000001' : amount;
        };
        const native = cappedPosition(token, account.disputed, policy);
        const shared = !independent && scale?.rows[index];
        const expanded = open === id;
        return (
          <section
            key={id}
            className={single && index === 0 ? 'card rc-asset rc-single' : 'card rc-asset'}
            data-testid={`account-lane-${name}`}
          >
            <RulerButton
              bounded={bounded === null ? null : false}
              summary={single && index === 0}
              row={shared || native}
              scale={shared && scale ? scale.total : native}
              format={shared && scale ? scale.usd : format}
              name={name}
              open={expanded}
              toggle={() => toggle(id)}
            >
              <span>
                <TokenIcon tokenId={id} size="sm" catalog={catalog} />
                {name}
              </span>
            </RulerButton>
            {expanded && (
              <DisputeEstimate wallet={wallet} account={account} tokens={[token]} weights={[1n]} format={format} />
            )}
            {meta.verified && (
              <TokenSection
                token={token}
                expanded={expanded}
                preview={preview?.tokenId === id ? preview : null}
                onQuickAction={onQuickAction}
              />
            )}
          </section>
        );
      })}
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
