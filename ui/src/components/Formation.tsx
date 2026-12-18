import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { getEmbeddedEnv } from '../runtime/adapter';
import { useApp } from '../runtime/store';
import { useWallet } from '../runtime/views';
import { formEntity, parseFormationBoard, type BoardApproval } from '../runtime/financial/formation';
import { walletSignerOn } from '../runtime/wallet-signers';
import { switchActiveEntity } from '../runtime/entities';
import { isDemoNetwork } from '../../../frontend/src/lib/config/demo-accounts';
import type { BoardDirectorDraft } from '../runtime/financial/boardroom';
import { isTronChainId } from '@xln/core/jurisdiction/adapter/chain-ids';
import { InviteBoard, JoinBoard } from './ownership/BoardConsent';
import { BoardDraftEditor } from './ownership/BoardDraftEditor';
import { Charter } from './ownership/Charter';
import '../styles/formation.css';
import { CopyId } from './CopyId';
import { ErrorText } from './ErrorText';

const needsGas = (error: string): boolean =>
  /estimateGas|missing revert data|insufficient funds|execution reverted|CALL_EXCEPTION/i.test(error);

export function FormationError({ error }: { error: string }) {
  return (
    <div className="note st-dispute" role="alert">
      <ErrorText message={error} />
      {needsGas(error) ? <Link to="/assets">Add ETH for gas in Manage → Assets</Link> : null}
    </div>
  );
}

type Setup = 'single' | 'dual' | 'custom';
const seat = (address = '') => ({ address, weight: '1' });

function BoardForm({
  signerId,
  network,
  chainId,
  registry,
  busy,
  setBusy,
}: {
  signerId: string;
  network: string;
  chainId: number;
  registry: string;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}) {
  const testnet = isDemoNetwork([chainId]);
  const context = { signerId, registry, chainId };
  const commandReady = useApp(s => s.commandReady);
  const [name, setName] = useState('');
  const [setup, setSetup] = useState<Setup>('single');
  const [cosigner, setCosigner] = useState('');
  const [seats, setSeats] = useState<BoardDirectorDraft[]>([seat(signerId)]);
  const [quorum, setQuorum] = useState('1');
  const [approval, setApproval] = useState<BoardApproval | null>(null);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Awaited<ReturnType<typeof formEntity>> | null>(null);
  const directors = setup === 'custom' ? seats : setup === 'dual' ? [seat(signerId), seat(cosigner)] : [seat(signerId)];
  const thresholdText = setup === 'custom' ? quorum : String(directors.length);
  const board = (() => {
    try {
      return parseFormationBoard(signerId, directors, thresholdText);
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause);
    }
  })();
  const valid = typeof board !== 'string';
  const waiting = valid && board.threshold > (board.members[0]?.weight ?? 0);
  const hasConsent = directors.length === 1 || approval?.signatures.length === directors.length - 1;
  const ready = hasConsent && valid && name.trim() && signerId && commandReady && !busy && !result;

  async function submit() {
    if (!ready) return;
    setBusy(true);
    setError('');
    try {
      setResult(await formEntity({ name, jurisdiction: network, signerId, directors, thresholdText, approval }));
      setApproval(null);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      useApp.getState().setLastFailure(message);
    } finally {
      setBusy(false);
    }
  }

  if (result)
    return (
      <div className="formation-result" role="status" data-testid="formation-result" data-entity-id={result.entityId}>
        <strong>Entity created · {name.trim()}</strong>
        <CopyId value={result.entityId} label="Created entity id" />
        {result.transactionHash && <CopyId value={result.transactionHash} label="Registration transaction" />}
        <p className="note">Save a new encrypted wallet backup. Your passphrase alone cannot restore this organization.</p>
        {waiting && (
          <p className="note" data-testid="formation-pending">
            Waiting for quorum. Open governance and connect the other signers’ devices. Fund this organization only after
            the board is ready.
          </p>
        )}
        {result.imported && (
          <button type="button" className="btn primary" onClick={() => switchActiveEntity(result.entityId)}>
            Open governance
          </button>
        )}
      </div>
    );

  return (
    <>
      {testnet && <JoinBoard context={context} network={network} />}
      <form
        onSubmit={event => {
          event.preventDefault();
          void submit();
        }}
      >
        <fieldset className="formation-layout" disabled={busy}>
          <div className="formation-fields">
            <label className="field">
              Entity name
              <input
                className="input boxed"
                placeholder="Studio, club or company"
                required
                maxLength={256}
                value={name}
                onChange={event => {
                  setName(event.target.value);
                  setApproval(null);
                }}
                data-testid="formation-name"
              />
            </label>
            <div className="formation-choices" role="group" aria-label="Signing policy">
              <button
                type="button"
                aria-pressed={setup === 'single'}
                data-testid="formation-single"
                onClick={() => {
                  setSetup('single');
                  setApproval(null);
                }}
              >
                <b>Single signer</b>
                <span>1 of 1 · This wallet</span>
              </button>
              <button
                type="button"
                aria-pressed={setup === 'dual'}
                data-testid="formation-dual"
                disabled={!testnet}
                onClick={() => {
                  if (setup !== 'dual') {
                    setSetup('dual');
                    setApproval(null);
                  }
                }}
              >
                <b>Two signers</b>
                <span>2 of 2 · Phone + MacBook</span>
              </button>
            </div>
            <div data-testid="formation-signer" data-signer-id={signerId} className="note">
              Your signer · <CopyId value={signerId} label="Your signer address" />
            </div>
            {setup === 'dual' && (
              <>
                <label className="field">
                  Second signer on {network}
                  <input
                    className="input boxed mono"
                    data-testid="formation-cosigner"
                    placeholder="0x… signer address"
                    spellCheck={false}
                    autoComplete="off"
                    value={cosigner}
                    onChange={e => {
                      setCosigner(e.target.value.trim());
                      setApproval(null);
                    }}
                  />
                </label>
                <p className="note">
                  On the other device, unlock a separate BrainVault. Open Ownership on the same network and copy the
                  Board signer address. Keep both passphrases private.
                </p>
              </>
            )}
            {testnet && (
              <button
                type="button"
                className="btn ghost"
                aria-pressed={setup === 'custom'}
                data-testid="formation-advanced"
                onClick={() => {
                  if (setup === 'custom') return;
                  setApproval(null);
                  setSeats(directors);
                  setQuorum(thresholdText);
                  setSetup('custom');
                }}
              >
                Advanced · Weighted board
              </button>
            )}
            {setup === 'custom' && (
              <BoardDraftEditor
                title="Initial board"
                directors={seats}
                thresholdText={quorum}
                keepFirst
                disabled={busy}
                onDirectorsChange={next => {
                  setSeats(next);
                  setApproval(null);
                }}
                onThresholdChange={next => {
                  setQuorum(next);
                  setApproval(null);
                }}
              />
            )}
            {!valid && (setup !== 'dual' || cosigner) && (
              <p className="note st-dispute" role="alert">
                {board}
              </p>
            )}
          </div>
          <div className="formation-preview">
            <div className="formation-summary">
              <span className="caps">Registered entity</span>
              <strong>{network}</strong>
            </div>
            <h3>{name.trim() || 'Your organization'}</h3>
            <p className="note">
              {setup === 'custom'
                ? valid
                  ? board.threshold + ' of ' + board.members.reduce((sum, m) => sum + m.weight, 0) + ' voting weight'
                  : 'Check the voting weights'
                : setup === 'dual'
                  ? 'Both signers must approve.'
                  : 'You approve actions on your own.'}
            </p>
            <Charter />
            {directors.length > 1 && (
              <p className="note st-dispute">
                Testnet only. After registration, connect every signer’s device before the board signs for the first time.
                A device cannot join later.
              </p>
            )}
            {valid && directors.length > 1 && name.trim() && (
              <InviteBoard
                draft={{ ...context, name, directors, thresholdText }}
                approval={approval}
                update={setApproval}
              />
            )}
            <p className="note">This wallet pays network gas. XLN registration does not form a legal corporation.</p>
            <button className="btn primary" disabled={!ready} data-testid="formation-submit">
              {busy ? 'Registering…' : 'Register in Jurisdiction'}
            </button>
            {error && <FormationError error={error} />}
          </div>
        </fieldset>
      </form>
    </>
  );
}

