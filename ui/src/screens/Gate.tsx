import { RemoteRuntimeImport } from '../components/RemoteRuntimeImport';
import {
  parseRemoteRuntimeLink,
  parseRemoteRuntimeImportLink,
  stripRemoteRuntimeLink,
} from '../../../frontend/src/lib/utils/runtime/remoteRuntimeLink';
import { deleteVaultDeviceKey, protectVaultSecrets, unprotectVaultSecrets } from '../../../frontend/src/lib/security/vaultProtection';
import { isInactiveTabStandby } from '../../../frontend/src/lib/utils/control/activeTabLock';
import { isDemoNetwork, newRecoveryPhrase } from '../../../frontend/src/lib/config/demo-accounts';
import { isRecord } from '@xln/core/support/boundary-guards';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { BackupChoice } from '../components/gate/BackupChoice';
import { CopyChoice, type CopyAnswer, type CopyQuestion } from '../components/gate/CopyChoice';
import { CreateWallet, EMPTY_DRAFT, type WalletDraft } from '../components/gate/CreateWallet';
import type { TestnetRestart } from '../runtime/retired-testnet-reset';
import { DiscoveryError } from '../components/gate/DiscoveryError';
import { NewPhrase } from '../components/gate/NewPhrase';
import { OwnWords } from '../components/gate/OwnWords';
import { Logo } from '../components/Logo';
import { OpenFailure } from '../components/gate/OpenFailure';
import { WalletSetup } from '../components/gate/WalletSetup';
import { PasswordEntry } from '../components/PasswordEntry';
import { commitEncryptedPasswordVault, encryptPasswordVault, hasPasswordVault } from '../../../frontend/src/lib/security/passwordVault';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../components/Icons';
import { GateWelcome } from '../components/GateWelcome';
import { RestoreChoice } from '../components/RestoreChoice';
import { compareWithCopy } from '@xln/core/node/storage/recovery/bundle/compare';
import { askTower, discoverFileRestore, discoverTowerRestore, type RuntimeRecoveryCandidate } from '../runtime/restore';
import { hasLocalWalletData } from '../runtime/local-wallet-data';
import { copyBeforeReset } from '../runtime/recovery-failure';
import { activeTowers, defaultTowerUrl, fromEndedTestnet, normalizeTowerUrl, saveRecovery, towerHealth } from '../runtime/recovery';
import { isPersistedUiLocked, useApp, type VaultMeta } from '../runtime/store';
import {
  bootHostedVault,
  detectStack,
  isManualGateRequested,
  nextDemoRuntimeName,
  openFreshTestWallet,
  shouldAutoResumeVault,
  type Stack,
} from '../runtime/hosted';
import { warmXLN } from '../runtime/xln-loader';
import { withPerfWatchdog } from '../runtime/perf-watchdog';
import { openAtHome } from './invoice-checkout';
import { settleStackDiscovery } from '../runtime/stack-discovery';
import { startsEmpty, suggestedCollateral, type CollateralChoice, type SetupAnswers, type WalletSetup as Setup } from '../runtime/wallet-setup';
import { writeSavedCollateralPolicy } from '@xln/frontend/lib/utils/onboarding/onboardingPreferences';
import {
  DEFAULT_BRAINVAULT_SHARDS,
  TEST_NETWORK_SHARDS,
  deriveBrainvaultMnemonic,
  formatWait,
  type BrainvaultProgress,
  type BrainvaultWork,
} from '../runtime/brainvault';
import { walletErrorParts } from '@xln/frontend/lib/utils/ui/walletError';
import { isValidMnemonic, primaryEntityIdForSeed, runtimeIdForSeed } from '../runtime/keys';
import { useI18n } from '../i18n/useI18n';
import { connectRemote, disconnectAdapter, getAdapter } from '../runtime/adapter';
import { ownedRemoteEntities } from '../runtime/entities';
import { OPEN_AGAIN, consumeLocalPairingLink, hasLocalPairingDaemon, hasLocalPairingLink, isLocalWalletOrigin, readLaunchStage, stripLocalPairingLink } from '../runtime/local-pairing';
import type { RuntimeAdapterEntitySummary } from '@xln/core/node/api/public/runtime-module';
import { OpenInExtension } from '../components/OpenInExtension';
import { BrowserSafety } from '../components/NetworkMenu';
import { applyNodeSetup, deriveNodeOwner, onNodeNetwork, readNodeOwner } from '../runtime/node-owner';

type GateMode = 'landing' | 'create' | 'import' | 'remote' | 'remote-import' | 'checking-local' | 'paired';
/** A form that is open is one step of the browser's history, so Back closes the form and does not leave the wallet. */
type GateStep = 'create' | 'import' | 'remote' | 'setup';
const isStep = (value: unknown): value is GateStep =>
  value === 'create' || value === 'import' || value === 'remote' || value === 'setup';
const stepOf = (state: unknown): GateStep | null => (isRecord(state) && isStep(state['gate']) ? state['gate'] : null);

/** After a reload: the same form, unless this browser has a wallet to go on with. A setup belonged to work that has ended. */
const startMode = (state: unknown): GateMode => {
  const step = stepOf(state);
  // New words live only in the memory of the page, so after a reload there is nothing to show on their step.
  return step && step !== 'setup' && step !== 'create' && !useApp.getState().activeVaultId ? step : 'landing';
};

/** A wallet without state on this network: a new one, or a saved one after a testnet reset. Each is asked the same questions first. */
type EmptyWallet =
  | { kind: 'test' }
  | { kind: 'create'; work: BrainvaultWork }
  | {
      kind: 'derived-brainvault';
      seed: string;
      vaultId: string;
      entityId: string;
      vaultName: string;
      passphrase: string;
      brainvault: { shardCount: number; multiplier: number };
      pqRoot: Uint8Array | null;
      backupCheckedNote?: string | undefined;
      checkedTowerUrl?: string | undefined;
    }
  | {
      kind: 'import';
      seed: string;
      entityId?: string | undefined;
      backupCheckedNote?: string | undefined;
      checkedTowerUrl?: string | undefined;
    }
  | { kind: 'saved'; vault: VaultMeta }
  /** On an own node, which makes and keeps the keys. No work: they were made in the console already. */
  | { kind: 'node'; wsUrl: string; work: BrainvaultWork | null };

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

/**
 * Isolate each boot attempt's PQ root so unmounting Gate mid-boot never zeros the copy
 * about to be stored, and retryable failures never poison setup.wallet.pqRoot.
 */
export async function runWithIsolatedPqRoot(
  sourcePqRoot: Uint8Array | null,
  isSetupBound: boolean,
  runAttempt: (attemptPqRoot: Uint8Array | null, markCommitted: () => void) => Promise<void>,
): Promise<void> {
  const attemptPqRoot = sourcePqRoot ? new Uint8Array(sourcePqRoot) : null;
  let committed = false;
  try {
    await runAttempt(attemptPqRoot, () => { committed = true; });
  } finally {
    attemptPqRoot?.fill(0);
    if (committed || !isSetupBound) sourcePqRoot?.fill(0);
  }
}

