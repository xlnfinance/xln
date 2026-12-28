import { useEffect, useRef, useState } from 'react';
import { formatEther } from 'ethers';
import {
  defaultStackStablecoinKind,
  type StackManagerDeployRequest,
  type StackManagerDeployResult,
  type StackManagerProbe,
  type StackManagerStatus,
} from '@xln/frontend/lib/components/Settings/stack-manager-client';
import { deployRemoteStack, getAdapter, readRemoteStackManager } from '../../runtime/adapter';
import { useApp } from '../../runtime/store';
import { CopyId } from '../CopyId';
import { ErrorText } from '../ErrorText';
import { Picker } from '../Picker';
import { Identicon } from '../Identicon';

type Draft = Omit<StackManagerDeployRequest, 'expectedChainId' | 'stablecoin'> & {
  stablecoinKind: 'existing' | 'test';
  stablecoinAddress: string;
};
const INITIAL: Draft = {
  name: '',
  key: '',
  rpcUrl: '',
  signerId: '',
  foundationRecipient: '',
  blockTimeMs: 12_000,
  currency: 'ETH',
  explorer: '',
  description: '',
  publication: 'local',
  confirmations: 12,
  stablecoinKind: 'existing',
  stablecoinAddress: '',
};
const keyForName = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The selected daemon owns signing and receipt verification; this form sends public deployment parameters only. */
export function StackManager() {
  useApp(state => state.adapterStatus);
  const adapter = getAdapter();
  const runtimeId = adapter?.runtimeId;
  const authorized = adapter?.mode === 'remote' && adapter.authLevel === 'admin' && adapter.status === 'connected';
  const [draft, setDraft] = useState(INITIAL);
  const [signers, setSigners] = useState<readonly string[]>([]);
  const [status, setStatus] = useState<StackManagerStatus | null>(null);
  const [probe, setProbe] = useState<StackManagerProbe | null>(null);
  const [result, setResult] = useState<StackManagerDeployResult | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stablecoinEdited, setStablecoinEdited] = useState(false);
  const [error, setError] = useState('');

  const loadedRuntimeIdRef = useRef<string | null | undefined>(null);
  const hydratedRuntimeIdRef = useRef<string | null | undefined>(null);
  useEffect(() => {
    let active = true;
    const loadedChanged = loadedRuntimeIdRef.current !== null && loadedRuntimeIdRef.current !== runtimeId;
    const hydratedChanged = hydratedRuntimeIdRef.current !== null && hydratedRuntimeIdRef.current !== runtimeId;
    if (loadedChanged || hydratedChanged) {
      loadedRuntimeIdRef.current = null;
      hydratedRuntimeIdRef.current = null;
      setDraft(INITIAL);
      setStatus(null);
      setStablecoinEdited(false);
      setProbe(null);
      setResult(null);
      setConfirmed(false);
      setSigners([]);
    }
    if (!authorized) return;
    // Record loaded runtime immediately so even a rejected initial load resets the draft on runtime switch.
    loadedRuntimeIdRef.current = runtimeId;
    const needsHydrate = hydratedRuntimeIdRef.current !== runtimeId;
    setBusy(true);
    setError('');
    void readRemoteStackManager()
      .then(response => {
        if (!active) return;
        setStatus(response.status);
        setSigners(response.signerIds);
        const signerId = response.signerIds[0];
        if (!signerId) throw new Error('No signer is unlocked there that could pay for this.');
        // Record draft hydration separately from loaded state so a failed initial load still resets on runtime switch.
        if (needsHydrate) {
          hydratedRuntimeIdRef.current = runtimeId;
          setDraft({ ...INITIAL, signerId, foundationRecipient: signerId });
        }
      })
      .catch(cause => {
        if (active) setError(message(cause));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [runtimeId, authorized]);

  const update = <K extends keyof Draft>(key: K, value: Draft[K]): void => {
    setDraft(previous => ({ ...previous, [key]: value }));
    setConfirmed(false);
    setResult(null);
    if (key === 'rpcUrl' || key === 'signerId') setProbe(null);
    if (key === 'stablecoinKind') setStablecoinEdited(true);
  };
  const refresh = async (): Promise<void> => {
    setBusy(true);
    setError('');
    setResult(null);
    setProbe(null);
    setConfirmed(false);
    try {
      const response = await readRemoteStackManager(draft.rpcUrl.trim(), draft.signerId);
      if (!response.signerIds.includes(draft.signerId))
        throw new Error('This signer is no longer there. Choose another one.');
      if (
        !response.probe ||
        response.probe.rpcUrl !== draft.rpcUrl.trim() ||
        response.probe.signerId !== draft.signerId
      )
        throw new Error('The answer belongs to another RPC address or signer. Check again.');
      setStatus(response.status);
      setSigners(response.signerIds);
      setProbe(response.probe);
      const kind = defaultStackStablecoinKind(response.probe.chainId);
      setDraft(previous => ({
        ...previous,
        confirmations: kind === 'test' ? 1 : 12,
        stablecoinKind: stablecoinEdited ? previous.stablecoinKind : kind,
      }));
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };
  const ready =
    authorized &&
    !busy &&
    !status?.active &&
    confirmed &&
    probe !== null &&
    probe.rpcUrl === draft.rpcUrl.trim() &&
    probe.signerId === draft.signerId &&
    BigInt(probe.nativeBalanceWei) > 0n &&
    draft.name.trim() &&
    draft.key.trim() &&
    draft.foundationRecipient.trim() &&
    draft.currency.trim() &&
    Number.isSafeInteger(draft.confirmations) &&
    draft.confirmations > 0 &&
    Number.isSafeInteger(draft.blockTimeMs) &&
    draft.blockTimeMs > 0 &&
    (draft.stablecoinKind === 'test' || draft.stablecoinAddress.trim());
  const deploy = async (): Promise<void> => {
    if (!ready || !probe) return;
    setBusy(true);
    setError('');
    setResult(null);
    setConfirmed(false);
    try {
      const { stablecoinKind, stablecoinAddress, description, ...request } = draft;
      const response = await deployRemoteStack({
        ...request,
        name: draft.name.trim(),
        key: draft.key.trim(),
        rpcUrl: draft.rpcUrl.trim(),
        foundationRecipient: draft.foundationRecipient.trim(),
        currency: draft.currency.trim(),
        explorer: draft.explorer.trim(),
        ...(description?.trim() ? { description: description.trim() } : {}),
        expectedChainId: probe.chainId,
        stablecoin:
          stablecoinKind === 'test' ? { kind: 'test' } : { kind: 'existing', address: stablecoinAddress.trim() },
      });
      setResult(response.result);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };
  const textField = (
    key: 'key' | 'foundationRecipient' | 'stablecoinAddress' | 'currency' | 'explorer' | 'description',
    label: string,
    id: string,
  ) => (
    <label className="field">
      {label}
      <input
        className="input"
        data-testid={`stack-manager-${id}`}
        value={draft[key] ?? ''}
        onChange={event => update(key, event.target.value)}
      />
    </label>
  );
  return (
    <details data-testid="settings-stack-manager">
      <summary>Stack Manager</summary>
      <section data-testid="stack-manager-v1" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        <h3>Put the xln contracts on a network</h3>
        {!authorized ? (
          <p className="note">
            Connect a remote runtime as its administrator first. The keys that pay for this stay there.
          </p>
        ) : (
          <>
            <p className="note">
              Check the RPC address, the chain and the signer first. The wallet saves the contracts after it has verified
              their code.
            </p>
            {status && (
              <p className="note">
                Last deployment: {status.phase}
                {status.error ? ` · ${status.error}` : ''}
              </p>
            )}
            <fieldset disabled={busy} style={{ border: 0, padding: 0, minWidth: 0 }}>
              <label className="field">
                RPC address
                <input
                  className="input"
                  data-testid="stack-manager-rpc"
                  value={draft.rpcUrl}
                  onChange={event => update('rpcUrl', event.target.value)}
                />
              </label>
              <label className="field">
                Jurisdiction name
                <input
                  className="input"
                  data-testid="stack-manager-name"
                  value={draft.name}
                  onChange={event => {
                    const name = event.target.value;
                    if (!draft.key || draft.key === keyForName(draft.name)) update('key', keyForName(name));
                    update('name', name);
                  }}
                />
              </label>
              <div className="field">
                <span className="field-label">Signer that pays</span>
                <Picker label="Signer that pays" testId="stack-manager-signer" value={draft.signerId || null} disabled={!signers.length}
                  placeholder="No signer is unlocked" empty="No signer is unlocked"
                  choices={signers.map(signer => ({ id: signer, name: signer, mark: <Identicon id={signer} /> }))}
                  onChange={signer => {
                    if (!signers.includes(signer)) throw new Error('Unknown signer');
                    if (signers.includes(draft.foundationRecipient)) update('foundationRecipient', signer);
                    update('signerId', signer);
                  }} />
              </div>
              <p className="note">
                Chain ID: <strong>{probe?.chainId ?? '—'}</strong>
                <br />
                Signer balance: {probe ? `${formatEther(probe.nativeBalanceWei)} native` : 'Not checked'}
              </p>
              <button
                type="button"
                className="btn"
                data-testid="stack-manager-refresh"
                disabled={!draft.rpcUrl.trim() || !draft.signerId}
                onClick={() => void refresh()}
              >
                Check the RPC and the balance
              </button>
              <details className="disclosure">
                <summary>More settings</summary>
                {textField('key', 'Key of the network', 'key')}
                {textField('foundationRecipient', 'Address of the Foundation, which administers the contracts', 'foundation')}
                <div className="field">
                  <span className="field-label">Stablecoin</span>
                  <Picker label="Stablecoin" testId="stack-manager-stablecoin" value={draft.stablecoinKind} onChange={kind => update('stablecoinKind', kind)}
                    choices={[
                      { id: 'existing' as const, name: 'USDT that exists, with 6 decimals', mark: null },
                      { id: 'test' as const, name: 'Deploy a test token', mark: null },
                    ]} />
                </div>
                {draft.stablecoinKind === 'existing' && textField('stablecoinAddress', 'USDT address', 'usdt')}
                <div className="field">
                  <span className="field-label">Who finds this network</span>
                  <Picker label="Who finds this network" testId="stack-manager-publication" value={draft.publication}
                    onChange={publication => update('publication', publication)}
                    choices={[
                      { id: 'local' as const, name: 'Only this runtime', mark: null },
                      { id: 'community' as const, name: 'Everybody, as a community network', mark: null },
                      { id: 'official' as const, name: 'Everybody, as the official network', mark: null },
                    ]} />
                </div>
                <label className="field">
                  Blocks to wait for
                  <input
                    className="input"
                    type="number"
                    min="1"
                    step="1"
                    data-testid="stack-manager-confirmations"
                    value={draft.confirmations}
                    onChange={event => update('confirmations', Number(event.target.value))}
                  />
                </label>
                <label className="field">
                  Block time (ms)
                  <input
                    className="input"
                    type="number"
                    min="1"
                    step="1"
                    data-testid="stack-manager-block-time"
                    value={draft.blockTimeMs}
                    onChange={event => update('blockTimeMs', Number(event.target.value))}
                  />
                </label>
                {textField('currency', 'Native currency', 'currency')}
                {textField('explorer', 'Address of the block explorer', 'explorer')}
                {textField('description', 'Description', 'description')}
              </details>
              <label className="note" style={{ display: 'flex', gap: 8, margin: '16px 0' }}>
                <input
                  type="checkbox"
                  data-testid="stack-manager-confirm"
                  checked={confirmed}
                  onChange={event => setConfirmed(event.target.checked)}
                />
                I checked the RPC address, the chain ID, the signer, its balance, the Foundation address and the token.
              </label>
              <button
                type="button"
                className="btn primary"
                data-testid="stack-manager-deploy"
                disabled={!ready}
                onClick={() => void deploy()}
              >
                {busy ? 'Deploying and verifying…' : 'Deploy the contracts'}
              </button>
              {draft.stablecoinKind === 'existing' && !draft.stablecoinAddress.trim() && (
                <p className="note" data-testid="stack-manager-missing-stablecoin">
                  Enter the existing USDT address under “More settings” before deploying.
                </p>
              )}
            </fieldset>
            {error && (
              <div className="note" data-testid="stack-manager-error" role="alert">
                <ErrorText message={error} />
              </div>
            )}
            {result && (
              <div data-testid="stack-manager-result">
                <h4>{result.localJurisdiction.name} deployed</h4>
                <p className="note">
                  Chain {result.manifest.chainId} · block {result.manifest.entityRegistryDeploymentBlock} ·{' '}
                  {result.publication.scope} {result.publication.status.replaceAll('_', ' ')}
                </p>
                {Object.entries(result.manifest.contracts).map(([name, address]) => (
                  <p className="note" key={name}>
                    {name}
                    <br />
                    <CopyId value={address} label={name} full />
                  </p>
                ))}
                <p className="note">
                  USDT
                  <br />
                  <CopyId value={result.manifest.registeredTokens.USDT.address} label="USDT" full />
                </p>
              </div>
            )}
          </>
        )}
      </section>
    </details>
  );
}
