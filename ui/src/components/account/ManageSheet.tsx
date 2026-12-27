import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { LoadTestingPanel } from './load-testing/Panel';
import { loadTestAllowed } from './load-testing/runtime';
import { Icon } from '../Icons';
import { BankCreditAnswer } from '../BankAnswer';
import { CollateralRequest } from './CollateralRequest';
import { ClausesPanel } from './ClausesPanel';
import type { JGasCheck } from '@xln/core/node/api/public/runtime-module';
import { useChainRead } from '../../runtime/hooks';
import { awaitedEnd, disputeProgress } from './dispute-progress';
import { DisputeControls } from './DisputeControls';
import { ExtendCredit, type SentLimit } from './ExtendCredit';
import { manageParts, type ManageTab } from './manage-parts';
import { CreditPolicy } from '../rcpan/CreditPolicy';
import './manage.css';
import { useSubmission } from '../../runtime/hooks';
import { useApp } from '../../runtime/store';
import { sendEntityTxs } from '../../runtime/tx';
import { formatMoney, formatUsdMinor, parseAmount } from '../../runtime/format';
import { catalogForDepository, getTokenMeta, knownTokenIds } from '../../runtime/token-meta';
import { Picker } from '../Picker';
import { tokenChoices } from '../choices';
import type { AccountView, WalletView } from '../../runtime/views';
import {
  buildAddTokenTx,
  requestCreditFromHub,
} from '../../runtime/financial/manage';
export type AccountManagePreview = {
  tokenId: number;
  kind: 'extend-credit' | 'collateral' | 'request-credit';
  amount: bigint;
  netAmount?: bigint;
};

/** The part that is open. A new value with `seek` also brings the part, or the list, into view. */
export type OpenPart = { id: ManageTab | null; tokenId?: number | undefined; seek?: boolean };

