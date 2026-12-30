import type { WalletView } from '../../runtime/views';
import { useApp } from '../../runtime/store';
import { MONEY_WORDS } from '../money-words';
import { usdText, valueAt } from '../rcpan/position';
import { useBalancePosition } from './money';

const ONLY = { accounts: false, reserve: false, onchain: false };

/**
 * The whole Entity in one thin line under its total: its money on-chain, then all its Accounts with what it owes at the right end.
 * It always fills its width, so it shows shares. The bars of the lists below share one ruler and show dollars.
 */
export function EntityBar({ wallet, lending, tokenId }: {
  wallet: WalletView;
  lending: ReadonlyMap<number, bigint>;
  tokenId: number | undefined;
}) {
  const places = useApp(s => s.places);
  const creditBars = useApp(s => s.creditBars);
  const accounts = useBalancePosition(wallet, lending, tokenId, { ...ONLY, accounts: places.accounts });
  const reserve = useBalancePosition(wallet, lending, tokenId, { ...ONLY, reserve: places.reserve });
  const onchain = useBalancePosition(wallet, lending, tokenId, { ...ONLY, onchain: places.onchain });
  const sections = [
    { title: null, kinds: [
      { kind: 'onchain', name: 'External on-chain', amount: valueAt(onchain.parts, 1) },
      { kind: 'reserve', name: 'Reserve', amount: valueAt(reserve.parts, 1) },
    ] },
    { title: 'All accounts', kinds: [
      { kind: 'secured', name: MONEY_WORDS.collateralized, amount: valueAt(accounts.parts, 1) },
      { kind: 'risk', name: MONEY_WORDS.unsecured, amount: valueAt(accounts.parts, 2) },
      { kind: 'owe', name: 'You owe', amount: valueAt(accounts.parts, 3) },
      { kind: 'credit', name: 'Unused credit', amount: creditBars ? valueAt(accounts.parts, 5) : 0n },
    ] },
  ].map(({ title, kinds }) => ({ title, kinds: kinds.filter(({ amount }) => amount > 0n) })).filter(({ kinds }) => kinds.length > 0);
  const whole = sections.flatMap(({ kinds }) => kinds).reduce((sum, { amount }) => sum + amount, 0n);
  if (whole === 0n) return null;
  const share = (amount: bigint) => Number((amount * 1_000_000n) / whole);
  return (
    <div className="entity-bar" data-testid="home-entity-bar">
      <div className="eb-line" aria-hidden="true">
        {sections.map(({ title, kinds }) => (
          <span key={title} style={{ flexGrow: kinds.reduce((sum, { amount }) => sum + share(amount), 0) }}>
            {kinds.map(({ kind, amount }) => <i key={kind} data-kind={kind} style={{ flexGrow: share(amount) }} />)}
          </span>
        ))}
      </div>
      <div className="eb-key">
        {sections.map(({ title, kinds }) => (
          <p key={title}>
            {title ? <strong>{title}</strong> : null}
            {kinds.map(({ kind, name, amount }) => <span key={kind}><i data-kind={kind} />{name} <b className="num">{usdText(amount)}</b></span>)}
          </p>
        ))}
      </div>
    </div>
  );
}
