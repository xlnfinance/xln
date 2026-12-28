import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { getEmbeddedEnv } from '../runtime/adapter';
import { useApp } from '../runtime/store';
import { useWallet } from '../runtime/views';
import { formEntity, type BoardApproval } from '../runtime/financial/formation';
import { nativeGasAsset } from '../runtime/financial/move';
import { walletSignerOn } from '../runtime/wallet-signers';
import { switchActiveEntity } from '../runtime/entities';
import type { NumberedRegistrationRecord } from '@xln/core/runtime/types';
import { withPerfWatchdog } from '../runtime/perf-watchdog';
import { isDemoNetwork } from '../../../frontend/src/lib/config/demo-accounts';
import { soleControl } from '../runtime/financial/board-consent';
import { MAX_BOARD_DIRECTORS, parseFormationBoard, type BoardDirectorDraft } from '../runtime/financial/boardroom-view';
import { isTronChainId } from '@xln/core/jurisdiction/adapter/chain-ids';
import { InviteBoard, JoinBoard } from './ownership/BoardConsent';
import { BoardQuorumDonut } from './ownership/BoardQuorumDonut';
import { Charter } from './ownership/Charter';
import '../styles/formation.css';
import { CopyId } from './CopyId';
import { ErrorText } from './ErrorText';
import { NetworkMark } from './Marks';
import { Picker } from './Picker';

const needsGas = (error: string): boolean =>
  /estimateGas|missing revert data|insufficient funds|execution reverted|CALL_EXCEPTION/i.test(error);

