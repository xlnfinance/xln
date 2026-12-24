import { useEffect, useState } from 'react';
import { MANAGE, PageHead } from '../components/PageHead';
import { useLocation, useNavigate } from 'react-router-dom';
import { Bar } from '../components/Bars';
import { CopyId } from '../components/CopyId';
import { ReceiveCapacity } from '../components/ReceiveCapacity';
import { Icon } from '../components/Icons';
import { TokenIcon } from '../components/TokenPicker';
import { useApp } from '../runtime/store';
import { formatMoney, parseAmount, shortId } from '../runtime/format';
import { getTokenMeta, knownTokenIds } from '../runtime/token-meta';
import { usdOf } from '../runtime/financial/prices';
import { useWallet } from '../runtime/views';
import { requestFaucet, requestExternalWalletRefresh, type FaucetKind } from '../runtime/financial/external';
import { nativeGasAsset, networkAddress } from '../runtime/financial/move';
import { offersTestMoney } from '../runtime/financial/test-money';
import { debtGroups, enforceDebts, openDebtsByDebtor, type DebtGroup } from '../runtime/financial/debts';
import { getAdapter } from '../runtime/adapter';
import type { DebtEntry } from '@xln/core/types/finance/debt';
import { accountNetBalance } from '@xln/frontend/lib/utils/ui/accountBalance';

/**
 * Money outside the bilateral accounts: the signer's on-chain wallet with
 * its Depository allowances, the faucets a test runtime offers, and the
 * Depository's debt ledger against this entity.
 */
