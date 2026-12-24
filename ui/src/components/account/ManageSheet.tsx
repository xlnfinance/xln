import { useEffect, useMemo, useState } from 'react';
import { LoadTestingPanel } from './load-testing/Panel';
import { loadTestAllowed } from './load-testing/runtime';
import { Icon } from '../Icons';
import { BankCreditAnswer } from '../BankAnswer';
import { CollateralRequest } from './CollateralRequest';
import { ClausesPanel } from './ClausesPanel';
import { DisputeControls } from './DisputeControls';
import { useSubmission } from '../../runtime/hooks';
import { useApp } from '../../runtime/store';
import { sendEntityTxs } from '../../runtime/tx';
import { parseAmount } from '../../runtime/format';
import { useStartToken, catalogForDepository, getTokenMeta, knownTokenIds } from '../../runtime/token-meta';
import { Picker } from '../Picker';
import { tokenChoices } from '../choices';
import type { AccountView, WalletView } from '../../runtime/views';
import {
  buildAddTokenTx,
  requestCreditFromHub,
} from '../../runtime/financial/manage';
export type ManageTab = 'collateral' | 'credit' | 'token' | 'clauses' | 'dispute' | 'load-testing';
export type AccountManagePreview = {
  tokenId: number;
  kind: 'extend-credit' | 'collateral' | 'request-credit';
  amount: bigint;
  netAmount?: bigint;
};

