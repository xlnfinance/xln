import { validateInputs } from '../../../brainvault/src/core/index';
import { RemoteRuntimeImport } from '../components/RemoteRuntimeImport';
import {
  parseRemoteRuntimeLink,
  parseRemoteRuntimeImportLink,
  stripRemoteRuntimeLink,
} from '../../../frontend/src/lib/utils/runtime/remoteRuntimeLink';
import { unprotectVaultSecrets } from '../../../frontend/src/lib/security/vaultProtection';
import { isInactiveTabStandby } from '../../../frontend/src/lib/utils/control/activeTabLock';
import { assertDemoNetwork } from '../../../frontend/src/lib/config/demo-accounts';
import { useLocation, useNavigate } from 'react-router-dom';
import { explainWalletError } from '@xln/frontend/lib/utils/ui/walletError';
import { PasswordEntry } from '../components/PasswordEntry';
import { hasPasswordVault, savePasswordVault } from '../../../frontend/src/lib/security/passwordVault';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../components/Icons';
import { Logo } from '../components/Logo';
import { GateWelcome } from '../components/GateWelcome';
import { RestoreChoice } from '../components/RestoreChoice';
import { discoverFileRestore, discoverTowerRestore } from '../runtime/restore';
import { defaultTowerUrl, normalizeTowerUrl, saveRecovery } from '../runtime/recovery';
import { useApp } from '../runtime/store';
import {
  bootHostedVault,
  detectStack,
  isManualGateRequested,
  openFreshTestWallet,
  shouldAutoResumeVault,
  type Stack,
} from '../runtime/hosted';
import { warmXLN } from '../runtime/xln-loader';
import { settleStackDiscovery } from '../runtime/stack-discovery';
import {
  isDeployVersionMismatchError,
  RESET_CONFIRMATION_PHRASE,
  resetLocalRuntimeStorage,
} from '../runtime/retired-testnet-reset';
import {
  DEFAULT_BRAINVAULT_SHARDS,
  WORK_PRESETS,
  customWork,
  deriveBrainvaultMnemonic,
  type BrainvaultProgress,
  type BrainvaultWork,
} from '../runtime/brainvault';
import { isValidMnemonic, runtimeIdForSeed } from '../runtime/keys';
import { connectRemote, requireAdapter } from '../runtime/adapter';
import type { RuntimeAdapterEntitySummary } from '@xln/core/node/api/public/runtime-module';

type GateMode = 'landing' | 'create' | 'import' | 'remote' | 'remote-import';

