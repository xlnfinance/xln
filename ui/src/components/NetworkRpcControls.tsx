import { useState } from 'react';
import type { JReplica } from '@xln/core/types/jurisdiction-runtime';

export function NetworkRpcControls({
  name,
  active,
  watcherReceiptCommitment,
  onReplace,
}: {
  name: string;
  active: string;
  watcherReceiptCommitment: JReplica['watcherReceiptCommitment'];
  onReplace: (rpc: string) => Promise<void>;
}) {
  const [rpc, setRpc] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const replace = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await onReplace(rpc);
      setNotice({ error: false, text: `${name} RPC verified. Chain sync controls when new commands are ready.` });
      setRpc('');
    } catch (error) {
      setNotice({ error: true, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };
  const endpoint = (
    <p className="note">
      RPC{' '}
      <span className="mono" data-testid={`network-rpc-active-${name}`}>
        {active || 'none'}
      </span>
    </p>
  );
  if (watcherReceiptCommitment === 'tron-rpc-attested') {
    return (
      <>
        {endpoint}
        <p className="note">
          Native TRON uses a set of JSON-RPC, Full Node and Solidity Node endpoints. Contact the network operator to
          publish an updated set.
        </p>
      </>
    );
  }
  return (
    <form
      onSubmit={event => {
        event.preventDefault();
        void replace();
      }}
    >
      {endpoint}
      <label className="field">
        Use another RPC for this chain
        <input
          className="input mono"
          data-testid={`network-rpc-input-${name}`}
          required
          value={rpc}
          disabled={busy}
          onChange={event => setRpc(event.target.value)}
        />
      </label>
      <button className="btn" data-testid={`network-rpc-replace-${name}`} disabled={busy}>
        {busy ? 'Verifying RPC…' : 'Verify and use'}
      </button>
      {notice && (
        <p className="note" data-testid={`network-rpc-notice-${name}`} role={notice.error ? 'alert' : 'status'}>
          {notice.text}
        </p>
      )}
    </form>
  );
}
