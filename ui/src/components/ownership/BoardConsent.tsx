import { useEffect, useState } from 'react';
import { confirmBoardSeat, type BoardApproval } from '../../runtime/financial/formation';
import {
  createBoardConsent,
  parseBoardConsent,
  verifyBoardConsent,
  type BoardConsentContext,
  type BoardConsentDraft,
} from '../../runtime/financial/board-consent';
import { ScanSheet } from '../ScanSheet';
import { CopyId } from '../CopyId';
import { useQrCode } from '../use-qr-code';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function Transfer({ value, id, title }: { value: string; id: string; title: string }) {
  const qr = useQrCode(value);
  return (
    <div className="board-transfer">
      {qr && <img src={qr} alt={title} />}
      <label className="field">
        {title}
        <textarea
          className="input boxed mono"
          data-testid={id}
          rows={2}
          readOnly
          value={value}
          onFocus={e => e.target.select()}
        />
      </label>
      <CopyId value={value} label={title} head={8} tail={4} />
    </div>
  );
}

function ScanInput({
  id,
  title,
  value,
  onChange,
}: {
  id: string;
  title: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const [scanning, setScanning] = useState(false);
  return (
    <>
      <label className="field">
        {title}
        <textarea
          className="input boxed mono"
          rows={2}
          maxLength={4096}
          data-testid={id}
          value={value}
          placeholder="Paste or scan"
          onChange={e => onChange(e.target.value.trim())}
        />
      </label>
      <button type="button" className="btn quiet sm" onClick={() => setScanning(true)}>
        Scan QR
      </button>
      {scanning && (
        <ScanSheet
          onClose={() => setScanning(false)}
          onDecode={text => {
            setScanning(false);
            onChange(text);
          }}
        />
      )}
    </>
  );
}

export function JoinBoard({ context, network }: { context: BoardConsentContext; network: string }) {
  const [input, setInput] = useState('');
  const [response, setResponse] = useState<{ source: string; value: string }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  let request;
  let invalid = '';
  if (input) {
    try {
      request = parseBoardConsent(input, context);
    } catch (cause) {
      invalid = message(cause);
    }
  }
  const reviewed = request;
  async function approve() {
    if (!reviewed || busy) return;
    setBusy(true);
    try {
      const value = await confirmBoardSeat(reviewed, network, context.signerId);
      setResponse({ source: input, value });
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="board-invite" data-testid="board-join">
      <summary>Approve an invitation on this device</summary>
      <ScanInput
        title="Board invitation"
        id="board-invite"
        value={input}
        onChange={value => {
          setInput(value);
          setError('');
          setResponse(undefined);
        }}
      />
      {invalid && (
        <p className="note st-dispute" role="alert">
          {invalid}
        </p>
      )}
      {request && (
        <div className="board-review">
          <b>
            {request.name} · {network} · Chain {request.chainId}
          </b>
          <span>
            Registry <CopyId value={request.registry} label="Registry" />
          </span>
          {request.members.map(member => (
            <div key={member.name}>
              <CopyId full value={member.name} label="Signer" /> · weight {member.weight}
              {member.name === context.signerId.toLowerCase() && ' · you'}
            </div>
          ))}
          <b>Required voting weight · {request.threshold}</b>
          <p className="note">
            Check the name and every seat with the organizer. This confirms your testnet seat only. No payment, wallet
            access or legal filing is authorized.
          </p>
          {response?.source === input ? (
            <Transfer value={response.value} title="Return this signature to the organizer" id="board-signature" />
          ) : (
            <button
              className="btn primary"
              type="button"
              data-testid="board-consent-sign"
              disabled={busy}
              onClick={() => void approve()}
            >
              Confirm my seat
            </button>
          )}
        </div>
      )}
      {error && (
        <p className="note st-dispute" role="alert">
          {error}
        </p>
      )}
    </details>
  );
}

export function InviteBoard({
  draft,
  approval,
  update,
}: {
  draft: BoardConsentDraft;
  approval: BoardApproval | null;
  update: (next: BoardApproval | null) => void;
}) {
  const [signature, setSignature] = useState('');
  const [error, setError] = useState('');
  const request = approval?.request;
  useEffect(() => {
    if (!request) return;
    const timer = setTimeout(() => {
      update(null);
      setError('Invitation expired. Request new approvals.');
    }, request.expiresAt - Date.now());
    return () => clearTimeout(timer);
  }, [request, update]);

  function verify() {
    if (!approval) return;
    try {
      const signer = verifyBoardConsent(approval.request, draft, signature);
      if (approval.signatures.some(s => verifyBoardConsent(approval.request, draft, s) === signer)) {
        throw new Error('That signer has already approved.');
      }
      update({ ...approval, signatures: [...approval.signatures, signature] });
      setSignature('');
      setError('');
    } catch (cause) {
      setError(message(cause));
    }
  }
  return (
    <div className="board-review">
      {!approval ? (
        <button
          type="button"
          className="btn"
          data-testid="formation-request"
          onClick={() => {
            try {
              update({ request: createBoardConsent(draft), signatures: [] });
              setError('');
              setSignature('');
            } catch (cause) {
              setError(message(cause));
            }
          }}
        >
          Request approval from other signers
        </button>
      ) : approval.signatures.length === draft.directors.length - 1 ? (
        <strong role="status">All invited signers confirmed this board</strong>
      ) : (
        <>
          <p className="note">
            On the other device open Ownership → Approve an invitation. Approval expires at{' '}
            {new Date(approval.request.expiresAt).toLocaleTimeString()}.
          </p>
          <Transfer value={JSON.stringify(approval.request)} title="Board request" id="formation-request-value" />
          <ScanInput
            title="Signature from the invited device"
            value={signature}
            onChange={setSignature}
            id="formation-signature"
          />
          <button className="btn" type="button" disabled={!signature} data-testid="formation-verify" onClick={verify}>
            Check signature · {approval.signatures.length} of {draft.directors.length - 1}
          </button>
        </>
      )}
      {error && (
        <p className="note st-dispute" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
