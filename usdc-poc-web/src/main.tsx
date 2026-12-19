import { createRoot } from 'react-dom/client';
import type { DepositView, Receipt } from './hosted';
import { useDeposit } from './use-deposit';
import { JourneyCard } from './journey/card';

function Heights({ view, role }: { view: DepositView | null; role?: 'source' | 'target' }) {
  const prefix = role ? `${role}-` : '';
  return (
    <div className="heights" aria-label={role ? `${role} network ${view?.chainId ?? ''}` : undefined}>
      <div>
        <span>
          {role === 'source' ? 'Source scan height' : role === 'target' ? 'Target scan height' : 'Scan height'}
        </span>
        <strong data-testid={`${prefix}scan-height`}>{view?.scannedThroughHeight ?? '…'}</strong>
      </div>
      <div>
        <span>
          {role === 'source'
            ? 'Source certified height'
            : role === 'target'
              ? 'Target certified height'
              : 'Certified height'}
        </span>
        <strong data-testid={`${prefix}certified-height`}>{view?.certifiedThroughHeight ?? '…'}</strong>
      </div>
    </div>
  );
}

function CommitReceipt({ receipt, target }: { receipt: Receipt; target: boolean }) {
  return (
    <section className="card receipt" aria-labelledby="receipt-title">
      <h2 id="receipt-title">{target ? 'Target certification committed' : 'Deposit certification committed'}</h2>
      <dl>
        <div>
          <dt>WAL frame</dt>
          <dd data-testid="wal-height">{receipt.runtimeHeight}</dd>
        </div>
        <div>
          <dt>Entity frame</dt>
          <dd>{receipt.entityHeight}</dd>
        </div>
        <div>
          <dt>Frame hash</dt>
          <dd className="mono">{receipt.frameHash}</dd>
        </div>
      </dl>
    </section>
  );
}

function App() {
  const {
    session,
    view,
    request,
    targetRecovery,
    receipt,
    targetReceipt,
    wallet,
    error,
    notice,
    busy,
    connect,
    signIn,
    refresh,
    sign,
    retry,
    spendAction,
    spend,
    approvalHash,
    depositHash,
    initialAnchors,
    advanceAnchor,
    journey,
    advanceJourney,
    switchJourneyChain,
  } = useDeposit();
  const initialAnchor = initialAnchors?.next;
  return (
    <main>
      <header>
        <div className="brand">xln</div>
        <h1>{journey ? 'Cross-J USDC' : 'USDC deposit'}</h1>
      </header>
      {session && (
        <section className="card" aria-label="Hosted Runtime">
          <dl>
            <div>
              <dt>Run ID</dt>
              <dd className="mono" data-testid="run-id">
                {session.runId}
              </dd>
            </div>
            {view && (
              <div>
                <dt>Entity</dt>
                <dd className="mono">{view.entityId}</dd>
              </div>
            )}
          </dl>
          {journey ? (
            <>
              <Heights view={journey.snapshot?.prefixes[0] ?? null} role="source" />
              <Heights view={journey.snapshot?.prefixes[1] ?? null} role="target" />
            </>
          ) : (
            <Heights view={view} />
          )}
          <button type="button" className="secondary" disabled={busy} onClick={refresh ?? undefined}>
            Refresh
          </button>
        </section>
      )}
      {view && wallet && (spendAction || approvalHash || depositHash) && (
        <section className="card" aria-labelledby="deposit-title">
          <h2 id="deposit-title">Deposit 1 USDC</h2>
          {approvalHash && (
            <dl>
              <dt>Approval transaction</dt>
              <dd className="mono" data-testid="approval-hash">
                {approvalHash}
              </dd>
            </dl>
          )}
          {depositHash && (
            <dl>
              <dt>Deposit transaction</dt>
              <dd className="mono" data-testid="deposit-hash">
                {depositHash}
              </dd>
            </dl>
          )}
          {spendAction && (
            <>
              {spendAction === 'Approve 1 USDC' && <p>Select the XLN RPC in MetaMask before approving.</p>}
              <button type="button" disabled={busy} onClick={spend}>
                {spendAction}
              </button>
            </>
          )}
        </section>
      )}
      {journey && !initialAnchors && (
        <JourneyCard journey={journey} busy={busy} onAdvance={advanceJourney} onSwitch={switchJourneyChain} />
      )}
      <section className="card" aria-labelledby="request-title">
        <h2 id="request-title">Signing request</h2>
        {request && (
          <dl>
            <div>
              <dt>Current request</dt>
              <dd data-testid="request-kind">{request.kind}</dd>
            </div>
            <div>
              <dt>Digest</dt>
              <dd className="mono" data-testid="request-digest">
                {request.proof.digest}
              </dd>
            </div>
          </dl>
        )}
        {view && !request && <p>No certification signature is pending.</p>}
        {initialAnchors?.error && <p role="alert">{initialAnchors.error.message}</p>}
        {initialAnchors &&
          !initialAnchors.error &&
          (!initialAnchor || initialAnchor.status.status === 'waitingForProof') && (
            <p role="status">Waiting for the hosted Runtime to verify the initial J anchor.</p>
          )}
        {initialAnchor && wallet && (
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => switchJourneyChain(initialAnchor.binding.chainId)}
          >
            Use {initialAnchor.role} network
          </button>
        )}
        {initialAnchors?.action && (
          <button type="button" data-testid="journey-action" disabled={busy} onClick={advanceAnchor}>
            {initialAnchors.action.label}
          </button>
        )}
        {!wallet && (
          <button type="button" disabled={busy} onClick={connect}>
            Connect MetaMask
          </button>
        )}
        {wallet && !session && signIn && (
          <button type="button" disabled={busy} onClick={signIn}>
            Sign in with Ethereum
          </button>
        )}
        {request && sign && (
          <button type="button" disabled={busy} onClick={sign}>
            Sign {targetRecovery ? 'target ' : ''}
            {request.kind}
          </button>
        )}
        {retry && (
          <button type="button" className="secondary" disabled={busy} onClick={retry}>
            Retry exact submission
          </button>
        )}
        {wallet && (
          <button type="button" className="account" disabled={busy} onClick={connect} title={wallet.address}>
            Reconnect MetaMask · {wallet.address.slice(0, 6)}…{wallet.address.slice(-4)}
          </button>
        )}
        {busy && <p role="status">Waiting for the Runtime or MetaMask.</p>}
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert">{error}</p>}
      </section>
      {receipt && <CommitReceipt receipt={receipt} target={targetReceipt} />}
    </main>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('React root is missing.');
createRoot(root).render(<App />);
