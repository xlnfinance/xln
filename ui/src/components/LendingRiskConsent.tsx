import { useState } from 'react';
import { getAdapter } from '../runtime/adapter';
import { useApp } from '../runtime/store';
import { sendEntityTxs } from '../runtime/tx';
import { formatAmount } from '../runtime/format';
import { catalogForDepository, getTokenMeta } from '../runtime/token-meta';
import { ErrorText } from './ErrorText';
import { OutsideUsdLimit } from './OutsideUsdLimit';

/** The saver authorizes a maximum exposure; opening an Account never does. */
export function LendingRiskConsent({ entityId, signerId, hubId, tokenId, depositoryAddress, chainId, currentLimit, requiredLimit, disabled }: {
  entityId: string; signerId: string; hubId: string; tokenId: number; depositoryAddress?: string | undefined;
  chainId?: number | undefined; currentLimit: bigint; requiredLimit: bigint; disabled: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const commandReady = useApp(s => s.commandReady);
  const externalWallet = useApp(s => s.externalWallet);
  const rawCatalog = useApp(s => s.tokenCatalog);
  const [error, setError] = useState('');
  const tokenCatalog = catalogForDepository(externalWallet, rawCatalog, depositoryAddress, chainId);
  const meta = getTokenMeta(tokenId, tokenCatalog);
  const tokenMetadataVerified = meta.verified === true;
  const money = (value: bigint) =>
    tokenMetadataVerified ? `${formatAmount(value, meta.decimals, meta.decimals)} ${meta.symbol}` : `${value.toString()} base units (Token #${tokenId})`;
  const authorize = async () => {
    if (disabled || busy || !tokenMetadataVerified) return;
    const capturedAdapter = getAdapter();
    if (!capturedAdapter) return;
    setBusy(true);
    setError('');
    try {
      const liveState = useApp.getState();
      if (String(liveState.activeEntityId ?? '').trim().toLowerCase() !== entityId.toLowerCase()) {
        throw new Error('You switched to another account. Nothing was sent. Look again and retry.');
      }
      const latestMeta = getTokenMeta(tokenId, catalogForDepository(liveState.externalWallet, liveState.tokenCatalog, depositoryAddress, chainId));
      if (!latestMeta.verified || latestMeta.decimals !== meta.decimals || latestMeta.symbol !== meta.symbol) {
        throw new Error('The currency changed meanwhile. Look at the limit again.');
      }
      await sendEntityTxs(entityId, signerId, [{
        type: 'extendCredit', data: { counterpartyEntityId: hubId, tokenId, amount: requiredLimit },
      }], { expectedAdapter: capturedAdapter });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  return <div className="card" data-testid="lending-risk-consent">
    <p>Now this bank may owe you up to {money(currentLimit)} without collateral.</p>
    <p>With this deposit and its interest it would be {money(requiredLimit)}. The limit covers everything the bank owes you in this account. If the bank fails, only collateral brings the money back.</p>
    <OutsideUsdLimit entityId={entityId} hubId={hubId} tokenId={tokenId} />
    <button type="button" className="btn ghost" disabled={disabled || busy || !commandReady || !tokenMetadataVerified} onClick={() => void authorize()} data-testid="lending-risk-authorize">
      {busy ? 'Sending…' : `Let the bank owe you up to ${money(requiredLimit)}`}
    </button>
    {error && <div role="alert"><ErrorText message={error} /></div>}
  </div>;
}
