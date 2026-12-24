import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { getEmbeddedEnv } from '../runtime/adapter';
import { useApp } from '../runtime/store';
import { useWallet } from '../runtime/views';
import { formEntity, parseFormationBoard, type BoardApproval } from '../runtime/financial/formation';
import { nativeGasAsset } from '../runtime/financial/move';
import { walletSignerOn } from '../runtime/wallet-signers';
import { switchActiveEntity } from '../runtime/entities';
import { withPerfWatchdog } from '../runtime/perf-watchdog';
import { isDemoNetwork } from '../../../frontend/src/lib/config/demo-accounts';
import { MAX_BOARD_DIRECTORS, type BoardDirectorDraft } from '../runtime/financial/boardroom';
import { isTronChainId } from '@xln/core/jurisdiction/adapter/chain-ids';
import { InviteBoard, JoinBoard } from './ownership/BoardConsent';
import { BoardQuorumDonut } from './ownership/BoardQuorumDonut';
import { Charter } from './ownership/Charter';
import '../styles/formation.css';
import { CopyId } from './CopyId';
import { ErrorText } from './ErrorText';

const needsGas = (error: string): boolean =>
  /estimateGas|missing revert data|insufficient funds|execution reverted|CALL_EXCEPTION/i.test(error);

export function FormationError({ error, chainId }: { error: string; chainId: number }) {
  return (
    <div className="note st-dispute" role="alert">
      <ErrorText message={error} />
      {needsGas(error) ? <Link to="/assets">Add {nativeGasAsset(chainId).symbol} for gas in Manage → Assets</Link> : null}
    </div>
  );
}

const positiveWeight = (raw: string): bigint => {
  try {
    const value = BigInt(raw.trim() || '0');
    return value > 0n ? value : 0n;
  } catch {
    return 0n;
  }
};