export function Gate() {
  const navigate = useNavigate();
  const location = useLocation();
  const [mode, setMode] = useState<GateMode>('landing');
  const [passwordEntry, setPasswordEntry] = useState<{
    id: string;
    name: string;
    seed?: string;
    open: (seed: string, stack: Stack | null, afterOpen?: (isSessionOwned: () => boolean) => Promise<void>) => Promise<void>;
  } | null>(null);

  /** The xln stack serving this page (local orchestrator or xln.finance); null on a static host. */
  const [stack, setStack] = useState<Stack | null | undefined>(undefined);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [discoveryAttempt, setDiscoveryAttempt] = useState(0);
  const [resetArmed, setResetArmed] = useState(false);
  const [resetInput, setResetInput] = useState('');
  const [resettingStorage, setResettingStorage] = useState(false);
  const discoveryPromiseRef = useRef<Promise<{ stack: Stack | null; error: string | null }> | null>(null);
  useEffect(() => {
    let alive = true;
    setStack(undefined);
    setDiscoveryError(null);
    // Warm runtime.js immediately in parallel with discovery (versioned by stored deployVersion).
    warmXLN();
    const pending = settleStackDiscovery(detectStack());
    discoveryPromiseRef.current = pending;
    void pending.then(result => {
      if (!alive) return;
      setStack(result.stack);
      setDiscoveryError(result.error);
    });
    return () => {
      alive = false;
    };
  }, [discoveryAttempt]);

  const switchMode = (next: GateMode): void => {
    setError(null);
    setMode(next);
  };

  const resolveCurrentStack = async (): Promise<Stack | null> => {
    if (stack !== undefined) return stack;
    if (!discoveryPromiseRef.current) return null;
    setBusyStep('Connecting to xln network');
    const result = await discoveryPromiseRef.current;
    if (result.error) throw new Error(result.error);
    return result.stack;
  };
  const [busyStep, setBusyStep] = useState<string | null>(null);
  const [progress, setProgress] = useState<BrainvaultProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const toast = useApp(s => s.toast);
  const vaults = useApp(s => s.vaults);
  const activeVaultId = useApp(s => s.activeVaultId);
  const autoResumedRef = useRef(false);

  const [name, setName] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [presetShards, setPresetShards] = useState<number>(DEFAULT_BRAINVAULT_SHARDS);
  const [customShards, setCustomShards] = useState('');
  const [multiplierInput, setMultiplierInput] = useState('1');
  const [phrase, setPhrase] = useState('');
  const [restore, setRestore] = useState(false);
  const [restoreSource, setRestoreSource] = useState<'tower' | 'file'>('tower');
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const [towerUrl, setTowerUrl] = useState(defaultTowerUrl);
  const [backupEnabled, setBackupEnabled] = useState(() => Boolean(defaultTowerUrl()));
  const [wsUrl, setWsUrl] = useState('wss://xln.finance/ws');
  const [authKey, setAuthKey] = useState('');
  const [importSource, setImportSource] = useState('');
  const [remoteEntities, setRemoteEntities] = useState<RuntimeAdapterEntitySummary[] | null>(null);
  const deriveAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    const url = new URL(window.location.href);
    try {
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
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      const clean = stripRemoteRuntimeLink(url);
      if (clean.href !== url.href) window.history.replaceState(window.history.state, '', clean);
    }
  }, []);

  const work: BrainvaultWork | null = useMemo(() => {
    const mult = Number(multiplierInput.trim() || '1');
    if (!Number.isSafeInteger(mult) || mult < 1 || mult > 7) return null;
    const custom = customShards.trim();
    if (custom) {
      try {
        return customWork(Number(custom), mult);
      } catch {
        return null;
      }
    }
    const preset = WORK_PRESETS.find(p => p.shardCount === presetShards);
    return preset ? { ...preset, multiplier: mult } : null;
  }, [presetShards, customShards, multiplierInput]);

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
  const rememberTower = (vaultId: string): void => {
    if ((restore && restoreSource === 'tower') || backupEnabled)
      saveRecovery(vaultId, { mode: 'tower', towers: [normalizeTowerUrl(towerUrl)] });
  };

  const NO_STACK =
    'No xln network answers at this address. Open the wallet from a running stack (bun run dev, or xln.finance/ui).';

  const testNetwork = useMemo(() => {
    if (!stack) return false;
    try {
      assertDemoNetwork(stack.jurisdictions.map(chain => chain.chainId));
      return true;
    } catch {
      return false;
    } // Capability check; bootstrap validates again before opening keys.
  }, [stack]);

  const learn = (): void => {
    void run(async () => {
      const activeStack = await resolveCurrentStack();
      await openFreshTestWallet({ stack: activeStack, onStep: setBusyStep });
      // Keep an outstanding approval link, including on reload after demo setup.
      const { hash } = window.location;
      navigate({ pathname: '/', hash: hash.startsWith('#xln-login?') ? hash : '' }, { replace: true });
    });
  };

  const createVault = (): void => {
    if (!work) return;
    void run(async () => {
      if (backupEnabled || (restore && restoreSource === 'tower')) normalizeTowerUrl(towerUrl);
      setBusyStep('Deriving your vault');
      deriveAbort.current = new AbortController();
      let result;
      try {
        result = await deriveBrainvaultMnemonic(
          name,
          passphrase,
          work,
          p => setProgress(p),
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
        selfLabel: name,
        onStep: (step: string) => setBusyStep(step),
      };
      const activeStack = await resolveCurrentStack();
      if (!activeStack) throw new Error(NO_STACK);
      const recovery = await recoveryFor(result.mnemonic);
      // Intentional owner UX: public addresses are protected globally by full BrainVault
      // shards, while this trusted device caches the wallet under Argon2id (64 MiB, t=3)
      // for fast daily unlock without tying sovereignty to centralized passkey providers.
      const secret = passphrase;
      setPassphrase('');
      await bootHostedVault(result.mnemonic, {
        ...vaultOptions,
        stack: activeStack,
        ...(recovery ? { recovery } : {}),
        afterOpen: async isSessionOwned => {
          await savePasswordVault(vaultId, result.mnemonic, secret, isSessionOwned);
        },
      });
      rememberTower(vaultId);
      toast(recovery ? 'Verified backup restored.' : 'Wallet opened.');
      setBusyStep(null);
    });
  };

  const importPhrase = (): void => {
    void run(async () => {
      if (backupEnabled || (restore && restoreSource === 'tower')) normalizeTowerUrl(towerUrl);
      const seed = phrase.trim().toLowerCase().replace(/\s+/g, ' ');
      if (!isValidMnemonic(seed)) throw new Error('That is not a valid BIP39 phrase');
      const vaultId = runtimeIdForSeed(seed).toLowerCase();
      const vaultOptions = {
        vaultId,
        vaultName: 'Imported vault',
        kind: 'mnemonic' as const,
        selfLabel: 'Main',
        onStep: (step: string) => setBusyStep(step),
      };
      const activeStack = await resolveCurrentStack();
      if (!activeStack) throw new Error(NO_STACK);
      const recovery = await recoveryFor(seed);
      setPhrase('');
      setPasswordEntry({
        id: vaultId,
        name: vaultOptions.vaultName,
        seed,
        open: async (unlocked, currentStack, afterOpen) => {
          if (!currentStack) throw new Error(NO_STACK);
          await bootHostedVault(unlocked, {
            ...vaultOptions,
            stack: currentStack,
            ...(recovery ? { recovery } : {}),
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
      const app = useApp.getState();
      app.setActiveEntityId(chosen.entityId);
      const vaultId = `remote:${wsUrl.trim()}:${chosen.entityId}`;
      if (!app.vaults.some(entry => entry.id === vaultId)) {
        app.addVault({
          id: vaultId,
          name: chosen.label || 'Remote runtime',
          kind: 'remote',
          createdAt: Date.now(),
          remote: { wsUrl: wsUrl.trim() },
        });
      }
      app.setActiveVault(vaultId);
      setRemoteEntities(null);
      setBusyStep(null);
    });
  };

  const unlockVault = (vault: import('../runtime/store').VaultMeta): void => {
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
      setName(vault.name);
      setMode('create');
      return;
    }
    if (vault.kind === 'test') {
      void run(async () => {
        if (discoveryError) throw new Error(discoveryError);
        if (!vault.deviceProtection)
          throw new Error('This device no longer has this test wallet key. Restore with its recovery phrase.');
        setBusyStep('Opening your test wallet');
        const secrets = await unprotectVaultSecrets(vault.id, vault.deviceProtection);
        if (!secrets) throw new Error('Test wallet key unavailable. Restore with its recovery phrase.');
        const activeStack = await resolveCurrentStack();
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
    const selected = saved.find(vault => vault.id === activeVaultId) ?? saved[0];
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
          const activeStack = stack !== undefined ? stack : await resolveCurrentStack();
          if (discoveryError && !activeStack) throw new Error(discoveryError);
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
    const etaSeconds =
      progress && progress.completed > 0
        ? Math.max(
            0,
            Math.round(((progress.elapsedMs / progress.completed) * (progress.total - progress.completed)) / 1000),
          )
        : null;
    return (
      <div className="gate" data-testid="gate-busy">
        <div className="gate-sheet">
          <GateMark />
          <div className="gate-busy fade-in">
            <p className="caps">{busyStep}</p>
            {progress ? (
              <>
                <div className="gate-progress">
                  <span style={{ width: `${Math.round((progress.completed / Math.max(1, progress.total)) * 100)}%` }} />
                </div>
                <p className="faint" style={{ fontSize: 12 }}>
                  Shard {progress.completed.toLocaleString('en-US')} of {progress.total.toLocaleString('en-US')} ·{' '}
                  {(progress.elapsedMs / 1000).toFixed(0)}s elapsed
                  {etaSeconds !== null
                    ? ` · ~${etaSeconds >= 90 ? `${Math.round(etaSeconds / 60)} min` : `${etaSeconds}s`} left`
                    : ''}
                </p>
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => {
                    deriveAbort.current?.abort();
                  }}
                >
                  Cancel
                </button>
              </>
            ) : (
              <>
                <div className="gate-progress gate-progress-indeterminate">
                  <span />
                </div>
                <button
                  type="button"
                  className="btn ghost sm"
                  style={{ marginTop: 12 }}
                  onClick={() => {
                    setBusyStep(null);
                    setError('Cancelled. You can retry or switch wallets.');
                  }}
                >
                  Cancel
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="gate">
      <div className="gate-sheet">
        <GateMark />
        <h1 className="gate-title">xln</h1>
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
        <p
          className={`gate-stack state ${stack ? 'st-settled' : stack === undefined ? 'st-pending' : 'st-dispute'}`}
          data-testid="gate-stack"
          data-state={discoveryError ? 'error' : stack === undefined ? 'probing' : stack ? 'online' : 'offline'}
        >
          {discoveryError
            ? 'Network discovery failed.'
            : stack === undefined
              ? 'Looking for a network at this address…'
              : stack
                ? `${stack.jurisdiction.name} · Connected`
                : 'No xln network at this address. Open the wallet from a running stack.'}
        </p>

        {discoveryError ? (
          <div className="gate-error" role="alert">
            <p style={{ overflowWrap: 'anywhere' }}>{discoveryError}</p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn" onClick={() => { setResetArmed(false); setResetInput(''); setDiscoveryAttempt(attempt => attempt + 1); }}>
                Retry
              </button>
              {isDeployVersionMismatchError(discoveryError) && !resetArmed ? (
                <button type="button" className="btn quiet" data-testid="gate-reset-arm" onClick={() => { setResetInput(''); setResetArmed(true); }}>
                  Reset local data
                </button>
              ) : null}
            </div>
            {isDeployVersionMismatchError(discoveryError) && resetArmed ? (
              <div style={{ marginTop: 10, display: 'grid', gap: 8 }} data-testid="gate-reset-confirm-box">
                <p className="note" style={{ margin: 0 }}>
                  Deletes local runtime state, signed account frames, and dispute evidence on this device (saved vault entries remain). Export a backup or confirm watchtower coverage before resetting any real-funds deployment. Type <code>{RESET_CONFIRMATION_PHRASE}</code> to confirm.
                </p>
                <input
                  type="text"
                  className="input mono"
                  value={resetInput}
                  onChange={event => setResetInput(event.target.value)}
                  placeholder={RESET_CONFIRMATION_PHRASE}
                  aria-label="Type DELETE XLN DATA to confirm reset"
                  data-testid="gate-reset-input"
                />
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn danger"
                    data-testid="gate-reset-confirm"
                    disabled={resettingStorage || resetInput.trim() !== RESET_CONFIRMATION_PHRASE}
                    onClick={() => {
                      setResettingStorage(true);
                      void resetLocalRuntimeStorage({ confirmPhrase: resetInput.trim() })
                        .then(() => {
                          setResetArmed(false);
                          setResetInput('');
                          setDiscoveryAttempt(attempt => attempt + 1);
                        })
                        .catch(cause => setDiscoveryError(cause instanceof Error ? cause.message : String(cause)))
                        .finally(() => setResettingStorage(false));
                    }}
                  >
                    {resettingStorage ? 'Resetting…' : 'Confirm reset'}
                  </button>
                  <button type="button" className="btn quiet" data-testid="gate-reset-cancel" disabled={resettingStorage} onClick={() => { setResetArmed(false); setResetInput(''); }}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {error ? (
          <p className="gate-error" role="alert">
            {explainWalletError(error)}
          </p>
        ) : null}

        {mode === 'landing' && (
          <GateWelcome onMode={switchMode} onUnlock={unlockVault} onLearn={learn} testNetwork={testNetwork} />
        )}

        {mode === 'create' && (
          <form
            className="gate-form fade-in"
            onSubmit={event => {
              event.preventDefault();
              createVault();
            }}
          >
            <label className="field">
              <span className="field-label">Vault name</span>
              <input
                className="input"
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder="alice"
                autoFocus
              />
            </label>
            <label className="field">
              <span className="field-label">Passphrase</span>
              <input
                className="input"
                type="password"
                value={passphrase}
                onChange={e => setPassphrase(e.target.value)}
                placeholder="Long and memorable"
                aria-describedby="brainvault-passphrase-help"
              />
            </label>
            <p id="brainvault-passphrase-help" className="note">
              Use a long, unique passphrase for a new wallet. To recover an existing wallet, enter its exact original
              passphrase.
            </p>
            <div className="field">
              <span className="field-label">Security work (shards)</span>
              <div className="gate-factors">
                {WORK_PRESETS.map(preset => {
                  const active = !customShards.trim() && preset.shardCount === presetShards;
                  return (
                    <button
                      key={preset.shardCount}
                      type="button"
                      className={`gate-factor${active ? ' active' : ''}`}
                      onClick={() => {
                        setPresetShards(preset.shardCount);
                        setCustomShards('');
                      }}
                    >
                      <span className="gate-factor-tier">{preset.tier}</span>
                      <span className="gate-factor-shards">
                        {preset.shardCount.toLocaleString('en-US')} {preset.shardCount === 1 ? 'shard' : 'shards'}
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="field-row">
                <input
                  className="input num"
                  style={{ maxWidth: 180 }}
                  placeholder="custom shards · 1+"
                  inputMode="numeric"
                  value={customShards}
                  onChange={e => setCustomShards(e.target.value.replace(/[^\d]/g, ''))}
                />
                <input
                  className="input num"
                  style={{ maxWidth: 110 }}
                  placeholder="multiplier 1"
                  aria-label="Memory multiplier"
                  inputMode="numeric"
                  value={multiplierInput}
                  onChange={e => setMultiplierInput(e.target.value.replace(/[^\d]/g, ''))}
                />
                <span className="faint" style={{ fontSize: 12 }}>
                  {work
                    ? `${work.tier} · ${work.shardCount.toLocaleString('en-US')} ${work.shardCount === 1 ? 'shard' : 'shards'} · ${((work.multiplier ?? 1) * 256).toLocaleString('en-US')} MiB/shard`
                    : 'Enter 1+ shards and multiplier 1–7'}
                </span>
              </div>
              {work?.doNotFund ? (
                <span className="note" role="status">
                  DO NOT FUND: {work.shardCount.toLocaleString('en-US')} {work.shardCount === 1 ? 'shard is' : 'shards are'} unsafe for real funds. Use Standard (10,000 shards) or higher.
                </span>
              ) : null}
              <span className="note">
                Each shard is one unit of Argon2id memory-hard work. The exact same name, passphrase, shard count, and
                multiplier reopen this vault on any device. No password copy is saved in browser storage; enable a
                hardware passkey in Settings for fast local unlock.
              </span>
            </div>
            <details className="disclosure">
              <summary>Backup and dispute protection · {backupEnabled ? 'encrypted backups' : 'local only'}</summary>
              <label className="field">
                <span>
                  <input
                    type="checkbox"
                    checked={backupEnabled}
                    onChange={event => setBackupEnabled(event.target.checked)}
                  />{' '}
                  Automatically back up this wallet
                </span>
              </label>
              {backupEnabled && (
                <label className="field">
                  <span className="field-label">Backup tower</span>
                  <input
                    className="input"
                    value={towerUrl}
                    onChange={event => setTowerUrl(event.target.value)}
                    placeholder="https://tower.example.com"
                  />
                </label>
              )}
              <p className="note">
                Backups are encrypted before leaving your device and update while the wallet is open. Your exact name,
                passphrase and work factor recover the keys; the backup recovers the latest signed wallet state. Older
                activity remains on the original device.
              </p>
              <p className="note">
                Dispute protection is offered on the home screen after your first account is signed. Check the tower’s
                response status; storing a backup does not mean it will answer disputes.
              </p>
              {!defaultTowerUrl() && (
                <p className="note">
                  This local testnet has no default tower. Add a running local service to enable backups.
                </p>
              )}
            </details>
            <RestoreChoice
              enabled={restore}
              address={towerUrl}
              onToggle={setRestore}
              onAddress={setTowerUrl}
              source={restoreSource}
              onSource={setRestoreSource}
              onFile={setRestoreFile}
            />
            <div className="gate-form-actions">
              <button type="button" className="btn quiet" onClick={() => setMode('landing')}>
                Back
              </button>
              <button
                type="submit"
                className="btn"
                disabled={!work || !validateInputs(name, passphrase, work.factor).valid}
              >
                {restore ? 'Derive and restore' : 'Derive vault'}
              </button>
            </div>
          </form>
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
            <RestoreChoice
              enabled={restore}
              address={towerUrl}
              onToggle={setRestore}
              onAddress={setTowerUrl}
              source={restoreSource}
              onSource={setRestoreSource}
              onFile={setRestoreFile}
            />
            <div className="gate-form-actions">
              <button type="button" className="btn quiet" onClick={() => setMode('landing')}>
                Back
              </button>
              <button type="submit" className="btn" disabled={phrase.trim().split(/\s+/).length < 12}>
                {restore ? 'Restore wallet' : 'Unlock'}
              </button>
            </div>
          </form>
        )}

        {mode === 'remote' && remoteEntities && (
          <div className="gate-cards fade-in">
            <p className="muted">That runtime serves more than one entity. Pick the one to open.</p>
            {remoteEntities.map(entry => (
              <button
                key={entry.entityId}
                type="button"
                className="gate-card"
                onClick={() => connectRemoteRuntime(entry.entityId)}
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
            <button type="button" className="btn quiet" onClick={() => setRemoteEntities(null)}>
              Back
            </button>
          </div>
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

function GateMark() {
  return (
    <div className="rail-mark gate-mark" aria-hidden>
      <Logo size={26} />
    </div>
  );
}
