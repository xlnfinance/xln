import { useState } from 'react';
import { XLNC_MAINNET_CHAIN_ID } from '@xln/core/jurisdiction/adapter/chain-ids';
import type { JReplica } from '@xln/core/types/jurisdiction-runtime';

export function NetworkRpcControls({
  name,
  chainId,
  active,
  watcherReceiptCommitment,
  onReplace,
}: {
  name: string;
  chainId?: JReplica['chainId'];
  active: string;
  watcherReceiptCommitment: JReplica['watcherReceiptCommitment'];
  onReplace: (rpc: string) => Promise<void>;
}) {
  const [rpc, setRpc] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const address = (
    <p className="note">
      RPC address{' '}
      <span className="mono" data-testid={`network-rpc-active-${name}`}>
        {active || 'none'}
      </span>
    </p>
  );
  if (chainId === XLNC_MAINNET_CHAIN_ID) return address;
  const replace = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await onReplace(rpc);
      setNotice({ error: false, text: `${name}: the new RPC works. Payments go on when the wallet has caught up with the network.` });
      setRpc('');
    } catch (error) {
      setNotice({ error: true, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      onSubmit={event => {
        event.preventDefault();
        void replace();
      }}
    >
      {address}
      <label className="field">
        Another RPC address for this network
        <input
          className="input mono"
          data-testid={`network-rpc-input-${name}`}
          required
          placeholder={watcherReceiptCommitment === 'tron-rpc-attested' ? 'https://api.trongrid.io/jsonrpc' : undefined}
          value={rpc}
          disabled={busy}
          onChange={event => setRpc(event.target.value)}
        />
      </label>
      <button className="btn" data-testid={`network-rpc-replace-${name}`} disabled={busy}>
        {busy ? 'Checking…' : 'Check and use'}
      </button>
      {notice && (
        <p className="note" data-testid={`network-rpc-notice-${name}`} role={notice.error ? 'alert' : 'status'}>
          {notice.text}
        </p>
      )}
    </form>
  );
}