export function ManageSheet({
  account,
  wallet,
  onClose,
  initialTab,
  initialTokenId,
  onPreviewChange,
}: {
  account: AccountView;
  wallet: WalletView;
  onClose: () => void;
  initialTab?: ManageTab;
  initialTokenId?: number | undefined;
  onPreviewChange?: (preview: AccountManagePreview | null) => void;
}) {
  const toast = useApp(s => s.toast);
  const commandReady = useApp(s => s.commandReady);
  const selectedTokenId = useStartToken(wallet);
  const [selectedTab, setTab] = useState<ManageTab>(
    initialTab ?? (account.dispute !== 'none' ? 'dispute' : 'collateral'),
  );
  const tab = account.dispute === 'closed' ? 'dispute' : selectedTab;
  const [namedTokenId, setTokenId] = useState<number | null>(initialTokenId ?? null);
  const tokenId = namedTokenId ?? selectedTokenId;
  const [creditText, setCreditText] = useState('');
  const [addTokenId, setAddTokenId] = useState<number | null>(null);
  const tokenRow = account.tokens.find(token => token.tokenId === tokenId);
  const { busy: sending, submit } = useSubmission<'manage'>();
  const busy = sending !== null;

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);
  useEffect(() => {
    if (initialTokenId !== undefined) setTokenId(initialTokenId);
  }, [initialTokenId]);

  const external = useApp(s => s.externalWallet);
  const tokens = useApp(s => s.tokenCatalog);
  const { chainId, depositoryAddress } = account.doc.state.domain;
  const catalog = catalogForDepository(external, tokens, depositoryAddress, chainId);
  const metaOf = (id: number) => getTokenMeta(id, catalog);
  const ownTokens = tokenChoices(account.tokens.map(token => token.tokenId), catalog);
  const meta = metaOf(tokenId);
  const counterpartyId = account.counterpartyId;
  const laneTokenIds = new Set(account.tokens.map(token => token.tokenId));
  const addable = knownTokenIds(catalog).filter(id => !laneTokenIds.has(id));
  const creditAmount = useMemo(() => {
    try {
      return creditText.trim() ? parseAmount(creditText, meta.decimals) : 0n;
    } catch {
      return 0n;
    }
  }, [creditText, meta.decimals]);
  useEffect(() => {
    if (!onPreviewChange) return;
    // The collateral request shows its own preview.
    if (tab === 'collateral') return;
    if (tab === 'credit' && creditAmount > 0n) {
      onPreviewChange({ tokenId, kind: 'request-credit', amount: creditAmount });
      return;
    }
    onPreviewChange(null);
  }, [tab, tokenId, creditAmount, onPreviewChange]);
  useEffect(() => () => onPreviewChange?.(null), [onPreviewChange]);

  const run = (label: string, work: () => Promise<void>): Promise<void> =>
    submit('manage', async () => {
      await work();
      toast(label);
      onClose();
    });
  const send = (txs: Parameters<typeof sendEntityTxs>[2]): Promise<unknown> => {
    if (!wallet.signerId) throw new Error('This wallet cannot sign here.');
    return sendEntityTxs(wallet.entityId, wallet.signerId, txs);
  };

  const proMode = useApp(s => s.proMode);
  const loadTestable = account.isHub && proMode && loadTestAllowed(account.doc);
  const tabs: Array<{ id: ManageTab; label: string }> = [
    { id: 'collateral', label: 'Collateral' },
    ...(account.isHub ? [{ id: 'credit' as const, label: 'Credit' }] : []),
    { id: 'token', label: 'Add token' },
    { id: 'clauses', label: 'Clauses' },
    { id: 'dispute', label: 'Dispute' },
    ...(loadTestable ? [{ id: 'load-testing' as const, label: 'Load testing' }] : []),
  ];

  return (
    <section
      role="dialog"
      aria-label={`Manage · ${account.label}`}
      className="card inspector-card fade-in"
      data-testid="account-inspector"
    >
      <div className="inspector-head">
        <h3 className="caps" style={{ margin: 0 }}>{`Manage · ${account.label}`}</h3>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose} data-testid="sheet-close">
          <Icon name="close" size={15} />
        </button>
      </div>
      <div className="segc" style={{ marginBottom: 14, display: 'flex', flexWrap: 'wrap' }} role="tablist">
        {tabs.map(entry => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={tab === entry.id}
            disabled={busy || (account.disputed && entry.id !== 'dispute')}
            className={tab === entry.id ? 'active' : ''}
            onClick={() => setTab(entry.id)}
            data-testid={`manage-tab-${entry.id}`}
          >
            {entry.label}
          </button>
        ))}
      </div>

      {tab === 'load-testing' && loadTestable ? (
        <LoadTestingPanel
          key={`${wallet.entityId}:${counterpartyId}`}
          entityId={wallet.entityId}
          signerId={wallet.signerId}
          summaries={wallet.summaries}
          hubId={counterpartyId}
        />
      ) : null}

      {tab === 'collateral' ? (
        <CollateralRequest key={tokenId} account={account} wallet={wallet} onClose={onClose} initialTokenId={tokenId} onPreviewChange={onPreviewChange} />
      ) : null}

      {tab === 'credit' ? (
        <div className="fade-in">
          <div className="field">
            <div className="field-head">
              <span className="field-label">Token</span>
              <details className="ux-help">
                <summary>?</summary>
                <p className="note">Ask {account.label} to let you owe it {meta.symbol} without collateral, up to this amount. As a rule a person at the hub decides.</p>
              </details>
            </div>
            <Picker label="Token" testId="credit-token" choices={ownTokens} value={tokenId} onChange={setTokenId} />
          </div>
          <div className="field">
            <span className="field-label">Credit line</span>
            <div className="field-row">
              <input
                className="input big"
                placeholder="0.00"
                inputMode="decimal"
                value={creditText}
                onChange={event => setCreditText(event.target.value)}
                data-testid="credit-amount"
              />
              <span className="muted">{meta.symbol}</span>
            </div>
            {meta.verified !== true && <p className="note" role="status">The assets of this network are not loaded yet.</p>}
          </div>
          <button
            type="button"
            className="btn primary"
            style={{ width: '100%' }}
            disabled={account.disputed || busy || !commandReady || meta.verified !== true || !creditText.trim()}
            onClick={() =>
              void run('Credit requested. The answer of the bank appears in this account under Manage, Credit', async () => {
                if (meta.verified !== true) throw new Error('The network has not confirmed this currency yet. Try again in a moment.');
                const value = parseAmount(creditText, meta.decimals);
                if (value <= 0n) throw new Error('Enter an amount above zero.');
                if (!wallet.signerId) throw new Error('This wallet cannot sign here.');
                await requestCreditFromHub({
                  entityId: wallet.entityId,
                  signerId: wallet.signerId,
                  hubEntityId: counterpartyId,
                  tokenId,
                  amount: value,
                });
              })
            }
            data-testid="credit-request"
          >
            {busy ? 'Asking…' : 'Request credit'}
          </button>
          <BankCreditAnswer hubEntityId={counterpartyId} entityId={wallet.entityId} tokenId={tokenId} bank={account.label} catalog={catalog}
            line={tokenRow?.derived.ownCreditLimit ?? 0n} />
        </div>
      ) : null}

      {tab === 'token' ? (
        <div className="fade-in">
          {addable.length === 0 ? (
            <p className="note">{catalog.length === 0 ? 'The assets of this network are not loaded yet.' : 'This account already has every currency.'}</p>
          ) : (
            <div className="field">
              <span className="field-label">Token</span>
              <Picker label="Token" testId="add-token" choices={tokenChoices(addable, catalog)} value={addTokenId} onChange={setAddTokenId} placeholder="Choose a token" />
            </div>
          )}
          <button
            type="button"
            className="btn primary"
            style={{ width: '100%' }}
            disabled={account.disputed || busy || !commandReady || addTokenId === null}
            onClick={() => {
              if (addTokenId === null) return;
              void run(`Asked for ${metaOf(addTokenId).symbol}. It appears when the other side agrees.`, async () => {
                await send([buildAddTokenTx(counterpartyId, addTokenId)]);
              });
            }}
            data-testid="add-token-submit"
          >
            {busy ? 'Sending…' : 'Add token'}
          </button>
        </div>
      ) : null}

      {tab === 'clauses' ? <ClausesPanel account={account} /> : null}

      {tab === 'dispute' ? <DisputeControls account={account} wallet={wallet} onClose={onClose} /> : null}
    </section>
  );
}
