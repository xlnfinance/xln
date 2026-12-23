import { RemoteRuntimeImport } from '../components/RemoteRuntimeImport';
import {
  parseRemoteRuntimeLink,
  parseRemoteRuntimeImportLink,
  stripRemoteRuntimeLink,
} from '../../../frontend/src/lib/utils/runtime/remoteRuntimeLink';
import { unprotectVaultSecrets } from '../../../frontend/src/lib/security/vaultProtection';
import { isInactiveTabStandby } from '../../../frontend/src/lib/utils/control/activeTabLock';
import { isDemoNetwork } from '../../../frontend/src/lib/config/demo-accounts';
import { useLocation, useNavigate } from 'react-router-dom';
import { ErrorText } from '../components/ErrorText';
import { BackupChoice } from '../components/gate/BackupChoice';
import { CreateWallet, EMPTY_DRAFT, type WalletDraft } from '../components/gate/CreateWallet';
import type { TestnetRestart } from '../runtime/retired-testnet-reset';
import { DiscoveryError } from '../components/gate/DiscoveryError';
import { PasswordEntry } from '../components/PasswordEntry';
import { hasPasswordVault, savePasswordVault } from '../../../frontend/src/lib/security/passwordVault';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../components/Icons';
import { GateWelcome } from '../components/GateWelcome';
import { RestoreChoice } from '../components/RestoreChoice';
import { discoverFileRestore, discoverTowerRestore } from '../runtime/restore';
import { defaultTowerUrl, normalizeTowerUrl, saveRecovery, towerHealth } from '../runtime/recovery';
import { useApp, type VaultMeta } from '../runtime/store';
import {
  bootHostedVault,
  detectStack,
  isManualGateRequested,
  openFreshTestWallet,
  shouldAutoResumeVault,
  type Stack,
} from '../runtime/hosted';
import { warmXLN } from '../runtime/xln-loader';
import { chooseFirstTestHub, firstTestHubs, settleStackDiscovery } from '../runtime/stack-discovery';
import {
  DEFAULT_BRAINVAULT_SHARDS,
  TEST_NETWORK_SHARDS,
  deriveBrainvaultMnemonic,
  formatWait,
  type BrainvaultProgress,
  type BrainvaultWork,
} from '../runtime/brainvault';
import { walletErrorParts } from '@xln/frontend/lib/utils/ui/walletError';
import { isValidMnemonic, runtimeIdForSeed } from '../runtime/keys';
import { connectRemote, disconnectAdapter, getAdapter, requireAdapter } from '../runtime/adapter';
import { consumeLocalPairingLink, hasLocalPairingDaemon, hasLocalPairingLink, isLocalWalletOrigin, stripLocalPairingLink } from '../runtime/local-pairing';
import type { RuntimeAdapterEntitySummary } from '@xln/core/node/api/public/runtime-module';

type GateMode = 'landing' | 'create' | 'import' | 'remote' | 'remote-import' | 'checking-local' | 'paired';

function openRemoteEntity(endpoint: string, entity: RuntimeAdapterEntitySummary): void {
  const app = useApp.getState();
  const vaultId = `remote:${endpoint}:${entity.entityId}`;
  if (!app.vaults.some(entry => entry.id === vaultId)) {
    app.addVault({
      id: vaultId,
      name: entity.label || 'Remote runtime',
      kind: 'remote',
      createdAt: Date.now(),
      remote: { wsUrl: endpoint },
    });
  }
  app.setActiveVault(vaultId);
  app.setActiveEntityId(entity.entityId);
}