export function Assets() {
  const navigate = useNavigate();
  const { hash } = useLocation();
  const faucetOnly = hash === '#faucets';
  const entityId = useApp(s => s.activeEntityId);
  const toast = useApp(s => s.toast);
  const wallet = useWallet(entityId);
  const external = useApp(s => s.externalWallet);
  const [busy, setBusy] = useState<string | null>(null);
  // A debt payment takes minutes on a live chain, so it closes its own button only, never the faucets or other debts.
  const [awaitedDebts, setAwaitedDebts] = useState<readonly string[]>([]);
  const [faucetAmount, setFaucetAmount] = useState('100');
  const [faucetTokenId, setFaucetTokenId] = useState(1);
  const [faucetNotice, setFaucetNotice] = useState<{ kind: 'pending' | 'accepted' | 'error'; text: string } | null>(
    null,
  );
  const debts = debtGroups(wallet.frame);
  const hubs = wallet.accounts.filter(account => account.isHub && !account.disputed);
  const [faucetHubId, setFaucetHubId] = useState('');
  const faucetHub = hubs.find(account => account.counterpartyId === faucetHubId) ?? hubs[0];
  const faucetMeta = getTokenMeta(faucetTokenId);
  const chainId = wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId;
  const gasAsset = nativeGasAsset(chainId);
  let faucetRequired = 0n;
  try {
    faucetRequired = parseAmount(faucetAmount, faucetMeta.decimals);
  } catch {
    /* The amount field may be incomplete while typing. */
  }
  const faucetDerived = faucetHub?.tokens.find(token => token.tokenId === faucetTokenId)?.derived;
  const faucetCapacity = faucetDerived?.inCapacity ?? 0n;
  const faucetAccountBalance = faucetDerived ? accountNetBalance(faucetDerived) : 0n;
  const faucetReserveBalance = wallet.reserves
    .filter(row => row.tokenId === faucetTokenId)
    .reduce((sum, row) => sum + row.amount, 0n);
  const canReceiveFaucet = Boolean(faucetHub && faucetRequired > 0n && faucetCapacity >= faucetRequired);
  useEffect(() => {
    if (hash === '#faucets') document.getElementById('faucets')?.scrollIntoView({ block: 'start' });
  }, [hash]);

  const run = async (key: string, label: string, work: () => Promise<void>): Promise<void> => {
    const debt = key.startsWith('debt-');
    if (debt) setAwaitedDebts(keys => [...keys, key]);
    else setBusy(key);
    if (key.startsWith('faucet-')) setFaucetNotice({ kind: 'pending', text: 'Requesting test money…' });
    try {
      await work();
      if (key.startsWith('faucet-')) setFaucetNotice({ kind: 'accepted', text: label });
      else toast(label);
      requestExternalWalletRefresh();
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (key.startsWith('faucet-')) setFaucetNotice({ kind: 'error', text });
      else toast(text, 'danger');
    } finally {
      if (debt) setAwaitedDebts(keys => keys.filter(other => other !== key));
      else setBusy(null);
    }
  };

  const faucet = (kind: FaucetKind): Promise<void> =>
    run(
      `faucet-${kind}`,
      kind === 'offchain'
        ? 'Payment requested. Your Account balance updates when the hub payment is confirmed.'
        : `Request accepted. Check ${kind === 'reserve' ? 'your Reserve on Home' : 'your Jurisdiction balance'}.`,
      async () => {
        if (kind === 'offchain' && !canReceiveFaucet)
          throw new Error('Prepare capacity in the selected account before requesting this payment.');
        const amount = faucetAmount.trim() || '0';
        await requestFaucet(kind, {
          jurisdiction: wallet.jurisdiction,
          entityId: wallet.entityId,
          signerId: wallet.signerId,
          runtimeId: getAdapter()?.runtimeId ?? '',
          ...(faucetHub ? { hubEntityId: faucetHub.counterpartyId } : {}),
          tokenId: faucetTokenId,
          tokenSymbol: kind === 'gas' ? gasAsset.symbol : faucetMeta.symbol,
          amount,
        });
      },
    );

  return (
    <div className="screen fade-in">
      <PageHead title={faucetOnly ? 'Add test money' : 'Assets'} parent={MANAGE} />
      <div className={faucetOnly ? 'faucet-page' : 'two-col'}>
        {!faucetOnly && (
          <div>
            <div className="card" data-testid="external-wallet">
              <div className="sect" style={{ marginTop: 0 }}>
                <h3 className="caps">Jurisdiction</h3>
                <button type="button" className="more" onClick={requestExternalWalletRefresh}>
                  Refresh
                </button>
              </div>
              <div className="kv">
                <span className="k">Signer</span>
                <span className="v" style={{ fontWeight: 400 }}>
                  <CopyId value={networkAddress(wallet.signerId, chainId)} label="Signer address" />
                </span>
              </div>
              <p className="note">
                Gas and fungible tokens at your signing address. Company share reserves are in{' '}
                <button type="button" className="more" onClick={() => navigate('/ownership')}>
                  Ownership
                </button>
                ; external NFT and share balances are not shown here.
              </p>
              {external ? (
                <>
                  <div className="kv">
                    <span className="k">Depository</span>
                    <span className="v mono" style={{ fontWeight: 400 }}>
                      {shortId(external.depository, 8, 6)}
                    </span>
                  </div>
                  <div className="kv">
                    <span className="k">Gas</span>
                    <span className="v num">
                      {external.native === null ? '—' : `${formatMoney(external.native, gasAsset.decimals, 4)} ${gasAsset.symbol}`}
                      {external.native === 0n && offersTestMoney(chainId) ? (
                        <button type="button" className="btn sm" style={{ marginLeft: 8 }} disabled={busy !== null || !wallet.jurisdiction} onClick={() => void faucet('gas')}>
                          Get test {gasAsset.symbol}
                        </button>
                      ) : null}
                    </span>
                  </div>
                  {external.rows.map((row, index) => (
                    <div
                      key={row.tokenId}
                      className={`row${index === 0 ? ' first' : ''}`}
                      data-testid={`external-row-${row.symbol}`}
                    >
                      <span className="rt">
                        <TokenIcon tokenId={row.tokenId} />
                        <span className="tx">
                          <span className="t">{row.symbol}</span>
                          <span className="s">
                            {row.error
                              ? row.error
                              : row.allowanceError ? `Allowance unavailable: ${row.allowanceError}` : row.allowance === null
                                ? row.name
                                : `Depository may pull ${formatMoney(row.allowance, row.decimals)}`}
                          </span>
                        </span>
                        <span className="r">
                          <span className="v num" data-testid={`external-balance-${row.symbol}`}>
                            {formatMoney(row.balance, row.decimals)}
                          </span>
                        </span>
                      </span>
                      <span className="rb" style={{ display: 'block' }}>
                        <Bar segments={[{ usd: usdOf(row.tokenId, row.balance), kind: 'onchain' }]} height={4} />
                      </span>
                    </div>
                  ))}
                  <div className="actions" style={{ marginTop: 12 }}>
                    <button type="button" className="btn" onClick={() => navigate('/move?from=external&to=reserve')}>
                      <Icon name="arrow" size={15} />
                      Move into reserve
                    </button>
                  </div>
                </>
              ) : (
                <p className="note" style={{ marginTop: 8 }}>
                  Reading the Jurisdiction…
                </p>
              )}
            </div>

            <div className="card" data-testid="debts">
              <h3 className="caps">Debts</h3>
              {debts.owed.length === 0 && debts.owedToUs.length === 0 ? (
                <p className="note" style={{ marginTop: 8 }}>
                  No debts on the Depository. A debt appears when a settlement or dispute closes with more owed than
                  there was collateral.
                </p>
              ) : null}
              {[...debts.owed, ...debts.owedToUs].map(group => (
                <DebtRows
                  key={`${group.direction}-${group.tokenId}`}
                  group={group}
                  names={wallet.names}
                  awaited={awaitedDebts}
                  onEnforce={(debtorId, debtorName, entries) =>
                    void run(
                      debtKey(group, debtorId),
                      group.direction === 'out'
                        ? 'Your reserve paid this debt. The list shows what is still open.'
                        : `${debtorName} paid from its reserve. The money is in your reserve; the list shows what is still open.`,
                      () =>
                        enforceDebts({
                          entityId: wallet.entityId,
                          signerId: wallet.signerId,
                          jurisdictionName: wallet.jurisdiction,
                          debtorId,
                          debtorName,
                          tokenId: group.tokenId,
                          tokenSymbol: getTokenMeta(group.tokenId).symbol,
                          debts: entries,
                        }),
                    )
                  }
                />
              ))}
            </div>
          </div>
        )}
        <div className="aside">
          {offersTestMoney(chainId) ? <div className="card" id="faucets" data-testid="faucets" style={{ scrollMarginTop: 20 }}>
            <h3 className="caps">Test network funds</h3>
            <p className="note" style={{ marginTop: 8 }}>
              Receive test funds to try payments and swaps. These tokens have no monetary value.
            </p>
            <div className="kv">
              <span className="k">Account · {faucetHub?.label ?? 'no hub'}</span>
              <b className="v num" data-testid="faucet-account-balance">
                {formatMoney(faucetAccountBalance, faucetMeta.decimals)} {faucetMeta.symbol}
              </b>
            </div>
            <div className="kv">
              <span className="k">Reserve</span>
              <b className="v num" data-testid="faucet-reserve-balance">
                {formatMoney(faucetReserveBalance, faucetMeta.decimals)} {faucetMeta.symbol}
              </b>
            </div>
            <div className="field">
              <span className="field-label">Token</span>
              <div className="mode-grid compact">
                {knownTokenIds().map(id => (
                  <button
                    key={id}
                    type="button"
                    className={`mode-card${faucetTokenId === id ? ' active' : ''}`}
                    onClick={() => setFaucetTokenId(id)}
                    aria-pressed={faucetTokenId === id}
                  >
                    <span className="t">{getTokenMeta(id).symbol}</span>
                  </button>
                ))}
              </div>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="faucet-amount">
                Amount
              </label>
              <div className="field-row">
                <input
                  id="faucet-amount"
                  className="input"
                  inputMode="decimal"
                  value={faucetAmount}
                  onChange={event => setFaucetAmount(event.target.value)}
                  data-testid="faucet-amount"
                />
                <span className="muted">{faucetMeta.symbol}</span>
              </div>
            </div>
            {hubs.length > 1 ? (
              <label className="field">
                Receive through
                <select
                  className="input"
                  value={faucetHub?.counterpartyId ?? ''}
                  onChange={event => setFaucetHubId(event.target.value)}
                  data-testid="faucet-hub"
                >
                  {hubs.map(account => (
                    <option key={account.counterpartyId} value={account.counterpartyId}>
                      {account.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {!faucetHub ? (
              <p className="note" role="status">
                No open hub account. Open one from Home to receive off-chain; wallet and Reserve faucets are still
                available.
              </p>
            ) : null}
            {faucetHub && faucetRequired > 0n ? (
              <ReceiveCapacity
                account={faucetHub.doc.state}
                ownerEntityId={wallet.entityId}
                signerId={wallet.signerId}
                counterpartyEntityId={faucetHub.counterpartyId}
                accountLabel={faucetHub.label}
                jurisdiction={wallet.jurisdiction}
                tokenId={faucetTokenId}
                requiredAmount={faucetRequired}
                disabled={busy !== null}
              />
            ) : null}
            <div style={{ display: 'grid', gap: 8 }}>
              <button
                type="button"
                className="btn primary"
                disabled={busy !== null || !canReceiveFaucet}
                onClick={() => void faucet('offchain')}
                data-testid="faucet-offchain"
              >
                {busy === 'faucet-offchain'
                  ? 'Asking…'
                  : `Receive ${faucetMeta.symbol} from ${faucetHub?.label ?? 'hub'}`}
              </button>
              <details className="disclosure" open={!faucetOnly}>
                <summary>Jurisdiction & reserve funding</summary>
                <p className="note">
                  For deposits and settlement. Move these funds into an Account before making instant payments.
                </p>
                <div className="stack">
                  {!wallet.jurisdiction && (
                    <p id="faucet-network-pending" className="note" role="status">Waiting for the wallet network before requesting gas or Jurisdiction tokens.</p>
                  )}
                  <button
                    type="button"
                    className="btn"
                    disabled={busy !== null || !wallet.jurisdiction || faucetRequired <= 0n}
                    aria-describedby={!wallet.jurisdiction ? 'faucet-network-pending' : undefined}
                    onClick={() => void faucet('erc20')}
                    data-testid="faucet-erc20"
                  >
                    {busy === 'faucet-erc20' ? 'Minting…' : `${faucetMeta.symbol} to my Jurisdiction wallet`}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={busy !== null || !wallet.jurisdiction}
                    aria-describedby={!wallet.jurisdiction ? 'faucet-network-pending' : undefined}
                    onClick={() => void faucet('gas')}
                    data-testid="faucet-gas"
                  >
                    {busy === 'faucet-gas' ? 'Sending…' : `Get test ${gasAsset.symbol} for gas`}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={busy !== null || faucetRequired <= 0n}
                    onClick={() => void faucet('reserve')}
                    data-testid="faucet-reserve"
                  >
                    {busy === 'faucet-reserve' ? 'Asking…' : `${faucetMeta.symbol} straight into my reserve`}
                  </button>
                </div>
              </details>
            </div>
            {faucetNotice ? (
              <p
                className="note"
                style={{ overflowWrap: 'anywhere', color: faucetNotice.kind === 'error' ? 'var(--debt)' : undefined }}
                role={faucetNotice.kind === 'error' ? 'alert' : 'status'}
                data-testid="faucet-status"
              >
                {faucetNotice.text}
              </p>
            ) : null}
          </div> : null}
        </div>
      </div>
    </div>
  );
}

export const debtKey = (group: DebtGroup, debtorId: string): string =>
  `debt-${group.direction}-${group.tokenId}-${debtorId}`;

export function DebtRows({
  group,
  names,
  awaited,
  onEnforce,
}: {
  group: DebtGroup;
  names: Map<string, string>;
  /** Keys of the debt payments that still wait for the chain. */
  awaited: readonly string[];
  onEnforce: (debtorId: string, debtorName: string, entries: DebtEntry[]) => void;
}) {
  const commandReady = useApp(s => s.commandReady);
  const meta = getTokenMeta(group.tokenId);
  const open = group.entries.filter(entry => entry.remainingAmount > 0n);
  const nameOf = (id: string): string => names.get(id.toLowerCase()) || shortId(id, 8, 4);
  return (
    <div style={{ marginTop: 10 }} data-testid={`debt-group-${group.direction}-${meta.symbol}`}>
      <div className="kv">
        <span className="k">
          {group.direction === 'out' ? 'You owe' : 'Owed to you'} · {meta.symbol}
        </span>
        <span className={`v num ${group.direction === 'out' ? 'st-pending' : 'st-settled'}`}>
          {formatMoney(group.outstanding, meta.decimals)}
        </span>
      </div>
      {open.slice(0, 6).map(entry => (
        <div key={entry.debtId} className="kv">
          <span className="k">
            #{entry.currentDebtIndex ?? entry.createdDebtIndex} · {nameOf(String(entry.counterparty))}
          </span>
          <span className="v num" style={{ fontWeight: 400 }}>
            {formatMoney(entry.remainingAmount, meta.decimals)} of {formatMoney(entry.createdAmount, meta.decimals)}
          </span>
        </div>
      ))}
      {Array.from(openDebtsByDebtor(group), ([debtorId, entries]) => (
        <button
          key={debtorId}
          type="button"
          className="btn ghost sm"
          style={{ marginTop: 8, marginRight: 8 }}
          disabled={awaited.includes(debtKey(group, debtorId)) || !commandReady}
          onClick={() => onEnforce(debtorId, nameOf(debtorId), entries)}
          data-testid={group.direction === 'out' ? `debt-enforce-${meta.symbol}` : `debt-collect-${meta.symbol}`}
        >
          {awaited.includes(debtKey(group, debtorId))
            ? 'Waiting for the payment…'
            : group.direction === 'out'
              ? 'Pay down from reserve'
              : `Collect from ${nameOf(debtorId)}`}
        </button>
      ))}
      {group.direction === 'in' && open.length > 0 ? (
        <p className="note" style={{ marginTop: 8 }}>
          Collecting takes what the debtor holds in its reserve now. Its oldest debts are paid first, and you pay the
          network fee.
        </p>
      ) : null}
    </div>
  );
}