export function Gate() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const navigationType = useNavigationType();
  const [mode, setMode] = useState<GateMode>(() => {
    const url = new URL(window.location.href);
    if (hasLocalPairingLink(url)) return 'paired';
    return isLocalWalletOrigin(url) ? 'checking-local' : startMode(location.state);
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
  const [failure, setFailure] = useState<Awaited<ReturnType<typeof settleStackDiscovery>> | null>(null);
  const discoveryError = failure?.error;
  const networkChanged = Boolean(discoveryError?.startsWith('DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY:'));
  const [retry, setRetry] = useState<{ restart: TestnetRestart | undefined } | null>(null);
  const discoveryRef = useRef<{ startedAt: number; result: ReturnType<typeof settleStackDiscovery> } | null>(null);
  const discover = (restart?: TestnetRestart): ReturnType<typeof settleStackDiscovery> => {
    const result = settleStackDiscovery(detectStack(undefined, restart)).then(found => {
      if (!found.stack?.preflight?.resetPerformed) return found;
      // This page still shows the settings and wallets of the cleared network. Nothing goes on before it is loaded again.
      window.location.reload();
      return new Promise<never>(() => {});
    });
    discoveryRef.current = { startedAt: Date.now(), result };
    return result;
  };
  useEffect(() => {
    void import('./Home').catch(error => console.warn('[gate] home preload failed', error));
  }, []);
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
      setStack(result.stack);
      if (result.error) setFailure(result);
    });
    return () => {
      alive = false;
    };
  }, [isPairing, isCheckingLocal, retry]);

  const switchMode = (next: GateMode): void => {
    setError(null);
    setRemoteChoice(null);
    setNewWords('');
    if (next === 'landing') setRestore(false);
    setMode(next);
  };

  const shownKey = useRef(location.key);
  const openedKeys = useRef(new Set<string>());
  const openStep = (gate: GateStep): void => {
    // This page may have taken a secret link out of its address. The router still remembers it, so the window is asked.
    const { search, hash } = window.location;
    void navigate({ pathname: location.pathname, search, hash }, { state: { gate } });
  };
  const openForm = (next: 'import' | 'remote'): void => {
    openStep(next);
    switchMode(next);
  };
  /** New words are a page of their own, so Back from the setup returns to them. */
  const generate = (words: 12 | 24): void => {
    openStep('create');
    switchMode('create');
    setNewWords(newRecoveryPhrase(words));
  };
  /** The Back of a form is the Back of the browser, so the two never disagree. */
  const leaveStep = (): void => {
    if (openedKeys.current.has(location.key)) return void navigate(-1);
    setSetup(prev => {
      if (prev?.wallet.kind === 'derived-brainvault') prev.wallet.pqRoot?.fill(0);
      return null;
    });
    switchMode('landing');
  };
  useEffect(() => {
    if (shownKey.current === location.key) return;
    shownKey.current = location.key;
    if (navigationType === 'PUSH') openedKeys.current.add(location.key);
    if (navigationType !== 'POP' || isPairing || isCheckingLocal) return;
    action.current?.abort();
    setRemoteChoice(null);
    setBusyStep(null);
    setProgress(null);
    setPasswordEntry(null);
    setError(null);
    setTowerError('');
    const step = stepOf(location.state);
    setSetup(step === 'setup' ? firstSetup.current : null);
    // Only the first page forgets the words of a new wallet: its owner may have written them down already.
    if (step === null) switchMode(emptyNode ? 'create' : 'landing');
    else if (step === 'create' && !newWords && !emptyNode && !restore) setMode('landing');
    else if (step !== 'setup') setMode(step);
  }, [location.key]);

  /** Every visible step is also the point where Cancel takes effect: a cancelled action shows and opens nothing more. */
  const show = (step: string, signal?: AbortSignal): void => {
    signal?.throwIfAborted();
    setBusyStep(step);
  };
  /** A page left open may have outlived an outage or a redeployed testnet, so an old answer is asked again. */
  const resolveCurrentStack = (signal?: AbortSignal): ReturnType<typeof settleStackDiscovery> => {
    show('Connecting to xln network', signal);
    const known = discoveryRef.current;
    return known && Date.now() - known.startedAt < 60_000 ? known.result : discover();
  };
  /** Without its network a wallet opens only from a state that it has: on this device, or in its backup. */
  const networkFor = async (vaultId: string, signal?: AbortSignal) => {
    const { stack: current, error: reason } = await resolveCurrentStack(signal);
    if (current) return { stack: current };
    if (!restoring && !vaults.some(vault => vault.id === vaultId)) throw new Error(reason ?? NO_STACK);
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

  /** A wallet without state opens nothing until its owner has answered the setup form. */
  const [setup, setSetup] = useState<{ wallet: EmptyWallet; restarted: boolean; stack: Stack; collateral: CollateralChoice } | null>(null);
  useEffect(() => {
    const pqRoot = setup?.wallet.kind === 'derived-brainvault' ? setup.wallet.pqRoot : null;
    if (!pqRoot) return;
    return () => { pqRoot.fill(0); };
  }, [setup]);
  /**
   * The browser's Forward opens these questions again. Behind a form they would belong to the words or the level that
   * were typed before, so there its button asks them anew.
   */
  const firstSetup = useRef(setup);
  const [answers, setAnswers] = useState<SetupAnswers>({ suggestedName: '', name: '' });
  const [question, setQuestion] = useState<CopyQuestion | null>(null);
  const [draft, setDraft] = useState<WalletDraft>(EMPTY_DRAFT);
  const editDraft = (patch: Partial<WalletDraft>): void => setDraft(current => ({ ...current, ...patch }));
  const [phrase, setPhrase] = useState('');
  /** The phrase of a new wallet, in memory only, until the wallet opens or its owner leaves this step. */
  const [newWords, setNewWords] = useState('');
  /** On the first page: the wallet opens with words, not with a name and a passphrase. */
  const [wordsFirst, setWordsFirst] = useState(false);
  const [restore, setRestore] = useState(false);
  const restoring = restore && !setup;
  const [restoreSource, setRestoreSource] = useState<'tower' | 'file'>('tower');
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const [towerUrl, setTowerUrl] = useState(defaultTowerUrl);
  const [backupEnabled, setBackupEnabled] = useState(() => Boolean(defaultTowerUrl()));
  const [towerError, setTowerError] = useState('');
  const [wsUrl, setWsUrl] = useState('wss://xln.finance/ws');
  const [authKey, setAuthKey] = useState('');
  const [importSource, setImportSource] = useState('');
  const [remoteChoice, setRemoteChoice] = useState<{ endpoint: string; entities: RuntimeAdapterEntitySummary[] } | null>(null);
  const remoteEntities = remoteChoice?.endpoint === wsUrl.trim() ? remoteChoice.entities : null;
  const changeEndpoint = (endpoint: string): void => {
    setRemoteChoice(null);
    setWsUrl(endpoint);
  };
  /** The own node that waits for its first owner. */
  const [emptyNode, setEmptyNode] = useState<string | null>(null);
  const pairedAdapter = useRef<Awaited<ReturnType<typeof connectRemote>> | null>(null);
  const locationProcessed = useRef(false);
  const action = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    if (locationProcessed.current) return;
    locationProcessed.current = true;
    const url = new URL(window.location.href);
    const clean = stripRemoteRuntimeLink(stripLocalPairingLink(url));
    if (clean.href !== url.href) window.history.replaceState(window.history.state, '', clean);
    if (hasLocalPairingLink(url)) {
      void run(async signal => {
        try {
          const entry = await consumeLocalPairingLink(url);
          const adapter = await connectRemote(entry.wsUrl, entry.token);
          pairedAdapter.current = adapter;
          if (adapter.authLevel !== 'admin') throw new Error('The local node did not authorize this wallet.');
          const summaries = await adapter.read<RuntimeAdapterEntitySummary[]>('entities');
          signal.throwIfAborted();
          const owned = ownedRemoteEntities(summaries, adapter.runtimeId);
          const [first] = owned;
          const stage = readLaunchStage(url);
          if (stage === 'create' && !first) {
            setEmptyNode(entry.wsUrl);
            setMode('create');
            return;
          }
          if (stage === 'formation' && first) return await askSetup({ kind: 'node', wsUrl: entry.wsUrl, work: null }, '', signal);
          if (!first) throw new Error(`The local node has no wallet to open. ${OPEN_AGAIN}`);
          setWsUrl(entry.wsUrl);
          if (owned.length === 1) openRemoteEntity(entry.wsUrl, first);
          else setRemoteChoice({ endpoint: entry.wsUrl.trim(), entities: owned });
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
          setError(OPEN_AGAIN);
          return;
        }
        setMode(startMode(location.state));
      }
      const source = parseRemoteRuntimeImportLink(url);
      const request = parseRemoteRuntimeLink(url);
      if (source) {
        setImportSource(source);
        setMode('remote-import');
      }
      if (request) {
        changeEndpoint(request.wsUrl);
        setAuthKey(request.authKey);
        setMode('remote');
      }
    });
  }, []);

  /** Only one action runs at a time. Cancel ends it without a message, because the person asked for that. */
  const run = async (work: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    action.current?.abort();
    const controller = new AbortController();
    action.current = controller;
    setError(null);
    try {
      await work(controller.signal);
    } catch (workError) {
      // Some errors of the browser have a name and no text. None of them may end the work without a word.
      const message = workError instanceof Error ? workError.message || workError.name : String(workError);
      if (controller.signal.aborted && !message.includes('rollback failed')) return;
      setError(message);
      setBusyStep(null);
      setProgress(null);
    }
  };

  /** Going back is an answer too: it ends the whole action. */
  const askAboutCopies = (
    copies: RuntimeRecoveryCandidate[],
    doubt: string | null,
    signal: AbortSignal,
    beforeReset = false,
    identity?: { entityId?: string; signerId?: string },
  ): Promise<CopyAnswer> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener('abort', () => {
        setQuestion(null);
        reject(signal.reason);
      }, { once: true });
      setBusyStep(null);
      setQuestion({
        copies,
        ...(identity?.entityId ? { entityId: identity.entityId } : {}),
        ...(identity?.signerId ? { signerId: identity.signerId } : {}),
        doubt,
        beforeReset,
        answer: choice => {
          setQuestion(null);
          setBusyStep('Preparing your wallet');
          resolve(choice);
        },
      });
    });
  /**
   * The copy that this wallet opens from; none for its own data here and for an empty start. The same keys may
   * already have a wallet with money, so the tower is asked before anything empty is created or an old file is taken.
   */
  const recoveryFor = async (
    seed: string,
    signal: AbortSignal,
    options?: { allowExistingLocal?: boolean; onNote?: (note: string) => void; onTowerChecked?: (url: string) => void; onTowerUsed?: (url: string) => void },
  ): Promise<RuntimeRecoveryCandidate | undefined> => {
    if (restoring) show('Finding and verifying your encrypted backup', signal);
    let beforeReset = false;
    /** The copy that the person named. One from before the reset opens nothing, but their keys still do. */
    const named = (search: Promise<RuntimeRecoveryCandidate>) => search.catch((cause: unknown) => {
      if (!(cause instanceof Error) || !copyBeforeReset(cause.message)) throw cause;
      beforeReset = true;
      return undefined;
    });
    const vaultId = runtimeIdForSeed(seed).toLowerCase();
    const entityId = primaryEntityIdForSeed(seed);
    /** Said before the wallet opens without the balance that its owner expects. */
    const openKeysOnly = async (): Promise<undefined> => {
      if (beforeReset) await askAboutCopies([], null, signal, true, { entityId, signerId: vaultId });
    };
    if (restoresFromTower) return (await named(discoverTowerRestore(seed, towerUrl, signal))) ?? openKeysOnly();
    // New words have no backup yet, and data on this device is the wallet itself.
    if (!restoring && !options?.allowExistingLocal && (seed === newWords || (await hasLocalWalletData(vaultId)))) return undefined;
    if (restoring && !restoreFile) throw new Error('Choose your encrypted backup file.');
    const file = restoring && restoreFile ? await named(discoverFileRestore(seed, restoreFile)) : undefined;
    const address = usesTower ? towerUrl : (activeTowers(vaultId)[0] ?? defaultTowerUrl());
    const normalizedAddress = address ? normalizeTowerUrl(address) : '';
    options?.onTowerChecked?.(normalizedAddress);
    const { stack: current } = await resolveCurrentStack(signal);
    if (!address) {
      options?.onNote?.('No backup tower configured yet; ready to create a fresh Runtime.');
    }
    while (address) {
      show('Checking backup tower for existing archives', signal);
      const held = await askTower(seed, address, signal);
      const found = held.state === 'copy'
        ? held.copies.filter(copy => !(current && fromEndedTestnet(copy, current.jurisdictions))
            && !(file && compareWithCopy(copy.tipBundle, file.tipBundle) === 'covered'))
        : [];
      if (held.state === 'before-reset') {
        beforeReset = true;
        options?.onNote?.('Only a backup from before the reset exists on the tower; ready to start fresh.');
        break;
      }
      if (held.state === 'none') {
        options?.onNote?.('No existing backup found on the tower for this Entity ID.');
        break;
      }
      if (held.state === 'copy' && found.length === 0) {
        options?.onNote?.('Only an ended testnet backup was found; ready to start fresh.');
        break;
      }
      const listed = [...found, ...(file ? [file] : [])];
      const choice = await askAboutCopies(listed, 'reason' in held ? held.reason : null, signal, false, { entityId, signerId: vaultId });
      if (choice !== 'again') {
        if (choice !== 'empty' && choice.source === 'tower') options?.onTowerUsed?.(normalizedAddress);
        return choice === 'empty' ? undefined : choice;
      }
    }
    return file ?? openKeysOnly();
  };
  const restoresFromTower = restoring && restoreSource === 'tower';
  // Opening a saved wallet asks nothing about backups, so it changes nothing about them either.
  const usesTower = restoresFromTower || (Boolean(setup || restoring) && backupEnabled);
  const rememberTower = (vaultId: string, restoredTowerUrl?: string): void => {
    const target = restoredTowerUrl || (usesTower ? towerUrl : '');
    if (target) saveRecovery(vaultId, { mode: 'tower', towers: [normalizeTowerUrl(target)] });
  };
  const editTowerUrl = (address: string): void => {
    setTowerUrl(address);
    setTowerError('');
  };
  /** Ask the tower before any long work; its failure belongs beside its address, not on top of the form. */
  const towerAnswers = async (signal: AbortSignal, options?: { background?: boolean }): Promise<boolean> => {
    setTowerError('');
    if (!usesTower) return true;
    if (!options?.background) show('Checking your backup tower', signal);
    try {
      await towerHealth(normalizeTowerUrl(towerUrl));
      return true;
    } catch (cause) {
      signal.throwIfAborted();
      setTowerError(walletErrorParts(cause instanceof Error ? cause.message : String(cause)).sentence);
      if (!options?.background) setBusyStep(null);
      return false;
    }
  };

  const NO_STACK = 'No xln network answers at this address. Open the wallet at xln.finance/ui.';

  // Capability check; bootstrap validates again before opening keys.
  const testNetwork = useMemo(() => isDemoNetwork(stack?.jurisdictions.map(chain => chain.chainId) ?? []), [stack]);

  /** Ask before any long work, so an unanswered question never waits behind a derivation. */
  const askSetup = async (wallet: EmptyWallet, suggestedName: string, signal: AbortSignal, restarted = false): Promise<void> => {
    const { stack: current, error: reason } = await resolveCurrentStack(signal);
    signal.throwIfAborted();
    if (!current) throw new Error(reason ?? NO_STACK);
    const collateral = await suggestedCollateral(current);
    signal.throwIfAborted();
    setAnswers(known => known.suggestedName === suggestedName ? known : { ...known, suggestedName, name: suggestedName });
    const asked = { wallet, restarted, stack: wallet.kind === 'node' ? onNodeNetwork(current) : current, collateral };
    firstSetup.current = wallet.kind === 'test' || wallet.kind === 'saved' ? asked : null;
    setSetup(asked);
    setBusyStep(null);
    openStep('setup');
  };

  const wasReset = async (vault: VaultMeta, signal: AbortSignal): Promise<boolean> => {
    const reset = await startsEmpty(vault.id, async () => (await resolveCurrentStack(signal)).stack);
    signal.throwIfAborted();
    return reset;
  };

  const learn = (): void => {
    void run(signal => askSetup({ kind: 'test' }, nextDemoRuntimeName(vaults), signal));
  };

  /** The person has answered. Whatever fails from here on brings them back to their own answers. */
  const openEmptyWallet = (wallet: EmptyWallet, choice: Setup): void => {
    if (wallet.kind === 'create') return deriveVault(wallet.work, choice);
    if (wallet.kind === 'derived-brainvault') return bootDerivedBrainvault(wallet, choice);
    if (wallet.kind === 'node') return openOnNode(wallet, choice);
    void run(async signal => {
      // Fresh test wallets should not wait on a backup-tower health probe before
      // entering Home; real create/import/restore flows still verify it upfront.
      if (wallet.kind !== 'test' && !(await towerAnswers(signal))) return;
      signal.throwIfAborted();
      if (wallet.kind === 'import') {
        const chosenTower = usesTower ? normalizeTowerUrl(towerUrl) : '';
        const shouldRecheck = wallet.checkedTowerUrl === undefined || (chosenTower !== '' && chosenTower !== wallet.checkedTowerUrl);
        let restoredTower: string | undefined;
        const recovery = shouldRecheck
          ? await recoveryFor(wallet.seed, signal, {
              allowExistingLocal: Boolean(setup?.restarted),
              onTowerUsed: url => { restoredTower = url; },
            })
          : undefined;
        return choosePassword(wallet.seed, choice, recovery, restoredTower);
      }
      if (wallet.kind === 'saved') return openSaved(wallet.vault, choice);
      const { stack: activeStack } = await resolveCurrentStack(signal);
      if (!activeStack) throw new Error(NO_STACK);
      signal.throwIfAborted();
      rememberTower(await openAtHome(navigate, window.location.hash, () =>
        openFreshTestWallet({ stack: activeStack, setup: choice, signal, onStep: setBusyStep })));
    });
  };

  const openOnNode = ({ wsUrl: endpoint, work }: Extract<EmptyWallet, { kind: 'node' }>, choice: Setup): void => {
    void run(async signal => {
      const adapter = pairedAdapter.current;
      if (!setup || !adapter || adapter !== getAdapter() || adapter.status !== 'connected')
        throw new Error(`The local node disconnected. ${OPEN_AGAIN}`);
      if (work) {
        show('Creating your keys on this node', signal);
        await deriveNodeOwner(adapter, draft.name, draft.passphrase, work, signal, setProgress);
        setProgress(null);
      }
      show('Opening your wallet', signal);
      const owner = await readNodeOwner(adapter);
      await applyNodeSetup(adapter, setup.stack, choice, owner);
      signal.throwIfAborted();
      openRemoteEntity(endpoint, { ...owner, label: choice.name });
      setBusyStep(null);
    });
  };

  const bootDerivedBrainvault = (
    derived: Extract<EmptyWallet, { kind: 'derived-brainvault' }>,
    choice?: Setup,
    preselectedRecovery?: RuntimeRecoveryCandidate,
    preselectedTowerUrl?: string,
  ): void => {
    void run(signal => runWithIsolatedPqRoot(derived.pqRoot, Boolean(choice), async (attemptPqRoot, markCommitted) => {
      if (choice && !(await towerAnswers(signal))) return;
      signal.throwIfAborted();
      const { vaultId, vaultName, seed, passphrase, brainvault } = derived;
      let selectedRecovery = preselectedRecovery;
      let restoredTowerUrl = preselectedTowerUrl;
      if (choice && !selectedRecovery && usesTower) {
        const chosenTower = normalizeTowerUrl(towerUrl);
        if (chosenTower !== (derived.checkedTowerUrl ?? '')) {
          selectedRecovery = await recoveryFor(seed, signal, {
            allowExistingLocal: Boolean(setup?.restarted),
            onTowerUsed: url => { restoredTowerUrl = url; },
          });
          signal.throwIfAborted();
        }
      }
      const encryptedVaultPromise = encryptPasswordVault(vaultId, seed, passphrase);
      encryptedVaultPromise.catch(() => undefined);
      const existingDevice = useApp.getState().vaults.find(vault => vault.id === vaultId)?.deviceProtection;
      const createdDevicePromise = existingDevice
        ? null
        : protectVaultSecrets(vaultId, { seed }, null);
      createdDevicePromise?.catch(() => undefined);
      let createdDevice: Awaited<ReturnType<typeof protectVaultSecrets>> | undefined;
      let bootCommitted = false;
      try {
        const network = await networkFor(vaultId, signal);
        signal.throwIfAborted();
        if (createdDevicePromise) createdDevice = await createdDevicePromise;
        await bootHostedVault(seed, {
          vaultId,
          vaultName,
          kind: 'brainvault',
          brainvault,
          selfLabel: choice?.name ?? vaultName,
          ...(choice && !selectedRecovery ? { setup: choice } : {}),
          ...(createdDevice ? { deviceProtection: createdDevice } : {}),
          ...network,
          ...(selectedRecovery ? { recovery: selectedRecovery } : {}),
          signal,
          onStep: (step: string) => setBusyStep(step),
          afterOpen: async isSessionOwned => {
            const encrypted = await encryptedVaultPromise;
            commitEncryptedPasswordVault(vaultId, encrypted, isSessionOwned);
          },
        });
        bootCommitted = true;
        markCommitted();
        if (isPersistedUiLocked(vaultId)) useApp.getState().setUiLocked(false);
      } finally {
        if (!bootCommitted && createdDevicePromise) {
          const keyToClean = createdDevice ?? (await createdDevicePromise.catch(() => undefined));
          if (keyToClean) await deleteVaultDeviceKey(vaultId, keyToClean).catch(() => undefined);
        }
      }
      if (attemptPqRoot) {
        useApp.getState().setSessionPqRoot(vaultId, attemptPqRoot);
      }
      rememberTower(vaultId, restoredTowerUrl);
      if (selectedRecovery) toast('Verified backup restored.');
      setBusyStep(null);
    }));
  };

  const savedAs = (name: string): VaultMeta | undefined => vaults.find(vault => vault.kind === 'brainvault' && vault.name === name);
  const createVault = (work: BrainvaultWork): void => {
    if (emptyNode) return void run(signal => askSetup({ kind: 'node', wsUrl: emptyNode, work }, draft.name.slice(0, 32), signal));
    // Owner ruling (2026-12-28): ALWAYS derive keys FIRST, show Entity ID preview,
    // check Watchtower archives and highlight newest before asking to configure a new Runtime.
    return deriveVault(work);
  };

  const deriveVault = (work: BrainvaultWork, choice?: Setup): void => {
    const { name, passphrase } = draft;
    void run(async signal => withPerfWatchdog('gate_derive_vault', async mark => {
      if (usesTower) {
        try {
          normalizeTowerUrl(towerUrl);
        } catch (cause) {
          setTowerError(walletErrorParts(cause instanceof Error ? cause.message : String(cause)).sentence);
          setBusyStep(null);
          setProgress(null);
          return;
        }
      }
      // Link a child AbortController so a tower failure stops Argon2 immediately without masking user Cancel.
      const deriveController = new AbortController();
      const abortDeriveFromSignal = (): void => deriveController.abort(signal.reason);
      signal.addEventListener('abort', abortDeriveFromSignal, { once: true });
      // Run tower health check in parallel with key derivation so creation avoids a serial RTT.
      const towerCheck = towerAnswers(signal, { background: true }).then(
        ok => {
          if (!ok && !deriveController.signal.aborted) {
            deriveController.abort(new DOMException('Tower unavailable', 'AbortError'));
          }
          return ok;
        },
        cause => {
          if (!deriveController.signal.aborted) deriveController.abort(cause);
          if (signal.aborted) return false;
          throw cause;
        },
      );
      towerCheck.catch(() => undefined);
      show('Creating your keys', signal);
      mark('brainvaultDerive');
      let lastProgressMs = -Infinity;
      let capturedPqRoot: Uint8Array | null = null;
      try {
      let result: Awaited<ReturnType<typeof deriveBrainvaultMnemonic>>;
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
          deriveController.signal,
          keyCopy => {
            capturedPqRoot?.fill(0);
            capturedPqRoot = new Uint8Array(keyCopy);
          },
        );
      } catch (deriveError) {
        if (signal.aborted) throw deriveError;
        const towerOk = await towerCheck;
        signal.throwIfAborted();
        if (!towerOk) {
          setBusyStep(null);
          setProgress(null);
          return;
        }
        throw deriveError;
      }
      signal.throwIfAborted();
      setProgress(null);
      mark('towerHealthWait');
      const towerOk = await towerCheck;
      signal.throwIfAborted();
      if (!towerOk) {
        setBusyStep(null);
        setProgress(null);
        return;
      }
      signal.throwIfAborted();
      const vaultId = runtimeIdForSeed(result.mnemonic).toLowerCase();
      const entityId = primaryEntityIdForSeed(result.mnemonic);
      // A typo must not open another, empty wallet under a name that is already saved here.
      // Omit the wallet name from the thrown message so emails never enter error telemetry.
      if (!restoring && savedAs(name) && !vaults.some(vault => vault.id === vaultId))
        throw new Error('This passphrase or level does not open your saved wallet. Check them, or use another name for a new wallet.');
      const saved = savedAs(name);
      const localExists = await hasLocalWalletData(vaultId);
      const reset = saved ? await wasReset(saved, signal) : false;
      signal.throwIfAborted();
      // If a brand-new wallet (no local data) or reset wallet is being opened without explicit `choice`,
      // FIRST check Watchtower archives for this derived Entity ID and highlight the newest backup.
      if (!choice && !restoring && (!localExists || reset)) {
        let backupCheckedNote = '';
        let checkedTowerUrl = '';
        let restoredTowerUrl: string | undefined;
        const recovery = await recoveryFor(result.mnemonic, signal, {
          allowExistingLocal: reset,
          onNote: note => { backupCheckedNote = note; },
          onTowerChecked: url => { checkedTowerUrl = url; },
          onTowerUsed: url => { restoredTowerUrl = url; },
        });
        signal.throwIfAborted();
        if (recovery) {
          bootDerivedBrainvault(
            {
              kind: 'derived-brainvault',
              seed: result.mnemonic,
              vaultId,
              entityId,
              vaultName: name,
              passphrase,
              brainvault: { shardCount: result.shardCount, multiplier: result.multiplier },
              pqRoot: capturedPqRoot ? new Uint8Array(capturedPqRoot) : null,
              checkedTowerUrl,
            },
            undefined,
            recovery,
            restoredTowerUrl,
          );
          return;
        }
        const pqCopy = capturedPqRoot ? new Uint8Array(capturedPqRoot) : null;
        try {
          return await askSetup(
            {
              kind: 'derived-brainvault',
              seed: result.mnemonic,
              vaultId,
              entityId,
              vaultName: name,
              passphrase,
              brainvault: { shardCount: result.shardCount, multiplier: result.multiplier },
              pqRoot: pqCopy,
              backupCheckedNote: backupCheckedNote || undefined,
              checkedTowerUrl,
            },
            name.slice(0, 32),
            signal,
            Boolean(saved && reset),
          );
        } catch (setupError) {
          pqCopy?.fill(0);
          throw setupError;
        }
      }
      const vaultOptions = {
        vaultId,
        vaultName: name,
        kind: 'brainvault' as const,
        brainvault: { shardCount: result.shardCount, multiplier: result.multiplier },
        selfLabel: choice?.name ?? name,
        ...(choice ? { setup: choice } : {}),
        signal,
        onStep: (step: string) => setBusyStep(step),
      };
      // Encrypt local Argon2id cache and provision a non-extractable device key (when none exists)
      // so reloads and desktop restarts keep receiving payments without logging the user out.
      const encryptedVaultPromise = encryptPasswordVault(vaultId, result.mnemonic, passphrase);
      encryptedVaultPromise.catch(() => undefined);
      const existingDevice = useApp.getState().vaults.find(vault => vault.id === vaultId)?.deviceProtection;
      const createdDevicePromise = existingDevice
        ? null
        : protectVaultSecrets(vaultId, { seed: result.mnemonic }, null);
      createdDevicePromise?.catch(() => undefined);
      let createdDevice: Awaited<ReturnType<typeof protectVaultSecrets>> | undefined;
      let recovery: Awaited<ReturnType<typeof recoveryFor>>;
      let restoredTowerUrl: string | undefined;
      let bootCommitted = false;
      try {
        mark('networkAndRecovery');
        const parallelController = new AbortController();
        const abortParallelFromSignal = (): void => parallelController.abort(signal.reason);
        signal.addEventListener('abort', abortParallelFromSignal, { once: true });
        let network: Awaited<ReturnType<typeof networkFor>>;
        try {
          const networkPromise = networkFor(vaultId, parallelController.signal).catch(cause => {
            if (!parallelController.signal.aborted) parallelController.abort(cause);
            throw cause;
          });
          const recoveryPromise = recoveryFor(result.mnemonic, parallelController.signal, {
            onTowerUsed: url => { restoredTowerUrl = url; },
          }).catch(cause => {
            if (!parallelController.signal.aborted) parallelController.abort(cause);
            throw cause;
          });
          [network, recovery] = await Promise.all([networkPromise, recoveryPromise]);
        } finally {
          signal.removeEventListener('abort', abortParallelFromSignal);
          if (!parallelController.signal.aborted) parallelController.abort();
        }
        signal.throwIfAborted();
        if (createdDevicePromise) createdDevice = await createdDevicePromise;
        mark('bootHostedVault');
        await bootHostedVault(result.mnemonic, {
          ...vaultOptions,
          ...(createdDevice ? { deviceProtection: createdDevice } : {}),
          ...network,
          ...(recovery ? { recovery } : {}),
          afterOpen: async isSessionOwned => {
            const encrypted = await encryptedVaultPromise;
            commitEncryptedPasswordVault(vaultId, encrypted, isSessionOwned);
          },
        });
        bootCommitted = true;
        if (isPersistedUiLocked(vaultId)) useApp.getState().setUiLocked(false);
      } finally {
        if (!bootCommitted && createdDevicePromise) {
          const keyToClean = createdDevice ?? (await createdDevicePromise.catch(() => undefined));
          if (keyToClean) await deleteVaultDeviceKey(vaultId, keyToClean).catch(() => undefined);
        }
      }
      if (capturedPqRoot) {
        useApp.getState().setSessionPqRoot(vaultId, capturedPqRoot);
      }
      rememberTower(vaultId, restoredTowerUrl);
      if (recovery) toast('Verified backup restored.');
      setBusyStep(null);
      } finally {
        signal.removeEventListener('abort', abortDeriveFromSignal);
        (capturedPqRoot as Uint8Array | null)?.fill(0);
        capturedPqRoot = null;
      }
    }, { signal, reportSlow: false }));
  };

  const importPhrase = (): void => {
    void run(async signal => {
      const seed = phrase.trim().toLowerCase().replace(/\s+/g, ' ');
      if (!isValidMnemonic(seed)) throw new Error('These words are not a valid recovery phrase. Check their spelling and order.');
      const vaultId = runtimeIdForSeed(seed).toLowerCase();
      const entityId = primaryEntityIdForSeed(seed);
      const saved = vaults.find(vault => vault.id === vaultId);
      const reset = saved ? await wasReset(saved, signal) : false;
      signal.throwIfAborted();
      if (!restoring && (!saved || reset)) {
        // Owner ruling (2026-12-28): derive Entity ID & inspect Watchtower archives FIRST.
        let backupCheckedNote = '';
        let checkedTowerUrl = '';
        let restoredTowerUrl: string | undefined;
        const recovery = await recoveryFor(seed, signal, {
          allowExistingLocal: reset,
          onNote: note => { backupCheckedNote = note; },
          onTowerChecked: url => { checkedTowerUrl = url; },
          onTowerUsed: url => { restoredTowerUrl = url; },
        });
        signal.throwIfAborted();
        if (recovery) return choosePassword(seed, undefined, recovery, restoredTowerUrl);
        return askSetup(
          { kind: 'import', seed, entityId, backupCheckedNote: backupCheckedNote || undefined, checkedTowerUrl },
          saved?.name ?? 'Main',
          signal,
          Boolean(saved && reset),
        );
      }
      if (!(await towerAnswers(signal))) return;
      await networkFor(vaultId, signal);
      let restoredTowerUrl: string | undefined;
      const recovery = await recoveryFor(seed, signal, { onTowerUsed: url => { restoredTowerUrl = url; } });
      signal.throwIfAborted();
      choosePassword(seed, undefined, recovery, restoredTowerUrl);
    });
  };

  const choosePassword = (
    seed: string,
    choice?: Setup,
    recovery?: Awaited<ReturnType<typeof recoveryFor>>,
    restoredTowerUrl?: string,
  ): void => {
    const vaultId = runtimeIdForSeed(seed).toLowerCase();
    const name = choice?.name ?? vaults.find(vault => vault.id === vaultId)?.name ?? 'Main';
    setBusyStep(null);
    setPasswordEntry({
      id: vaultId,
      name,
      seed,
      open: async (unlocked, _stack, afterOpen) => {
        const network = await networkFor(vaultId);
        const existingDevice = useApp.getState().vaults.find(vault => vault.id === vaultId)?.deviceProtection;
        const createdDevice = existingDevice ? undefined : await protectVaultSecrets(vaultId, { seed: unlocked }, null);
        let bootCommitted = false;
        try {
          await bootHostedVault(unlocked, {
            vaultId,
            vaultName: name,
            kind: 'mnemonic',
            selfLabel: name,
            onStep: setBusyStep,
            ...(createdDevice ? { deviceProtection: createdDevice } : {}),
            ...(choice ? { setup: choice } : {}),
            ...network,
            ...(recovery ? { recovery } : {}),
            ...(afterOpen ? { afterOpen } : {}),
          });
          bootCommitted = true;
          if (isPersistedUiLocked(vaultId)) useApp.getState().setUiLocked(false);
        } finally {
          if (!bootCommitted && createdDevice) {
            await deleteVaultDeviceKey(vaultId, createdDevice).catch(() => undefined);
          }
        }
        rememberTower(vaultId, restoredTowerUrl);
      },
    });
  };

  const connectRemoteRuntime = (entityId?: string): void => {
    const endpoint = wsUrl.trim();
    void run(async signal => {
      show('Connecting to runtime', signal);
      const adapter = await connectRemote(endpoint, authKey.trim() || undefined);
      // Connecting is not opening a wallet: the app stays on this screen until
      // an entity is chosen, so a runtime that offers none has to say so.
      show('Reading its entities', signal);
      const entries = await adapter.read<RuntimeAdapterEntitySummary[]>('entities');
      signal.throwIfAborted();
      setRemoteChoice(null);
      if (adapter !== getAdapter() || adapter.status !== 'connected') throw new Error(OPEN_AGAIN);
      const summaries = ownedRemoteEntities(entries, adapter.runtimeId);
      if (!summaries.length) throw new Error('This key opens no entity there.');
      const chosen = entityId ? summaries.find(entry => entry.entityId === entityId) : summaries[0];
      if (entries.length > 1 && !entityId) {
        setRemoteChoice({ endpoint, entities: summaries });
        setBusyStep(null);
        return;
      }
      if (!chosen) throw new Error('That entity is no longer there. Choose another one.');
      openRemoteEntity(endpoint, chosen);
      setBusyStep(null);
    });
  };

  const unlockVault = (vault: VaultMeta): void => {
    if (vault.kind === 'remote') {
      // A remote runtime holds the keys; asking this person for a seed phrase
      // they never had is the wrong question. Reopen the endpoint instead.
      changeEndpoint(vault.remote?.wsUrl ?? wsUrl);
      setMode('remote');
      return;
    }
    void run(async signal => {
      // Without its key on this device a wallet begins with its passphrase or phrase, and is asked after that.
      const keyIsHere = hasPasswordVault(vault.id) || (vault.kind === 'test' && Boolean(vault.deviceProtection));
      if (keyIsHere && (await wasReset(vault, signal))) return askSetup({ kind: 'saved', vault }, vault.name, signal, true);
      openSaved(vault);
    });
  };

  const openSaved = (vault: VaultMeta, choice?: Setup, options?: { replaceDevice?: boolean }): void => {
    const start = { selfLabel: choice?.name ?? vault.name, ...(choice ? { setup: choice } : {}) };
    if (hasPasswordVault(vault.id)) {
      setBusyStep(null);
      setPasswordEntry({
        id: vault.id,
        name: vault.name,
        ...(vault.kind === 'brainvault' ? { secretName: 'Passphrase' as const } : {}),
        open: async (seed, currentStack) => {
          const latestVault = useApp.getState().vaults.find(entry => entry.id === vault.id) ?? vault;
          const previousDevice = latestVault.deviceProtection;
          const needNewDevice = !previousDevice || Boolean(options?.replaceDevice);
          const createdDevice = needNewDevice ? await protectVaultSecrets(vault.id, { seed }, null) : undefined;
          let bootCommitted = false;
          try {
            await bootHostedVault(seed, {
              runtimeId: vault.id,
              vaultId: vault.id,
              vaultName: vault.name,
              kind: vault.kind,
              ...(createdDevice ? { deviceProtection: createdDevice } : {}),
              ...start,
              stack: currentStack,
              requireExistingLocalState: true,
              onStep: setBusyStep,
            });
            bootCommitted = true;
          } finally {
            if (!bootCommitted && createdDevice) {
              await deleteVaultDeviceKey(vault.id, createdDevice).catch(() => undefined);
            }
          }
          if (bootCommitted && createdDevice && previousDevice && options?.replaceDevice) {
            await deleteVaultDeviceKey(vault.id, previousDevice).catch(() => undefined);
          }
          if (choice) rememberTower(vault.id);
          useApp.getState().setUiLocked(false);
          // Complete password enrollment while keeping deviceProtection for background receiving.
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
      void run(async signal => {
        if (!vault.deviceProtection)
          throw new Error('This device no longer has this test wallet key. Restore with its recovery phrase.');
        show('Opening your test wallet', signal);
        const secrets = await unprotectVaultSecrets(vault.id, vault.deviceProtection);
        if (!secrets) throw new Error('Test wallet key unavailable. Restore with its recovery phrase.');
        const { stack: activeStack } = await resolveCurrentStack(signal);
        await bootHostedVault(secrets.seed, {
          runtimeId: vault.id,
          vaultId: vault.id,
          vaultName: vault.name,
          kind: 'test',
          ...start,
          stack: activeStack,
          requireExistingLocalState: true,
          signal,
          onStep: setBusyStep,
        });
        if (choice) rememberTower(vault.id);
      });
      return;
    }
    setMode('import');
  };

  useEffect(() => {
    if (autoResumedRef.current || mode !== 'landing' || setup || busyStep || passwordEntry || stack === undefined || discoveryError)
      return;
    // Home asks for this when the hub account of a test wallet is closed for good.
    if (location.state?.newTestWallet) {
      autoResumedRef.current = true;
      navigate(location, { replace: true, state: null });
      learn();
      return;
    }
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
    void run(async signal => {
      if (!selected.deviceProtection) {
        openSaved(selected);
        return;
      }
      if (await wasReset(selected, signal)) {
        return askSetup({ kind: 'saved', vault: selected }, selected.name, signal, true);
      }
      show('Opening your wallet', signal);
      let secrets: Awaited<ReturnType<typeof unprotectVaultSecrets>> = null;
      try {
        secrets = await unprotectVaultSecrets(selected.id, selected.deviceProtection);
      } catch {
        secrets = null;
      }
      if (!secrets) {
        setBusyStep(null);
        openSaved(selected, undefined, { replaceDevice: true });
        return;
      }
      const { stack: activeStack } = await resolveCurrentStack(signal);
      const wasPersistedLocked = isPersistedUiLocked(selected.id);
      const shouldLockScreen =
        hasPasswordVault(selected.id)
        && (useApp.getState().inactivityLockMinutes > 0 || wasPersistedLocked);
      if (shouldLockScreen) useApp.getState().setUiLocked(true);
      try {
        await bootHostedVault(secrets.seed, {
          runtimeId: selected.id,
          vaultId: selected.id,
          vaultName: selected.name,
          kind: selected.kind,
          selfLabel: selected.name,
          stack: activeStack,
          requireExistingLocalState: true,
          signal,
          onStep: setBusyStep,
        });
      } catch (bootError) {
        if (shouldLockScreen) {
          if (wasPersistedLocked) useApp.setState({ uiLocked: false });
          else useApp.getState().setUiLocked(false);
        }
        throw bootError;
      }
    });
  });

  const byWords = mode === 'import' || (mode === 'landing' && wordsFirst);
  const chooseSecret = (words: boolean): void => {
    if (words === byWords) return;
    setError(null);
    if (mode === 'landing') return setWordsFirst(words);
    if (words) return switchMode('import');
    setRestore(true);
    setMode('create');
  };
  const title = mode === 'remote' ? 'Connect a remote runtime'
    : emptyNode || newWords ? 'Create a wallet'
      : mode === 'import' || restoring ? 'Restore a wallet' : 'Open your wallet';
  const backupChoice = (
    <BackupChoice enabled={backupEnabled} address={towerUrl} error={towerError} onToggle={setBackupEnabled} onAddress={editTowerUrl} />
  );
  const restoreChoice = (secret: 'words' | 'name, passphrase and level') => (
    <>
      <RestoreChoice
        enabled={restore}
        secret={secret}
        address={towerUrl}
        towerError={towerError}
        source={restoreSource}
        fileName={restoreFile?.name}
        onToggle={setRestore}
        onAddress={editTowerUrl}
        onSource={setRestoreSource}
        onFile={setRestoreFile}
      />
      {/* A new wallet is asked in its setup form. Restoring from a tower keeps backing up to the same one. */}
      {restoring && !restoresFromTower && backupChoice}
    </>
  );

  const secretChoice = (
    <div className="segc" role="group" aria-label="What opens your wallet">
      <button type="button" data-testid="gate-by-passphrase" className={byWords ? '' : 'active'} aria-pressed={!byWords} onClick={() => chooseSecret(false)}>
        {t('gate.brainWallet')}
      </button>
      <button type="button" data-testid="gate-by-words" className={byWords ? 'active' : ''} aria-pressed={byWords} onClick={() => chooseSecret(true)}>
        {t('gate.mnemonic')}
      </button>
    </div>
  );
  const nameForm = {
    draft,
    onDraft: editDraft,
    /* Owner decision (2026-12-28): 1 shard is the default everywhere for fast wallet creation. */
    defaultShards: stack && !testNetwork ? DEFAULT_BRAINVAULT_SHARDS : TEST_NETWORK_SHARDS,
    restoring: restore,
    onSubmit: createVault,
  };

  if (mode === 'remote-import')
    return (
      <RemoteRuntimeImport
        source={importSource}
        onBack={() => setMode('landing')}
        onSelect={entry => {
          changeEndpoint(entry.wsUrl);
          setAuthKey(entry.token);
          setMode('remote');
        }}
      />
    );

  if (question) return <CopyChoice {...question} onBack={() => action.current?.abort()} />;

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
        <h1>{title}</h1>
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
                action.current?.abort();
                setBusyStep(null);
                setProgress(null);
              }}
            >
              Cancel
            </button>}
          </div>
        </div>
      </div>
    );
  }

  if (setup)
    return (
      <div className="gate">
        <div className="gate-sheet">
          {error ? <div className="notice gate-error" role="alert"><OpenFailure message={error} /></div> : null}
          <WalletSetup
            restarted={setup.restarted}
            stack={setup.stack}
            suggestedCollateral={setup.collateral}
            derivedEntityId={
              setup.wallet.kind === 'derived-brainvault' || setup.wallet.kind === 'import'
                ? setup.wallet.entityId
                : undefined
            }
            backupCheckedNote={
              setup.wallet.kind === 'derived-brainvault' || setup.wallet.kind === 'import'
                ? setup.wallet.backupCheckedNote
                : undefined
            }
            answers={answers}
            onAnswer={patch => setAnswers(known => ({ ...known, ...patch }))}
            onDone={choice => {
              writeSavedCollateralPolicy(choice.collateral);
              openEmptyWallet(setup.wallet, choice);
            }}
            onBack={() => {
              if (setup.wallet.kind === 'derived-brainvault' && setup.wallet.pqRoot) {
                setup.wallet.pqRoot.fill(0);
              }
              leaveStep();
            }}
          >
            {setup.wallet.kind === 'node' ? (
              <section data-testid="node-backup">
                <strong>Back up my balance</strong>
                <p className="note">
                  This node keeps your balance only on this computer, and a backup tower cannot be chosen for it yet. Your name,
                  passphrase and level restore the keys, not the balance.
                </p>
              </section>
            ) : backupChoice}
          </WalletSetup>
        </div>
      </div>
    );

  const networkState = !isPairing && !discoveryError && (
    stack === null ? (
      <p className="gate-stack note issue" data-testid="gate-stack" data-state="offline">
        {NO_STACK}
      </p>
    ) : (
      <span
        className="sr-only"
        data-testid="gate-stack"
        data-state={stack === undefined ? 'probing' : 'online'}
        aria-hidden="true"
      />
    )
  );

  return (
    <div className="gate">
      <span className="entry-mark"><Logo /></span>
      <h1 className={mode === 'landing' ? 'entry-title' : undefined}>{title}</h1>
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
        <OpenInExtension />
        {!isPairing && discoveryError && (
          <div data-testid="gate-stack" data-state="error">
            <DiscoveryError
              error={discoveryError}
              onRetry={() => {
                setError(null);
                setRetry({ restart: failure?.restart });
              }}
              restart={Boolean(failure?.restart)}
              networkChanged={networkChanged}
            />
          </div>
        )}

        {error && error !== discoveryError ? (
          <div className="notice gate-error" role="alert" data-testid="gate-error">
            <OpenFailure message={error} />
          </div>
        ) : null}

        {!failure?.restart && mode === 'landing' && (
          <GateWelcome onMode={openForm} onUnlock={unlockVault} onLearn={learn} testNetwork={testNetwork}
            realNetwork={Boolean(stack) && !testNetwork} networkChanged={networkChanged}>
            {secretChoice}
            {wordsFirst
              ? <OwnWords phrase={phrase} onPhrase={setPhrase} submit="Open" onSubmit={importPhrase} onGenerate={generate} />
              : <CreateWallet {...nameForm} onNode={false} />}
          </GateWelcome>
        )}

        {!failure?.restart && (mode === 'import' || (mode === 'create' && !emptyNode && !newWords)) && secretChoice}
        {!failure?.restart && mode === 'create' && newWords && (
          <NewPhrase
            phrase={newWords}
            onProved={() => void run(signal => askSetup({ kind: 'import', seed: newWords, entityId: primaryEntityIdForSeed(newWords) }, 'Main', signal))}
            onBack={leaveStep}
          />
        )}
        {!failure?.restart && mode === 'create' && !newWords && (
          <CreateWallet {...nameForm} onNode={emptyNode !== null} onBack={leaveStep}>
            {emptyNode ? (
              <p className="note" data-testid="node-keys">
                Your passphrase goes to the node on this computer, which makes the keys and keeps them. It shows the time left once it
                starts. 24 words cannot be used on a node yet.
              </p>
            ) : restoreChoice('name, passphrase and level')}
          </CreateWallet>
        )}

        {mode === 'import' && (
          <OwnWords phrase={phrase} onPhrase={setPhrase} submit={restore ? 'Restore wallet' : 'Restore keys'} onSubmit={importPhrase} onBack={leaveStep}>
            {restoreChoice('words')}
          </OwnWords>
        )}

        {(mode === 'remote' || isPairing) && remoteEntities && (
          <div className="gate-cards fade-in">
            {remoteEntities.length > 1 && <p className="muted">That runtime serves more than one entity. Pick the one to open.</p>}
            {remoteEntities.map((entry, index) => (
              <button
                key={entry.entityId}
                autoFocus={index === 0}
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
                  setRemoteChoice(null);
                  setError(`The local node disconnected. ${OPEN_AGAIN}`);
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
            {!isPairing && <button type="button" className="btn quiet" onClick={() => setRemoteChoice(null)}>
              Back
            </button>}
          </div>
        )}

        {isPairing && (
          (remoteEntities || !isLocalWalletOrigin(new URL(window.location.href))) && (
            <button type="button" className="btn quiet" onClick={() => {
              if (pairedAdapter.current && pairedAdapter.current === getAdapter()) disconnectAdapter();
              pairedAdapter.current = null;
              setRemoteChoice(null);
              if (isLocalWalletOrigin(new URL(window.location.href))) {
                setError(OPEN_AGAIN);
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
              Connect only to a runtime you trust. Nothing connects before you press the button.
            </p>
            <label className="field">
              <span className="field-label">Runtime endpoint</span>
              <input className="input mono" value={wsUrl} onChange={e => changeEndpoint(e.target.value)} autoFocus />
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
              <button type="button" className="btn quiet" onClick={leaveStep}>
                Back
              </button>
              <button type="submit" className="btn" disabled={!wsUrl.trim()}>
                Connect
              </button>
            </div>
          </form>
        )}
        {stack && !emptyNode && (byWords || mode === 'create' || (mode === 'landing' && !testNetwork)) && <BrowserSafety demo={testNetwork} />}
        {networkState}
      </div>
    </div>
  );
}
