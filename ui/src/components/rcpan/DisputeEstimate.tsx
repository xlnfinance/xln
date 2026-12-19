import { valueAt } from './position';
import { useEffect, useState } from 'react';
import type { AccountTokenView, AccountView, WalletView } from '../../runtime/views';
import { readReserves, recovery, type Snapshot } from './recovery';

type Props = {
  tokens: AccountTokenView[];
  account: AccountView;
  wallet: WalletView;
  weights: bigint[];
  format: (amount: bigint) => string;
};

function useSnapshot({ tokens, wallet, account }: Props) {
  const { entityId, signerId } = wallet;
  const { depositoryAddress, chainId } = account.doc.state.domain;
  const { counterpartyId, frameHeight } = account;
  const [state, setState] = useState<{ key: string; snapshot: Snapshot | null }>();
  const needs = tokens.some(({ derived: d }) => d.inOwnCredit || d.outPeerCredit);
  const key = [
    entityId,
    signerId,
    depositoryAddress,
    chainId,
    counterpartyId,
    frameHeight,
    ...tokens.flatMap(t => [t.tokenId, t.delta.ondelta, t.delta.offdelta, t.delta.collateral]),
  ].join('/');
  useEffect(() => {
    if (!needs) return;
    let current = true;
    const finish = (snapshot: Snapshot | null) => {
      if (current) setState({ key, snapshot });
      current = false;
    };
    const timeout = window.setTimeout(() => finish(null), 8000);
    void readReserves(entityId, signerId, counterpartyId, tokens, depositoryAddress, chainId).then(finish, () =>
      finish(null),
    );
    return () => {
      current = false;
      window.clearTimeout(timeout);
    };
  }, [key, needs]);
  return { needs, snapshot: state?.key === key ? state.snapshot : undefined };
}

export function DisputeEstimate(props: Props) {
  const { account, tokens, weights, format } = props;
  const { needs, snapshot } = useSnapshot(props);
  const rows = tokens.map(token => recovery(token, account.isLeft, snapshot?.balances.get(token.tokenId)));
  const sum = (field: keyof (typeof rows)[number]) =>
    rows.reduce((n, row, i) => n + (row[field] ?? 0n) * valueAt(weights, i), 0n);
  const line = (label: string, amount: bigint, danger = false) => (
    <div className={danger ? 'rc-risk' : ''}>
      <span>{label}</span>
      <b>{format(amount)}</b>
    </div>
  );
  const known = rows.every(r => r.estimate !== null);
  const allFromPeer =
    known && sum('peerNeed') > 0n && sum('collateral') === 0n && sum('ourNeed') === 0n && sum('atRisk') === 0n;
  const conditional =
    Boolean(account.doc.state.subcontracts?.size || account.doc.lendingBalances?.size) ||
    account.settlement !== 'none' ||
    tokens.some(({ derived: d }) => d.inTotalHold || d.outTotalHold);
  return (
    <div className="rc-estimate" aria-live="polite" data-testid="dispute-estimate">
      {known
        ? line(allFromPeer ? 'Dispute estimate · their reserves' : 'Dispute · estimated net', sum('estimate'))
        : line('Collateral share', sum('collateral'))}
      {sum('peerNeed') > 0n && (
        <>
          {!allFromPeer && line('From their reserves', sum('peerNeed'))}
          {known && line('Available at snapshot', sum('peerFree'))}
          {sum('atRisk') > 0n && line('Unpaid at snapshot', sum('atRisk'), true)}
        </>
      )}
      {sum('ourNeed') > 0n && (
        <>
          {line('From your reserves', sum('ourNeed'))}
          {known && line('Available to you', sum('ourFree'))}
          {sum('unpaid') > 0n && line('Remaining debt', sum('unpaid'), true)}
        </>
      )}
      {needs && (
        <small>
          {snapshot
            ? `Block ` + snapshot.block + ' · Reserves can change. Repayment isn’t guaranteed.'
            : snapshot === null
              ? 'Reserves unavailable. Repayment isn’t guaranteed.'
              : 'Checking reserves…'}
        </small>
      )}
      {conditional && <small>Base delta only. Open contracts and pending changes may alter the outcome.</small>}
    </div>
  );
}