/** Everything a person can change in one Account, by name and with its present value. One part is open at a time. */
export function ManageSheet({ account, wallet, part, onPart, startTokenId, onPreviewChange }: {
  account: AccountView;
  wallet: WalletView;
  part: OpenPart;
  onPart: (part: OpenPart) => void;
  startTokenId: number;
  onPreviewChange?: (preview: AccountManagePreview | null) => void;
}) {
  const toast = useApp(s => s.toast);
  const external = useApp(s => s.externalWallet);
  const tokens = useApp(s => s.tokenCatalog);
  const proMode = useApp(s => s.proMode);
  const root = useRef<HTMLElement>(null);
  /** The last line that was sent. It counts only when both sides signed it. */
  const [sent, setSent] = useState<SentLimit | null>(null);
  const { label, counterpartyId, dispute } = account;
  const { chainId, depositoryAddress } = account.doc.state.domain;
  const catalog = catalogForDepository(external, tokens, depositoryAddress, chainId);
  const snapshot = account.doc.creditorPolicy;
  const policy = snapshot?.entityId === wallet.entityId && snapshot.counterpartyId === counterpartyId ? snapshot : null;
  const signedLimit = sent ? account.tokens.find(token => token.tokenId === sent.tokenId)?.derived.peerCreditLimit : undefined;
  useEffect(() => {
    if (!sent || signedLimit !== sent.amount) return;
    setSent(null);
    toast(`Credit limit set to ${sent.text} for ${label}`);
  }, [sent, signedLimit, label, toast]);

  useLayoutEffect(() => {
    if (!part.seek) return;
    const row = root.current?.querySelector<HTMLElement>(part.id ? `[data-part="${part.id}"]` : '[data-part] > button:enabled');
    const top = row?.getBoundingClientRect().top ?? 0;
    // A part that already stands in the upper half of the screen opens where it is.
    if (top < 72 || top > window.innerHeight / 2) row?.scrollIntoView({ block: part.id ? 'start' : 'center' });
    if (!part.id) row?.focus({ preventScroll: true });
  }, [part]);

  /** The first token with an amount, and how many more there are. */
  const sum = (amountOf: (token: AccountView['tokens'][number]) => bigint): string => {
    const some = account.tokens.filter(token => amountOf(token) > 0n);
    const first = some[0];
    if (!first) return 'None';
    const meta = getTokenMeta(first.tokenId, catalog);
    return `${formatMoney(amountOf(first), meta.decimals).replace(/\.00$/, '')} ${meta.symbol}${some.length > 1 ? ` + ${some.length - 1} ${some.length === 2 ? 'token' : 'tokens'}` : ''}`;
  };
  const limit = policy?.usdCreditLimitMinor ?? null;
  const clauses = account.doc.state.subcontracts?.size ?? 0;
  const value: Record<ManageTab, string> = {
    extend: sent ? 'Waiting for their signature' : sum(token => token.derived.peerCreditLimit),
    credit: sum(token => token.derived.ownCreditLimit),
    limits: policy ? (limit === null ? 'No dollar limit' : formatUsdMinor(limit)) : 'Not loaded',
    collateral: sum(token => token.derived.collateral),
    token: '',
    clauses: clauses > 0 ? String(clauses) : 'None',
    dispute: dispute === 'none' ? 'Not started' : dispute === 'closed' ? 'Closed for good' : 'Running',
    'load-testing': '',
  };
  const gas = useChainRead<JGasCheck>('j-gas', dispute === 'active' ? wallet.entityId : null).data;
  const progress = disputeProgress(account, wallet.frame?.activeEntity?.core, Date.now(), awaitedEnd(gas, account));
  const loadTestable = account.isHub && proMode && loadTestAllowed(account.doc);
  const parts = [...manageParts(account), ...(loadTestable ? [{ id: 'load-testing' as const, label: 'Load testing' }] : [])];
  const shut = (id: ManageTab): boolean =>
    id !== 'dispute' && (account.disputed || dispute === 'closed' || ((id === 'extend' || id === 'limits') && dispute !== 'none') || (id === 'limits' && !policy));

  const close = () => onPart({ id: null });
  const tokenId = part.tokenId ?? startTokenId;
  const form = { account, wallet, onClose: close, onPreviewChange };
  const body = (id: ManageTab): ReactNode => {
    if (id === 'extend') {
      return <ExtendCredit key={tokenId} account={account} wallet={wallet} initialTokenId={tokenId} onPreviewChange={onPreviewChange}
        onLimits={() => onPart({ id: 'limits', seek: true })} onSent={limit => { setSent(limit); close(); }} />;
    }
    if (id === 'credit') return account.isHub ? <RequestCredit key={tokenId} {...form} initialTokenId={tokenId} /> : (
      <p className="note" data-testid="credit-ask-person">
        This is the most you may owe {label} without collateral. Only {label} can change it. Ask them to open their Account with you and
        choose “{wallet.name} may owe you” under Manage.
      </p>
    );
    if (id === 'limits') return policy ? <CreditPolicy policy={policy} account={account} wallet={wallet} close={close} /> : null;
    if (id === 'collateral') return <CollateralRequest key={tokenId} {...form} initialTokenId={tokenId} />;
    if (id === 'token') return <AddToken account={account} wallet={wallet} onClose={close} />;
    if (id === 'clauses') return <ClausesPanel account={account} />;
    if (id === 'dispute') return <DisputeControls account={account} wallet={wallet} onClose={close} />;
    return <LoadTestingPanel key={`${wallet.entityId}:${counterpartyId}`} entityId={wallet.entityId} signerId={wallet.signerId}
      summaries={wallet.summaries} hubId={counterpartyId} />;
  };

  return (
    <section ref={root} className="card manage-card" aria-label={`Manage · ${label}`} data-testid="account-manage-card">
      <h3 className="caps">Manage</h3>
      {parts.map(({ id, label: name }) => {
        const open = part.id === id && !shut(id);
        return (
          <div key={id} className="manage-part" data-part={id}>
            <button type="button" aria-expanded={open} aria-controls={open ? `manage-${id}` : undefined} disabled={shut(id)}
              onClick={() => onPart({ id: open ? null : id })} data-testid={`manage-tab-${id}`}>
              <span>{name}</span>
              <span className="num">{value[id]}</span>
              <Icon name="chevronDown" size={16} />
            </button>
            {id === 'extend' && sent ? (
              <p className="note" role="status" data-testid="credit-limit-waiting">Limit of {sent.text} sent. Waiting for {label} to sign it.</p>
            ) : null}
            {id === 'dispute' && !open && progress ? <p className="note st-dispute">{progress}</p> : null}
            {open ? (
              <div id={`manage-${id}`} role="region" aria-label={name} className="manage-body fade-in"
                data-testid={id === 'extend' ? 'extend-credit-inspector' : 'account-inspector'}>
                {body(id)}
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

type FormProps = { account: AccountView; wallet: WalletView; onClose: () => void };

/** Sends one change of this Account and closes its form after it was accepted here. */
function useManageCommand({ onClose }: FormProps) {
  const toast = useApp(s => s.toast);
  const { busy, submit } = useSubmission<'manage'>();
  const run = (label: string, work: () => Promise<void>): Promise<void> =>
    submit('manage', async () => {
      await work();
      toast(label);
      onClose();
    });
  return { busy: busy !== null, run };
}

function useAccountCatalog({ account }: FormProps) {
  const external = useApp(s => s.externalWallet);
  const tokens = useApp(s => s.tokenCatalog);
  const { chainId, depositoryAddress } = account.doc.state.domain;
  return catalogForDepository(external, tokens, depositoryAddress, chainId);
}

/** Asks a hub for a credit line. */
function RequestCredit(props: FormProps & {
  initialTokenId: number;
  onPreviewChange?: ((preview: AccountManagePreview | null) => void) | undefined;
}) {
  const { account, wallet, initialTokenId, onPreviewChange } = props;
  const { counterpartyId } = account;
  const commandReady = useApp(s => s.commandReady);
  const catalog = useAccountCatalog(props);
  const { busy, run } = useManageCommand(props);
  const [tokenId, setTokenId] = useState(initialTokenId);
  const [creditText, setCreditText] = useState('');
  const meta = getTokenMeta(tokenId, catalog);
  const ownTokens = tokenChoices(account.tokens.map(token => token.tokenId), catalog);
  const tokenRow = account.tokens.find(token => token.tokenId === tokenId);
  const creditAmount = useMemo(() => {
    try {
      return creditText.trim() ? parseAmount(creditText, meta.decimals) : 0n;
    } catch {
      return 0n;
    }
  }, [creditText, meta.decimals]);
  useEffect(() => {
    onPreviewChange?.(creditAmount > 0n ? { tokenId, kind: 'request-credit', amount: creditAmount } : null);
  }, [tokenId, creditAmount, onPreviewChange]);
  useEffect(() => () => onPreviewChange?.(null), [onPreviewChange]);

  return (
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
        <span className="field-label">You may owe {account.label} up to</span>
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
          void run(`Credit requested. The answer of the hub appears in this account under Manage, You may owe ${account.label}`, async () => {
            if (meta.verified !== true) throw new Error('The Jurisdiction has not confirmed this currency yet. Try again in a moment.');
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
  );
}

/** Adds one more currency to this Account. */
function AddToken(props: FormProps) {
  const { account, wallet } = props;
  const { counterpartyId } = account;
  const commandReady = useApp(s => s.commandReady);
  const catalog = useAccountCatalog(props);
  const { busy, run } = useManageCommand(props);
  const [addTokenId, setAddTokenId] = useState<number | null>(null);
  const laneTokenIds = new Set(account.tokens.map(token => token.tokenId));
  const addable = knownTokenIds(catalog).filter(id => !laneTokenIds.has(id));

  return (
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
          void run(`Asked for ${getTokenMeta(addTokenId, catalog).symbol}. It appears when the other side agrees.`, async () => {
            if (!wallet.signerId) throw new Error('This wallet cannot sign here.');
              await sendEntityTxs(wallet.entityId, wallet.signerId, [buildAddTokenTx(counterpartyId, addTokenId)]);
          });
        }}
        data-testid="add-token-submit"
      >
        {busy ? 'Sending…' : 'Add token'}
      </button>
    </div>
  );
}
