import { useEffect, useState } from 'react';
import { confirmBoardSeat, type BoardApproval } from '../../runtime/financial/formation';
import {
  createBoardConsent,
  parseBoardConsent,
  verifyBoardConsent,
  type BoardConsentContext,
  type BoardConsentDraft,
} from '../../runtime/financial/board-consent';
import {
  inviteBoardDevice,
  isDeviceInvitation,
  joinBoardDevice,
  listOtherBoardDevices,
  reviewDeviceInvitation,
  type ReviewedBoardInvitation,
} from '../../runtime/financial/board-devices';
import { switchActiveEntity, useServedEntities } from '../../runtime/entities';
import { boardDeviceStatus } from '../wallet-screen';
import { ErrorText } from '../ErrorText';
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
          maxLength={8192}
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

const Failure = ({ error }: { error: string }) =>
  error ? (
    <div className="note st-dispute" role="alert">
      <ErrorText message={error} />
    </div>
  ) : null;

function BoardMembers({
  members,
  signerId,
  threshold,
}: {
  members: readonly { name: string; weight: number }[];
  signerId: string;
  threshold: number;
}) {
  return (
    <>
      {members.map(member => (
        <div key={member.name}>
          <CopyId full value={member.name} label="Signer" /> · weight {member.weight}
          {member.name === signerId.toLowerCase() && ' · you'}
        </div>
      ))}
      <b>Required voting weight · {threshold}</b>
    </>
  );
}

/**
 * A member's side: one sealed invitation for each other seat of the active board. After the first joint signature it
 * serves a director who lost a device and a director who joined later, so it stays closed until somebody needs it.
 */
export function ConnectDevices({ entityId, board, started }: { entityId: string; board: unknown; started: boolean }) {
  const [seats, setSeats] = useState<readonly string[]>([]);
  // `board` changes with every new state of the organization, and the active board may have changed with it.
  useEffect(() => {
    let current = true;
    listOtherBoardDevices(entityId).then(
      next => current && setSeats(next),
      (cause: unknown) => current && setError(message(cause)),
    );
    return () => {
      current = false;
    };
  }, [entityId, board]);
  const [invitation, setInvitation] = useState<{ seat: string; value: string }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  async function invite(seat: string) {
    setBusy(seat);
    setError('');
    setInvitation(undefined);
    try {
      setInvitation({ seat, value: await inviteBoardDevice(entityId, seat) });
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy('');
    }
  }
  if (seats.length === 0 && !error) return null;
  return (
    <details className="board-review" data-testid="board-connect" open={!started}>
      <summary>Connect the other {seats.length === 1 ? 'device' : 'devices'}</summary>
      <p className="note">
        Each device signs with its own wallet and needs the organization’s key once. The invitation opens on that device
        only. Keep this wallet open until the other device has the organization’s books.
      </p>
      {seats.map(seat => (
        <div key={seat} className="board-review">
          <CopyId value={seat} label="Board signer" />
          {invitation?.seat === seat ? (
            <>
              <p className="note">
                On that device open Ownership → Join an organization and scan this code. Keep both wallets open until the
                board is ready.
              </p>
              <Transfer value={invitation.value} title="Device invitation" id="board-device-invite" />
            </>
          ) : (
            <button
              type="button"
              className="btn primary"
              data-testid="board-device-connect"
              disabled={Boolean(busy)}
              onClick={() => void invite(seat)}
            >
              {busy === seat ? 'Finding the device…' : 'Connect this device'}
            </button>
          )}
        </div>
      ))}
      <Failure error={error} />
    </details>
  );
}

/** The invited side: check what the chain and the organizer vouch for, then join. */
function JoinDevice({ text }: { text: string }) {
  const [review, setReview] = useState<ReviewedBoardInvitation>();
  const [joined, setJoined] = useState(false);
  // The personal wallet stays active until the user opens governance.
  const local = useServedEntities(joined).find(entity => entity.entityId === review?.entityId.toLowerCase());
  const status = boardDeviceStatus(local?.height);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    reviewDeviceInvitation(text).then(
      next => current && setReview(next),
      (cause: unknown) => current && setError(message(cause)),
    );
    return () => {
      current = false;
    };
  }, [text]);
  async function join() {
    setBusy(true);
    setError('');
    try {
      setReview(await joinBoardDevice(text));
      setJoined(true);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="board-review" data-testid="board-device-review">
      {review && (
        <>
          <b>
            {review.name} · {review.jurisdiction}
          </b>
          <span>
            Organization <CopyId value={review.entityId} label="Entity id" />
          </span>
          <BoardMembers {...review} />
          {joined ? (
            <>
              <strong role="status" data-testid="board-device-status">Invitation accepted · {status.title}</strong>
              <p className="note">{status.note}</p>
              <p className="note">
                Save a new encrypted wallet backup. Your passphrase alone cannot restore this organization.
              </p>
              <button
                type="button"
                className="btn primary"
                data-testid="board-device-open"
                disabled={!local}
                onClick={() => switchActiveEntity(review.entityId)}
              >
                Open governance
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn primary"
              data-testid="board-device-join"
              disabled={busy}
              onClick={() => void join()}
            >
              {busy ? 'Connecting…' : 'Connect this device'}
            </button>
          )}
        </>
      )}
      <Failure error={error} />
    </div>
  );
}

export function JoinBoard({ context, network }: { context: BoardConsentContext; network: string }) {
  const [input, setInput] = useState('');
  const [response, setResponse] = useState<{ source: string; value: string }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const joining = isDeviceInvitation(input);
  let request;
  let invalid = '';
  if (input && !joining) {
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
      <summary>Join an organization on this device</summary>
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
      <Failure error={invalid} />
      {joining && <JoinDevice key={input} text={input} />}
      {request && (
        <div className="board-review">
          <b>
            {request.name} · {network} · Chain {request.chainId}
          </b>
          <span>
            Registry <CopyId value={request.registry} label="Registry" />
          </span>
          <BoardMembers members={request.members} signerId={context.signerId} threshold={request.threshold} />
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
      <Failure error={error} />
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
            On the other device open Ownership → Join an organization. Approval expires at{' '}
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
      <Failure error={error} />
    </div>
  );
}
