import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { getEmbeddedEnv } from '../runtime/adapter';
import { useApp } from '../runtime/store';
import { useWallet } from '../runtime/views';
import { formEntity } from '../runtime/financial/formation';
import { nativeGasAsset } from '../runtime/financial/move';
import { walletSignerOn } from '../runtime/wallet-signers';
import { switchActiveEntity } from '../runtime/entities';
import type { NumberedRegistrationRecord } from '@xln/core/runtime/types';
import { withPerfWatchdog } from '../runtime/perf-watchdog';
import { isDemoNetwork } from '../../../frontend/src/lib/config/demo-accounts';
import { soleControl } from '../runtime/financial/board-consent';
import { parseFormationBoard } from '../runtime/financial/boardroom-view';
import { isTronChainId } from '@xln/core/jurisdiction/adapter/chain-ids';
import { InviteBoard, JoinBoard } from './ownership/BoardConsent';
import { useFormationDraft } from './ownership/use-formation-draft';
import { FormationSeats } from './ownership/FormationSeats';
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
  const { form, edit, updateApproval, start, error } = useFormationDraft(network, signerId);
  const { name, directors, quorum, approval } = form;
  const [result, setResult] = useState<Awaited<ReturnType<typeof formEntity>> | null>(null);
  useEffect(() => {
    if (!finished || !result) return;
    finished.current = true;
    return () => {
      finished.current = false;
    };
  }, [finished, result]);

  // The long form gives way to a short card, which would otherwise sit above the visible part of the page.
  const resultCard = useRef<HTMLDivElement>(null);
  useEffect(() => {
    resultCard.current?.scrollIntoView({ block: 'center' });
  }, [result]);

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

  async function submit() {
    if (!ready) return;
    setBusy(true);
    const restore = start();
    try {
      const formed = await withPerfWatchdog('formation', () =>
        formEntity({ name, jurisdiction: network, signerId, directors, thresholdText: quorum, approval }),
      );
      setResult(formed);
    } catch (cause) {
      restore(cause instanceof Error ? cause.message : String(cause));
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
              onChange={event => edit({ name: event.target.value })}
              data-testid="formation-name"
            />
          </label>

          <section className="formation-board-panel" aria-label="Signers and their votes">
            <FormationSeats form={form} testnet={testnet} edit={edit} />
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
                update={updateApproval}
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
