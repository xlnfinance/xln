import { useEffect, useRef, useState } from 'react';
import type { XlnLoginDecision, XlnLoginRequest } from '../../../custody/login/xln-login-message';
import { answerBridgeRequest, loadBridgeRequest } from '../runtime/xln-login';
import { useApp } from '../runtime/store';
import { Sheet } from './Sheet';
import { Loading } from './Loading';

const notice = (error: unknown): string =>
  error instanceof Error && error.name === 'Error' ? error.message : 'Could not reach xln Bridge. Start a new login.';

export function XlnLogin({ hash, onClose }: { hash: string; onClose: () => void }) {
  const runtimeId = useApp(s => s.activeVaultId);
  const entityId = useApp(s => s.activeEntityId?.toLowerCase());
  const vault = useApp(s => s.vaults.find(value => value.id === runtimeId));
  const canSign = useApp(s => Boolean(runtimeId && s.sessionSeeds[runtimeId]));
  const [request, setRequest] = useState<XlnLoginRequest | null>(null);
  const [result, setResult] = useState<XlnLoginDecision | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [remaining, setRemaining] = useState(0);
  const lifetime = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
    void loadBridgeRequest(hash, signal).then(
      value => {
        if (controller.signal.aborted) return;
        setRemaining(Math.ceil((value.expiresAt - Date.now()) / 1000));
        setRequest(value);
      },
      failure => {
        if (!controller.signal.aborted) setError(notice(failure));
      },
    );
    return () => controller.abort();
  }, [hash]);

  useEffect(() => {
    if (!request || result || error) return;
    const timer = window.setInterval(
      () => setRemaining(Math.max(0, Math.ceil((request.expiresAt - Date.now()) / 1000))),
      1000,
    );
    return () => window.clearInterval(timer);
  }, [request, result, error]);

  async function answer(decision: XlnLoginDecision) {
    if (!request || !runtimeId || !lifetime.current || busy || result || remaining <= 0) return;
    setBusy(true);
    try {
      const signal = AbortSignal.any([lifetime.current.signal, AbortSignal.timeout(12_000)]);
      setCode(await answerBridgeRequest(request, runtimeId, decision, signal, entityId));
      setResult(decision);
    } catch (failure) {
      setError(notice(failure));
    } finally {
      setBusy(false);
    }
  }

  const expired = request && remaining <= 0 && !busy;
  const destination = request?.destination;
  const foreign = destination && destination.owner !== runtimeId;
  return (
    <Sheet
      title={destination ? 'Allow withdrawals' : 'Login with xln'}
      testId="xln-login"
      onClose={() => !busy && onClose()}
    >
      {result ? (
        <>
          <strong role="status" data-testid="xln-login-complete">
            {result === 'denied'
              ? 'Declined.'
              : code
                ? 'Approved. Finish login on xln Bridge.'
                : 'Address allowed. Continue on xln Bridge.'}
          </strong>
          {request && code && (
            <>
              <a
                className="btn primary"
                href={`${request.origin}/#login=${request.id}.${code}`}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="xln-login-return"
              >
                Return to xln Bridge
              </a>
              <div className="card" style={{ textAlign: 'center', padding: 18 }}>
                <span className="caps">Or enter this code on the device where you started</span>
                <div
                  className="mono"
                  style={{ fontSize: 32, letterSpacing: '0.12em', margin: '8px 0' }}
                  data-testid="xln-login-code"
                >
                  {code}
                </div>
                <div className="note" style={{ overflowWrap: 'anywhere' }}>
                  Only at {request.origin}
                </div>
              </div>
              <p className="note">
                Never send this code to anyone. Whoever enters it gets access to your custodial account.
              </p>
            </>
          )}
          <button className="btn" type="button" onClick={onClose}>
            Done
          </button>
        </>
      ) : error || expired || !canSign || foreign ? (
        <>
          <div role="alert">
            {error ||
              (expired
                ? 'This request expired. Start again on xln Bridge.'
                : foreign
                  ? 'This exchange account belongs to another wallet. Open that wallet to approve.'
                  : 'Unlock a local wallet to approve.')}
          </div>
          <button className="btn" type="button" onClick={onClose}>
            Close
          </button>
        </>
      ) : request ? (
        <>
          <div className="caps">Verified site</div>
          <strong style={{ overflowWrap: 'anywhere' }} data-testid="xln-login-origin">
            {request.origin}
          </strong>
          <div className="kv">
            <span className="k">Your wallet</span>
            <span className="v">
              {vault?.name} · {runtimeId?.slice(0, 8)}…{runtimeId?.slice(-6)}
            </span>
          </div>
          {destination && (
            <>
              <div className="caps">
                Pay out on {destination.network} to{destination.memo ? ` (memo ${destination.memo})` : ''}
              </div>
              <strong className="mono" style={{ overflowWrap: 'anywhere' }} data-testid="xln-login-destination">
                {destination.address}
              </strong>
            </>
          )}
          {entityId && !destination && (
            <div className="kv">
              <span className="k">Receive in xln</span>
              <span className="v mono" title={entityId}>
                {entityId.slice(0, 10)}…{entityId.slice(-8)}
              </span>
            </div>
          )}
          <div className="note">Expires in {remaining} s</div>
          <p className="note">
            {destination
              ? 'Compare every character with the address you were given. Once allowed, this exchange account can send money there without asking again.'
              : 'Approve only a login you started. This signature shares your identity and receiving address. The exchange holds your deposits. Signing in does not transfer funds.'}
          </p>
          <button
            className="btn primary"
            type="button"
            disabled={busy}
            data-testid="xln-login-approve"
            onClick={() => void answer('approved')}
          >
            {destination ? 'Allow this address' : 'Approve login'}
          </button>
          <button
            className="btn"
            type="button"
            disabled={busy}
            data-testid="xln-login-deny"
            onClick={() => void answer('denied')}
          >
            Decline
          </button>
        </>
      ) : (
        <Loading rows={3} label="Verifying xln Bridge…" />
      )}
    </Sheet>
  );
}