export function Gate() {
  const navigate = useNavigate();
  const location = useLocation();
  const [mode, setMode] = useState<GateMode>(() => {
    const url = new URL(window.location.href);
    if (hasLocalPairingLink(url)) return 'paired';
    return isLocalWalletOrigin(url) ? 'checking-local' : 'landing';
  });
  const isPairing = mode === 'paired';
  const isCheckingLocal = mode === 'checking-local';
  const [passwordEntry, setPasswordEntry] = useState<{
    id: string;
    name: string;
    seed?: string;
    secretName?: 'Passphrase';
    open: (seed: string, stack: Stack | null, afterOpen?: (isSessionOwned: () => boolean) => Promise<void>) => Promise<void>;
  } | null>(null);

  /** The xln stack serving this page (local orchestrator or xln.finance); null on a static host. */
  const [stack, setStack] = useState<Stack | null | undefined>(undefined);
  const [testHubId, setTestHubId] = useState('');
  const [failure, setFailure] = useState<Awaited<ReturnType<typeof settleStackDiscovery>> | null>(null);
  const discoveryError = failure?.error;
  const [retry, setRetry] = useState<{ restart: TestnetRestart | undefined } | null>(null);
  const discoveryRef = useRef<{ startedAt: number; result: ReturnType<typeof settleStackDiscovery> } | null>(null);
  const discover = (restart?: TestnetRestart): ReturnType<typeof settleStackDiscovery> => {
    const result = settleStackDiscovery(detectStack(undefined, restart));
    discoveryRef.current = { startedAt: Date.now(), result };
    return result;
  };
  useEffect(() => {
    if (isPairing || isCheckingLocal) return;
    let alive = true;
    setStack(undefined);
    setFailure(null);
    // Warm runtime.js immediately in parallel with discovery.
    warmXLN();
    const probe = !retry && discoveryRef.current ? discoveryRef.current.result : discover(retry?.restart);
    void probe.then(result => {
      if (!alive) return;
      if (result.stack?.preflight?.resetPerformed) {
        // Settings and the signed-in profile were loaded before network discovery.
        window.location.reload();
        return;
      }
      setStack(result.stack);
      if (result.error) setFailure(result);
    });
    return () => {
      alive = false;
    };
  }, [isPairing, isCheckingLocal, retry]);

  const switchMode = (next: GateMode): void => {
    setError(null);
    setMode(next);
  };

  /** A page left open may have outlived an outage or a redeployed testnet, so an old answer is asked again. */
  const resolveCurrentStack = (): ReturnType<typeof settleStackDiscovery> => {
    setBusyStep('Connecting to xln network');
    const known = discoveryRef.current;
    return known && Date.now() - known.startedAt < 60_000 ? known.result : discover();
  };
  /** Without its network only a wallet already saved on this device opens, from its own state. */
  const networkFor = async (vaultId: string) => {
    const { stack: current, error: reason } = await resolveCurrentStack();
    if (current) return { stack: vaults.some(vault => vault.id === vaultId) ? current : chooseFirstTestHub(current, testHubId) };
    if (restore || !vaults.some(vault => vault.id === vaultId)) throw new Error(reason ?? NO_STACK);
    return { stack: null, runtimeId: vaultId };
  };
  const [busyStep, setBusyStep] = useState<string | null>(() => {
    if (isPairing) return 'Pairing with the local node';
    return isCheckingLocal ? 'Checking for the local node' : null;
  });
  const [progress, setProgress] = useState<BrainvaultProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const toast = useApp(s => s.toast);
  const vaults = useApp(s => s.vaults);
  const activeVaultId = useApp(s => s.activeVaultId);
  const autoResumedRef = useRef(false);

  const [draft, setDraft] = useState<WalletDraft>(EMPTY_DRAFT);
  const editDraft = (patch: Partial<WalletDraft>): void => setDraft(current => ({ ...current, ...patch }));
  const [phrase, setPhrase] = useState('');
  const [restore, setRestore] = useState(false);
  const [restoreSource, setRestoreSource] = useState<'tower' | 'file'>('tower');
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const [towerUrl, setTowerUrl] = useState(defaultTowerUrl);
  const [backupEnabled, setBackupEnabled] = useState(() => Boolean(defaultTowerUrl()));
  const [towerError, setTowerError] = useState('');
  const [wsUrl, setWsUrl] = useState('wss://xln.finance/ws');
  const [authKey, setAuthKey] = useState('');
  const [importSource, setImportSource] = useState('');
  const [remoteEntities, setRemoteEntities] = useState<RuntimeAdapterEntitySummary[] | null>(null);
  const pairedAdapter = useRef<Awaited<ReturnType<typeof connectRemote>> | null>(null);
  const locationProcessed = useRef(false);
  const deriveAbort = useRef<AbortController | null>(null);
  const bootAbort = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    if (locationProcessed.current) return;
    locationProcessed.current = true;
    const url = new URL(window.location.href);
    const clean = stripRemoteRuntimeLink(stripLocalPairingLink(url));
    if (clean.href !== url.href) window.history.replaceState(window.history.state, '', clean);
    if (hasLocalPairingLink(url)) {
      void run(async () => {
        try {
          const entry = await consumeLocalPairingLink(url);
          const adapter = await connectRemote(entry.wsUrl, entry.token);
          pairedAdapter.current = adapter;
          if (adapter.authLevel !== 'admin') throw new Error('The local node did not authorize this wallet.');
          const summaries = await adapter.read<RuntimeAdapterEntitySummary[]>('entities');
          const owned = summaries.filter(entity => entity.signerId && entity.runtimeId?.toLowerCase() === adapter.runtimeId);
          const [first] = owned;
          if (!first) throw new Error('The local node has no wallet to open. Complete its setup with xlnfinance.');
          setWsUrl(entry.wsUrl);
          if (owned.length === 1) openRemoteEntity(entry.wsUrl, first);
          else setRemoteEntities(owned);
        } catch (error) {
          if (pairedAdapter.current && pairedAdapter.current === getAdapter()) disconnectAdapter();
          pairedAdapter.current = null;
          throw error;
        } finally {
          setBusyStep(null);
        }
      });
      return;
    }
    void run(async () => {
      if (isCheckingLocal) {
        const hasDaemon = await hasLocalPairingDaemon(url);
        setBusyStep(null);
        if (hasDaemon) {
          setMode('paired');
          setError('Open the wallet again with xlnfinance to connect to this node.');
          return;
        }
        setMode('landing');
      }
      const source = parseRemoteRuntimeImportLink(url);
      const request = parseRemoteRuntimeLink(url);
      if (source) {
        setImportSource(source);
        setMode('remote-import');
      }
      if (request) {
        setWsUrl(request.wsUrl);
        setAuthKey(request.authKey);
        setMode('remote');
      }
    });
  }, []);

  const run = async (work: () => Promise<void>): Promise<void> => {
    setError(null);
    try {
      await work();
    } catch (workError) {
      const message = workError instanceof Error ? workError.message : String(workError);
      setError(message);
      setBusyStep(null);
      setProgress(null);
    }
  };

  const recoveryFor = async (seed: string) => {
    if (!restore) return undefined;
    setBusyStep('Finding and verifying your encrypted backup');
    if (restoreSource === 'file') {
      if (!restoreFile) throw new Error('Choose your encrypted backup file.');
      return discoverFileRestore(seed, restoreFile);
    }
    return discoverTowerRestore(seed, towerUrl);
  };
  const restoresFromTower = restore && restoreSource === 'tower';
  const usesTower = restoresFromTower || backupEnabled;
  const rememberTower = (vaultId: string): void => {
    if (usesTower) saveRecovery(vaultId, { mode: 'tower', towers: [normalizeTowerUrl(towerUrl)] });
  };
  const editTowerUrl = (address: string): void => {
    setTowerUrl(address);
    setTowerError('');
  };
  /** Ask the tower before any long work; its failure belongs beside its address, not on top of the form. */
  const towerAnswers = async (): Promise<boolean> => {
    setTowerError('');
    if (!usesTower) return true;
    setBusyStep('Checking your backup tower');
    try {
      await towerHealth(normalizeTowerUrl(towerUrl));
      return true;
    } catch (cause) {
      setTowerError(walletErrorParts(cause instanceof Error ? cause.message : String(cause)).sentence);
      setBusyStep(null);
      return false;
    }
  };

  const NO_STACK = 'No xln network answers at this address. Open the wallet at xln.finance/ui.';

  // Capability check; bootstrap validates again before opening keys.
  const testNetwork = useMemo(() => isDemoNetwork(stack?.jurisdictions.map(chain => chain.chainId) ?? []), [stack]);

  const learn = (): void => {
    void run(async () => {
      const controller = new AbortController();
      bootAbort.current = controller;
      try {
        const { stack: activeStack } = await resolveCurrentStack();
        if (!activeStack) throw new Error(NO_STACK);
        if (controller.signal.aborted) return;
        await openFreshTestWallet({
          stack: chooseFirstTestHub(activeStack, testHubId),
          signal: controller.signal,
          onStep: setBusyStep,
        });
        if (controller.signal.aborted) return;
        // Keep an outstanding approval link, including on reload after demo setup.
        const { hash } = window.location;
        navigate({ pathname: '/', hash: hash.startsWith('#xln-login?') ? hash : '' }, { replace: true });
      } catch (err) {
        if (err instanceof Error && err.message === 'BOOT_CANCELLED') {
          setBusyStep(null);
          return;
        }
        throw err;
      } finally {
        if (bootAbort.current === controller) bootAbort.current = null;
      }
    });
  };

  const createVault = (work: BrainvaultWork): void => {
    const { name, passphrase } = draft;
    void run(async () => {
      if (!(await towerAnswers())) return;
      setBusyStep('Creating your keys');
      deriveAbort.current = new AbortController();
      let lastProgressMs = -Infinity;
      let result;
      try {
        result = await deriveBrainvaultMnemonic(
          name,
          passphrase,
          work,
          p => {
            // Show the first shard immediately, then coalesce bursts from parallel workers.
            if (p.completed !== p.total && p.elapsedMs - lastProgressMs < 200) return;
            lastProgressMs = p.elapsedMs;
            setProgress(p);
          },
          deriveAbort.current.signal,
        );
      } catch (deriveError) {
        if (deriveError instanceof Error && deriveError.message === 'BRAINVAULT_ABORTED') {
          setBusyStep(null);
          setProgress(null);
          return;
        }
        throw deriveError;
      } finally {
        deriveAbort.current = null;
      }
      setProgress(null);
      const vaultId = runtimeIdForSeed(result.mnemonic).toLowerCase();
      const vaultOptions = {
        vaultId,
        vaultName: name,
        kind: 'brainvault' as const,
        brainvault: { shardCount: result.shardCount, multiplier: result.multiplier },
        selfLabel: name,
        onStep: (step: string) => setBusyStep(step),
      };
      const network = await networkFor(vaultId);
      const recovery = await recoveryFor(result.mnemonic);
      // Intentional owner UX: public addresses are protected globally by full BrainVault
      // shards, while this trusted device caches the wallet under Argon2id (64 MiB, t=3)
      // for fast daily unlock without tying sovereignty to centralized passkey providers.
      editDraft({ passphrase: '' });
      await bootHostedVault(result.mnemonic, {
        ...vaultOptions,
        ...(network.stack && recovery ? { ...network, recovery } : network),
        afterOpen: async isSessionOwned => {
          await savePasswordVault(vaultId, result.mnemonic, passphrase, isSessionOwned);
        },
      });
      rememberTower(vaultId);
      if (recovery) toast('Verified backup restored.');
      setBusyStep(null);
    });
  };

  const importPhrase = (): void => {
    void run(async () => {
      const seed = phrase.trim().toLowerCase().replace(/\s+/g, ' ');
      if (!isValidMnemonic(seed)) throw new Error('These words are not a valid recovery phrase. Check their spelling and order.');
      if (!(await towerAnswers())) return;
      const vaultId = runtimeIdForSeed(seed).toLowerCase();
      const vaultOptions = {
        vaultId,
        vaultName: 'Imported vault',
        kind: 'mnemonic' as const,
        selfLabel: 'Main',
        onStep: (step: string) => setBusyStep(step),
      };
      await networkFor(vaultId);
      const recovery = await recoveryFor(seed);
      setPhrase('');
      setPasswordEntry({
        id: vaultId,
        name: vaultOptions.vaultName,
        seed,
        open: async (unlocked, _stack, afterOpen) => {
          const network = await networkFor(vaultId);
          await bootHostedVault(unlocked, {
            ...vaultOptions,
            ...(network.stack && recovery ? { ...network, recovery } : network),
            ...(afterOpen ? { afterOpen } : {}),
          });
          rememberTower(vaultId);
        },
      });
      setBusyStep(null);
    });
  };

  const connectRemoteRuntime = (entityId?: string): void => {
    void run(async () => {
      setBusyStep('Connecting to runtime');
      await connectRemote(wsUrl.trim(), authKey.trim() || undefined);
      // Connecting is not opening a wallet: the app stays on this screen until
      // an entity is chosen, so a runtime that offers none has to say so.
      setBusyStep('Reading the entities it serves');
      const summaries = await requireAdapter().read<RuntimeAdapterEntitySummary[]>('entities');
      if (!summaries.length) throw new Error('That runtime serves no entity this key can open.');
      const chosen = entityId ? summaries.find(entry => entry.entityId === entityId) : summaries[0];
      if (summaries.length > 1 && !entityId) {
        setRemoteEntities(summaries);
        setBusyStep(null);
        return;
      }
      if (!chosen) throw new Error('That entity is no longer served by this runtime.');
      openRemoteEntity(wsUrl.trim(), chosen);
      setRemoteEntities(null);
      setBusyStep(null);
    });
  };

  const unlockVault = (vault: VaultMeta): void => {
    if (vault.kind === 'remote') {
      // A remote runtime holds the keys; asking this person for a seed phrase
      // they never had is the wrong question. Reopen the endpoint instead.
      if (vault.remote?.wsUrl) setWsUrl(vault.remote.wsUrl);
      setMode('remote');
      return;
    }
    if (hasPasswordVault(vault.id)) {
      setPasswordEntry({
        id: vault.id,
        name: vault.name,
        ...(vault.kind === 'brainvault' ? { secretName: 'Passphrase' as const } : {}),
        open: async (seed, currentStack) => {
          await bootHostedVault(seed, {
            runtimeId: vault.id,
            vaultId: vault.id,
            vaultName: vault.name,
            kind: vault.kind,
            selfLabel: vault.name,
            stack: currentStack,
            requireExistingLocalState: true,
            onStep: setBusyStep,
          });
          // Device authority is revoked only after boot proved this seed is the vault's identity.
          await useApp.getState().finishPasswordEnrollment(vault.id);
        },
      });
      return;
    }
    if (vault.kind === 'brainvault') {
      const level = vault.brainvault;
      setDraft({
        ...EMPTY_DRAFT,
        name: vault.name,
        ...(level ? { shards: String(level.shardCount), multiplier: String(level.multiplier) } : {}),
      });
      setMode('create');
      return;
    }
    if (vault.kind === 'test') {
      void run(async () => {
        if (!vault.deviceProtection)
          throw new Error('This device no longer has this test wallet key. Restore with its recovery phrase.');
        setBusyStep('Opening your test wallet');
        const secrets = await unprotectVaultSecrets(vault.id, vault.deviceProtection);
        if (!secrets) throw new Error('Test wallet key unavailable. Restore with its recovery phrase.');
        const { stack: activeStack } = await resolveCurrentStack();
        await bootHostedVault(secrets.seed, {
          runtimeId: vault.id,
          vaultId: vault.id,
          vaultName: vault.name,
          kind: 'test',
          selfLabel: vault.name,
          stack: activeStack,
          requireExistingLocalState: true,
          onStep: setBusyStep,
        });
      });
      return;
    }
    setMode('import');
  };

  useEffect(() => {
    if (autoResumedRef.current || mode !== 'landing' || busyStep || passwordEntry || stack === undefined || discoveryError)
      return;
    const saved = vaults.filter(vault => vault.kind !== 'sandbox');
    const selected = saved.find(vault => vault.id === activeVaultId);
    if (!selected) return;
    if (
      !shouldAutoResumeVault(selected, {
        manualGate: isManualGateRequested(),
        hasPassword: hasPasswordVault(selected.id),
        standby: isInactiveTabStandby(),
      })
    )
      return;
    autoResumedRef.current = true;
    unlockVault(selected);
  });

  // Restoring from a tower keeps backing up to the same one, so its address is asked once.
  const backupChoice = restoresFromTower ? null : (
    <BackupChoice enabled={backupEnabled} address={towerUrl} error={towerError} onToggle={setBackupEnabled} onAddress={editTowerUrl} />
  );
  const restoreChoice = (secret: 'words' | 'name, passphrase and level') => (
    <RestoreChoice
      enabled={restore}
      secret={secret}
      address={towerUrl}
      towerError={towerError}
      source={restoreSource}
      onToggle={setRestore}
      onAddress={editTowerUrl}
      onSource={setRestoreSource}
      onFile={setRestoreFile}
    />
  );

  if (mode === 'remote-import')
    return (
      <RemoteRuntimeImport
        source={importSource}
        onBack={() => setMode('landing')}
        onSelect={entry => {
          setWsUrl(entry.wsUrl);
          setAuthKey(entry.token);
          setMode('remote');
        }}
      />
    );

  // Continue may precede discovery; use this render's validated stack when opening,
  // never the value captured when the password screen was first selected.
  if (passwordEntry)
    return (
      <PasswordEntry
        {...passwordEntry}
        {...(passwordEntry.seed ? { persistPassword: 'after-open' as const } : {})}
        status={busyStep}
        onOpen={async (seed, afterOpen) => {
          const { stack: activeStack } = await resolveCurrentStack();
          try {
            await passwordEntry.open(seed, activeStack, afterOpen);
          } catch (openError) {
            if (openError instanceof Error && openError.message.startsWith('WALLET_OPEN_IN_OTHER_TAB')) {
              setPasswordEntry(null);
              setBusyStep(null);
              setError(openError.message);
            }
            throw openError;
          }
        }}
        onBack={() => {
          setPasswordEntry(null);
          setBusyStep(null);
        }}
      />
    );

  if (busyStep) {
    const leftMs =
      progress && progress.completed > 0
        ? (progress.elapsedMs / progress.completed) * (progress.total - progress.completed)
        : null;
    return (
      <div className="gate" data-testid="gate-busy">
        <div className="gate-sheet">
          <div className="gate-busy fade-in">
            <p className="caps">{busyStep}</p>
            <div
              className={progress ? 'gate-progress' : 'gate-progress gate-progress-indeterminate'}
              role="progressbar"
              aria-label={busyStep}
              aria-valuenow={progress?.completed}
              aria-valuemax={progress?.total}
            >
              <span style={progress ? { width: Math.round((progress.completed / Math.max(1, progress.total)) * 100) + '%' } : undefined} />
            </div>
            {leftMs && leftMs > 0 ? <p className="faint">About {formatWait(leftMs)} left</p> : null}
            {!isPairing && !isCheckingLocal && <button
              type="button"
              className="gate-link"
              onClick={() => {
                if (deriveAbort.current) {
                  deriveAbort.current.abort();
                  return;
                }
                bootAbort.current?.abort();
                setBusyStep(null);
                setError('Cancelled. You can retry or switch wallets.');
              }}
            >
              Cancel
            </button>}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="gate">
      <div className="gate-sheet">
        {location.hash.startsWith('#xln-login?') && (
          <div role="status" className="note">
            Unlock your wallet to review a login request.{' '}
            <button
              type="button"
              className="btn quiet sm"
              onClick={() => navigate({ pathname: location.pathname, search: location.search }, { replace: true })}
            >
              Cancel login
            </button>
          </div>
        )}
        {!isPairing && (discoveryError ? (
          <div data-testid="gate-stack" data-state="error">
            <DiscoveryError
              error={discoveryError}
              onRetry={() => {
                setError(null);
                setRetry({ restart: failure?.restart });
              }}
              restart={Boolean(failure?.restart)}
            />
          </div>
        ) : (
          <p
            className={`gate-stack state ${stack ? 'st-settled' : stack === undefined ? 'st-pending' : 'st-dispute'}`}
            data-testid="gate-stack"
            data-state={stack === undefined ? 'probing' : stack ? 'online' : 'offline'}
          >
            {stack === undefined
              ? 'Looking for a network at this address…'
              : stack
                ? `${stack.jurisdiction.name} · Connected`
                : 'No xln network at this address. Open the wallet from a running stack.'}
          </p>
        ))}

        {error && error !== discoveryError ? (
          <div className="gate-error" role="alert">
            <ErrorText message={error} />
          </div>
        ) : null}

        {!failure?.restart && mode === 'landing' && (
          <GateWelcome onMode={switchMode} onUnlock={unlockVault} onLearn={learn} testNetwork={testNetwork}
            testHubs={stack ? firstTestHubs(stack) : []} testHubId={testHubId} onTestHub={setTestHubId} />
        )}

        {!failure?.restart && mode === 'create' && (
          <CreateWallet
            draft={draft}
            onDraft={editDraft}
            defaultShards={testNetwork ? TEST_NETWORK_SHARDS : DEFAULT_BRAINVAULT_SHARDS}
            restoring={restore}
            onSubmit={createVault}
            onBack={() => switchMode('landing')}
          >
            {backupChoice}
            {restoreChoice('name, passphrase and level')}
          </CreateWallet>
        )}

        {mode === 'import' && (
          <form
            className="gate-form fade-in"
            onSubmit={event => {
              event.preventDefault();
              importPhrase();
            }}
          >
            <label className="field">
              <span className="field-label">Recovery phrase</span>
              <textarea
                className="input boxed"
                rows={3}
                value={phrase}
                onChange={e => setPhrase(e.target.value)}
                placeholder="words separated by spaces"
                autoFocus
              />
            </label>
            {restoreChoice('words')}
            {backupChoice}
            <div className="gate-form-actions">
              <button type="button" className="btn quiet" onClick={() => switchMode('landing')}>
                Back
              </button>
              <button type="submit" className="btn" disabled={phrase.trim().split(/\s+/).length < 12}>
                {restore ? 'Restore wallet' : 'Restore keys'}
              </button>
            </div>
          </form>
        )}

        {(mode === 'remote' || isPairing) && remoteEntities && (
          <div className="gate-cards fade-in">
            <p className="muted">That runtime serves more than one entity. Pick the one to open.</p>
            {remoteEntities.map(entry => (
              <button
                key={entry.entityId}
                type="button"
                className="gate-card"
                onClick={() => {
                  if (!isPairing) {
                    connectRemoteRuntime(entry.entityId);
                    return;
                  }
                  const adapter = pairedAdapter.current;
                  if (adapter && adapter === getAdapter() && adapter.status === 'connected' && adapter.authLevel === 'admin') {
                    openRemoteEntity(wsUrl, entry);
                    return;
                  }
                  setRemoteEntities(null);
                  setError('The local node disconnected. Open the wallet again with xlnfinance.');
                }}
              >
                <span className="gate-card-icon">
                  <Icon name="bank" size={18} />
                </span>
                <span>
                  <span className="gate-card-title">{entry.label || entry.entityId.slice(0, 10)}</span>
                  <span className="gate-card-sub muted mono">{entry.entityId.slice(0, 18)}…</span>
                </span>
                <Icon name="chevronRight" size={16} />
              </button>
            ))}
            {!isPairing && <button type="button" className="btn quiet" onClick={() => setRemoteEntities(null)}>
              Back
            </button>}
          </div>
        )}

        {isPairing && (
          (remoteEntities || !isLocalWalletOrigin(new URL(window.location.href))) && (
            <button type="button" className="btn quiet" onClick={() => {
              if (pairedAdapter.current && pairedAdapter.current === getAdapter()) disconnectAdapter();
              pairedAdapter.current = null;
              setRemoteEntities(null);
              if (isLocalWalletOrigin(new URL(window.location.href))) {
                setError('Open the wallet again with xlnfinance to connect to this node.');
              } else {
                autoResumedRef.current = true;
                switchMode('landing');
              }
            }}>
              Back
            </button>
          )
        )}

        {mode === 'remote' && !remoteEntities && (
          <form
            className="gate-form fade-in"
            onSubmit={event => {
              event.preventDefault();
              connectRemoteRuntime();
            }}
          >
            <p className="note">
              Connect only to a runtime you trust. This key authorizes access to the displayed endpoint; opening a link
              does not connect it.
            </p>
            <label className="field">
              <span className="field-label">Runtime endpoint</span>
              <input className="input mono" value={wsUrl} onChange={e => setWsUrl(e.target.value)} autoFocus />
            </label>
            <label className="field">
              <span className="field-label">Access key · optional</span>
              <input
                className="input mono"
                type="password"
                value={authKey}
                onChange={e => setAuthKey(e.target.value)}
              />
            </label>
            <div className="gate-form-actions">
              <button type="button" className="btn quiet" onClick={() => setMode('landing')}>
                Back
              </button>
              <button type="submit" className="btn" disabled={!wsUrl.trim()}>
                Connect
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