export function FormationError({ error, chainId }: { error: string; chainId: number }) {
  return (
    <div className="note issue" role="alert">
      <ErrorText message={error} />
      {needsGas(error) ? <Link to="/assets">Add {nativeGasAsset(chainId).symbol} for gas in Assets</Link> : null}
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

export function RegistrationsUnderWay({ records }: { records: readonly NumberedRegistrationRecord[] }) {
  return records.filter(record => record.status === 'pending').map(({ request }) => (
    <p key={request.intentId} className="note" role="status" data-testid="formation-under-way">
      Registering {request.entities.map(entity => entity.name).join(', ')}. It appears among your wallets when the network confirms it.
    </p>
  ));
}

export function BoardForm({
  signerId,
  network,
  chainId,
  registry,
  busy,
  setBusy,
  finished,
}: {
  signerId: string;
  network: string;
  chainId: number;
  registry: string;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  /** Says whether this form shows a registered entity. */
  finished?: { current: boolean };
}) {
  const testnet = isDemoNetwork([chainId]);
  const context = { signerId, registry, chainId };
  const commandReady = useApp(s => s.commandReady);
  const keepDraft = useApp(s => s.keepFormationDraft);
  const [typed] = useState(() => {
    const draft = useApp.getState().formationDraft;
    return draft?.network === network && draft.signerId === signerId ? draft : null;
  });
  const [name, setName] = useState(typed?.name ?? '');
  const [directors, setDirectors] = useState<BoardDirectorDraft[]>(typed?.directors ?? [{ address: signerId, weight: '1' }]);
  const [quorum, setQuorum] = useState(typed?.quorum ?? '1');
  const [approval, setApproval] = useState<BoardApproval | null>(typed?.approval ?? null);
  const [result, setResult] = useState<Awaited<ReturnType<typeof formEntity>> | null>(null);
  useEffect(() => {
    // What is being sent or is registered already is no draft: it would come back as the next entity.
    if (busy || result) return;
    // An empty form on this network says nothing about one that waits on another.
    const waiting = useApp.getState().formationDraft;
    if (name || directors.length > 1) keepDraft({ network, signerId, name, directors, quorum, approval });
    else if (waiting?.network === network && waiting.signerId === signerId) keepDraft(null);
  }, [keepDraft, network, signerId, name, directors, quorum, approval, busy, result]);
  useEffect(() => {
    if (!finished || !result) return;
    finished.current = true;
    return () => {
      finished.current = false;
    };
  }, [finished, result]);
  const [error, setError] = useState('');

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
  const alone = valid ? soleControl(board, signerId) : null;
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
    // Away from this screen the request goes on. A form that came back filled in would invite a second payment.
    keepDraft(null);
    try {
      const formed = await withPerfWatchdog('formation', () =>
        formEntity({ name, jurisdiction: network, signerId, directors, thresholdText: quorum, approval }),
      );
      setResult(formed);
      setApproval(null);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      keepDraft({ network, signerId, name, directors, quorum, approval });
      useApp.getState().setLastFailure(message);
    } finally {
      setBusy(false);
    }
  }

  if (result)
    return (
      <div ref={resultCard} className="formation-result" role="status" data-testid="formation-result" data-entity-id={result.entityId}>
        <strong>Entity created · {name.trim()}</strong>
        <CopyId value={result.entityId} label="Entity ID" />
        {result.transactionHash && <CopyId value={result.transactionHash} label="Registration transaction" />}
        <p className="note">Save a new encrypted wallet backup. Your passphrase alone cannot restore this organization.</p>
        {waiting && (
          <p className="note" data-testid="formation-pending">
            Waiting for quorum. Open governance and connect the devices of the other signers. Put money in only after the
            board is ready.
          </p>
        )}
        {result.imported && (
          <button type="button" className="btn primary" data-testid="formation-open" onClick={() => switchActiveEntity(result.entityId)}>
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

          <section className="formation-board-panel" aria-label="Signers and their votes">
            <div className="formation-panel-head">
              <span className="field-label">Signers and their votes</span>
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
                      <span className="note">You</span>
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
                    aria-label={`Director ${idx + 1} votes`}
                    placeholder="Votes"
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
                  <span>Votes needed</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    className="input boxed num formation-weight-input"
                    aria-label="Votes needed"
                    data-testid="formation-quorum"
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
              <p className="note issue" role="alert">
                {board}
              </p>
            )}
            {alone && (
              <p className="note" role="status" data-testid="formation-sole-control">
                {alone} Raise the votes needed if every payment should have a second signature.
              </p>
            )}
          </section>

          <div className="formation-outcome">
            <div className="formation-summary">
              <span className="caps">{name.trim() || 'New organization'}</span>
              <strong>{network}</strong>
            </div>
            <BoardQuorumDonut directors={directors} thresholdText={quorum} />
            <Charter />
            {directors.length > 1 && (
              <p className="note issue">
                Only on a test network. After you register, connect the device of every signer{waiting ? ': the board cannot sign before that' : ''}.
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
              <span className="note">Costs a Jurisdiction fee. It is not a legal corporation.</span>
              <button className="btn primary" disabled={!ready} data-testid="formation-submit">
                {busy ? 'Registering…' : 'Register on the network'}
              </button>
            </div>
            {error && <FormationError error={error} chainId={chainId} />}
          </div>
        </fieldset>
      </form>
    </>
  );
}

/** The visit of this page that opened the form. */
let openedFor = '';

export function Formation() {
  // The network list leads here for a network on which this person has nothing yet, the list of wallets for a new entity.
  const { state, key: visit } = useLocation();
  const { network: asked, create = false } = (state ?? {}) as { network?: string; create?: boolean };
  const wallet = useWallet(useApp(s => s.activeEntityId));
  const env = getEmbeddedEnv();
  const seed = useApp(s => (s.activeVaultId ? s.sessionSeeds[s.activeVaultId] : undefined));
  const networks = [...(env?.state.jReplicas.keys() ?? [])];
  const refuses = (name: string): boolean => isTronChainId(Number(env?.state.jReplicas.get(name)?.chainId));
  const [network, setNetwork] = useState(() => asked ?? useApp.getState().formationDraft?.network
    ?? (refuses(wallet.jurisdiction) ? '' : wallet.jurisdiction));
  const chosen = network || networks.find(name => !refuses(name)) || networks[0] || '';
  const [busy, setBusy] = useState(false);
  const [round, setRound] = useState(0);
  const finished = useRef(false);
  const card = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    // Once for each press: also when this page is open already, and not again for the entity that was just created.
    if (!(asked || create) || visit === openedFor || !card.current) return;
    openedFor = visit;
    card.current.open = true;
    card.current.scrollIntoView({ block: 'start' });
    // A registration that is being sent keeps its form.
    if (busy) return;
    if (asked) setNetwork(asked);
    // Only the last result gives way to an empty form. A form in work keeps its request, which a co-signer may be signing.
    if (finished.current) setRound(current => current + 1);
  }, [asked, create, visit, busy]);
  const signerId = useMemo(() => (env && seed && chosen ? walletSignerOn(env, seed, chosen) : ''), [env, seed, chosen]);
  const chain = env?.state.jReplicas.get(chosen);
  const registry = chain?.contracts?.entityRegistry;
  return (
    <details ref={card} className="card formation" data-testid="entity-formation">
      <summary data-testid="formation-open-form">
        Create an organization
      </summary>
      <p className="note">
        Shared money that one signer or a board controls.
      </p>
      <RegistrationsUnderWay records={[...(env?.infrastructure?.numberedRegistrationIntents?.values() ?? [])]} />
      {!networks.length ? (
        <p className="note">Connect a Jurisdiction on this device first.</p>
      ) : (
        <>
          <div className="field">
            <span className="field-label">Bound to Jurisdiction</span>
            <Picker
              label="Jurisdiction"
              testId="formation-network"
              disabled={busy}
              choices={networks.map(value => ({
                id: value,
                mark: <NetworkMark name={value} size={28} />,
                name: value,
                refused: refuses(value) ? 'Organizations cannot be registered here' : undefined,
              }))}
              value={chosen}
              onChange={setNetwork}
            />
          </div>
          {registry && chain?.chainId && !isTronChainId(chain.chainId) ? (
            <BoardForm
              key={chosen + signerId + registry + chain.chainId + round}
              signerId={signerId}
              network={chosen}
              chainId={chain.chainId}
              registry={registry}
              busy={busy}
              setBusy={setBusy}
              finished={finished}
            />
          ) : (
            <p className="note">You cannot register an organization on this Jurisdiction. Choose another one.</p>
          )}
        </>
      )}
    </details>
  );
}