const totalWeightOf = (seats: readonly BoardDirectorDraft[]): bigint =>
  seats.reduce((sum, item) => sum + positiveWeight(item.weight), 0n);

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
  const [directors, setDirectors] = useState<BoardDirectorDraft[]>([{ address: signerId, weight: '1' }]);
  const [quorum, setQuorum] = useState('1');
  const [approval, setApproval] = useState<BoardApproval | null>(null);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Awaited<ReturnType<typeof formEntity>> | null>(null);

  // The long form gives way to a short card, which would otherwise sit above the visible part of the page.
  const resultCard = useRef<HTMLDivElement>(null);
  useEffect(() => {
    resultCard.current?.scrollIntoView({ block: 'center' });
  }, [result]);

  const totalWeight = totalWeightOf(directors);
  const majorityWeight = totalWeight > 0n ? totalWeight / 2n + 1n : 1n;

  const board = (() => {
    try {
      return parseFormationBoard(signerId, directors, quorum);
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause);
    }
  })();
  const valid = typeof board !== 'string';
  const waiting = valid && board.threshold > (board.members[0]?.weight ?? 0);
  const hasConsent = directors.length === 1 || approval?.signatures.length === directors.length - 1;
  const ready = hasConsent && valid && name.trim() && signerId && commandReady && !busy && !result;

  const updateSeat = (index: number, patch: Partial<BoardDirectorDraft>): void => {
    setDirectors(current => current.map((entry, idx) => (idx === index ? { ...entry, ...patch } : entry)));
    setApproval(null);
  };

  const addSigner = (): void => {
    if (!testnet || directors.length >= MAX_BOARD_DIRECTORS) return;
    const prevTotal = totalWeightOf(directors);
    const next = [...directors, { address: '', weight: '1' }];
    const nextTotal = totalWeightOf(next);
    setDirectors(next);
    // Keep unanimous threshold tracking naturally when the user hasn't picked a custom lower threshold.
    if (positiveWeight(quorum) === prevTotal) setQuorum(nextTotal.toString());
    setApproval(null);
  };

  const removeSigner = (index: number): void => {
    if (index === 0 || directors.length <= 1) return;
    const next = directors.filter((_, idx) => idx !== index);
    const nextTotal = totalWeightOf(next);
    setDirectors(next);
    if (positiveWeight(quorum) > nextTotal && nextTotal > 0n) setQuorum(nextTotal.toString());
    setApproval(null);
  };

  async function submit() {
    if (!ready) return;
    setBusy(true);
    setError('');
    try {
      const formed = await withPerfWatchdog('formation', () =>
        formEntity({ name, jurisdiction: network, signerId, directors, thresholdText: quorum, approval }),
      );
      setResult(formed);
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
      <div ref={resultCard} className="formation-result" role="status" data-testid="formation-result" data-entity-id={result.entityId}>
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
        <fieldset className="formation-stack" disabled={busy}>
          <label className="field">
            Entity name
            <input
              className="input boxed"
              placeholder="Studio, treasury or company"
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

          <section className="formation-board-panel" aria-label="Board signers and weights">
            <div className="formation-panel-head">
              <span className="field-label">Signers &amp; voting weight</span>
              <span className="faint num" style={{ fontSize: 12 }}>
                {directors.length}/{MAX_BOARD_DIRECTORS} · {totalWeight.toString()} total
              </span>
            </div>

            <div className="formation-seat-list">
              {directors.map((seat, idx) => (
                <div
                  key={idx}
                  className="formation-seat-row"
                  data-testid={idx === 0 ? 'formation-signer' : undefined}
                  data-signer-id={idx === 0 ? signerId : undefined}
                >
                  {idx === 0 ? (
                    <div className="formation-self-seat">
                      <span className="formation-you-badge">You</span>
                      <CopyId value={signerId} label="Your signer address" />
                    </div>
                  ) : (
                    <input
                      type="text"
                      className="input boxed mono"
                      placeholder="0x… co-signer address"
                      spellCheck={false}
                      autoComplete="off"
                      data-testid={idx === 1 ? 'formation-cosigner' : undefined}
                      aria-label={`Director ${idx + 1} address`}
                      value={seat.address}
                      onChange={event => updateSeat(idx, { address: event.target.value.trim() })}
                    />
                  )}
                  <input
                    type="text"
                    inputMode="numeric"
                    className="input boxed num formation-weight-input"
                    aria-label={`Director ${idx + 1} weight`}
                    placeholder="Weight"
                    value={seat.weight}
                    onChange={event => updateSeat(idx, { weight: event.target.value })}
                  />
                  {idx > 0 ? (
                    <button
                      type="button"
                      className="btn ghost formation-remove-btn"
                      aria-label={`Remove director ${idx + 1}`}
                      onClick={() => removeSigner(idx)}
                    >
                      ×
                    </button>
                  ) : (
                    <span aria-hidden="true" />
                  )}
                </div>
              ))}
            </div>

            <div className="formation-controls-bar">
              {testnet && directors.length < MAX_BOARD_DIRECTORS && (
                <button
                  type="button"
                  className="btn ghost sm"
                  data-testid="formation-add-signer"
                  onClick={addSigner}
                >
                  + Add co-signer
                </button>
              )}
              <div className="formation-quorum-controls">
                <label className="formation-threshold-label">
                  <span>Votes required</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    className="input boxed num formation-weight-input"
                    aria-label="Quorum threshold"
                    value={quorum}
                    onChange={event => {
                      setQuorum(event.target.value);
                      setApproval(null);
                    }}
                  />
                </label>
                {directors.length > 1 && totalWeight > 0n && (
                  <div className="formation-preset-chips">
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => {
                        setQuorum(majorityWeight.toString());
                        setApproval(null);
                      }}
                    >
                      Majority ({majorityWeight.toString()})
                    </button>
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => {
                        setQuorum(totalWeight.toString());
                        setApproval(null);
                      }}
                    >
                      All ({totalWeight.toString()})
                    </button>
                  </div>
                )}
              </div>
            </div>

            {!valid && (directors.length > 1 && directors.slice(1).some(s => s.address.trim()) || directors.length === 1) && (
              <p className="note st-dispute" role="alert">
                {board}
              </p>
            )}
          </section>

          <div className="formation-outcome">
            <div className="formation-summary">
              <span className="caps">{name.trim() || 'Resulting board'}</span>
              <strong>{network}</strong>
            </div>
            <BoardQuorumDonut directors={directors} thresholdText={quorum} />
            <Charter />
            {directors.length > 1 && (
              <p className="note st-dispute">
                Testnet only. After registration, connect every signer’s device before the board signs for the first time.
              </p>
            )}
            {valid && directors.length > 1 && name.trim() && (
              <InviteBoard
                draft={{ ...context, name, directors, thresholdText: quorum }}
                approval={approval}
                update={setApproval}
              />
            )}
            <div className="formation-footer">
              <span className="note">Pays network gas. Not a legal corporation.</span>
              <button className="btn primary" disabled={!ready} data-testid="formation-submit">
                {busy ? 'Registering…' : 'Register in Jurisdiction'}
              </button>
            </div>
            {error && <FormationError error={error} chainId={chainId} />}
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
        Create a shared treasury with one signer or a weighted board.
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