export function Formation() {
  const wallet = useWallet(useApp(s => s.activeEntityId));
  const env = getEmbeddedEnv();
  const seed = useApp(s => (s.activeVaultId ? s.sessionSeeds[s.activeVaultId] : undefined));
  const networks = [...(env?.state.jReplicas.keys() ?? [])];
  const [network, setNetwork] = useState(wallet.jurisdiction);
  const chosen = network || networks[0] || '';
  const signerId = useMemo(() => (env && seed && chosen ? walletSignerOn(env, seed, chosen) : ''), [env, seed, chosen]);
  const [busy, setBusy] = useState(false);
  const chain = env?.state.jReplicas.get(chosen);
  const registry = chain?.contracts?.entityRegistry;
  return (
    <details className="card formation" data-testid="entity-formation">
      <summary>
        Create an organization <span className="chip hub">New entity</span>
      </summary>
      <p className="note">
        Start with a separate treasury and choose who approves actions. Changes go through Ownership and the boardroom.
      </p>
      {!networks.length ? (
        <p className="note">Connect a network on this device first.</p>
      ) : (
        <>
          <label className="formation-network">
            Network
            <select
              className="input boxed"
              disabled={busy}
              value={chosen}
              onChange={event => setNetwork(event.target.value)}
            >
              {networks.map(value => {
                const unsupported = isTronChainId(Number(env?.state.jReplicas.get(value)?.chainId));
                return (
                  <option key={value} value={value} disabled={unsupported}>
                    {value}
                    {unsupported ? ' · Registration unavailable' : ''}
                  </option>
                );
              })}
            </select>
          </label>
          {registry && chain?.chainId && !isTronChainId(chain.chainId) ? (
            <BoardForm
              key={chosen + signerId + registry + chain.chainId}
              signerId={signerId}
              network={chosen}
              chainId={chain.chainId}
              registry={registry}
              busy={busy}
              setBusy={setBusy}
            />
          ) : (
            <p className="note">This network has no supported entity registry. Choose a different network.</p>
          )}
        </>
      )}
    </details>
  );
}
