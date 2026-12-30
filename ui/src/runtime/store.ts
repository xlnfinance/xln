import type { SwapReceiptEvent } from './financial/swap-receipt-view';
import { isRecord } from '@xln/core/support/boundary-guards';
import { asTokenId, type TokenId } from '@xln/core/protocol/units';
import { deleteVaultDeviceKey, type ProtectedVaultSecrets } from '../../../frontend/src/lib/security/vaultProtection';
import type { ChainSyncView } from './chain-catchup';
import { niceUsdPerPx } from './bar-scale';
import { normalizeInactivityLockMinutes } from './inactivity-lock';
import { hasPasswordVault, removePasswordVault } from '../../../frontend/src/lib/security/passwordVault';
import { registerPerfAppSnapshotReader } from './perf-app-snapshot';
import { create } from 'zustand';
import { clearCopilotVaultThreads, useCopilotStore } from '../copilot/store';
import { normalizeXlnMascotDock } from '@xln/frontend/lib/components/XlnMascot/mascot-geometry';
import type { XlnMascotDockPlacement } from '@xln/frontend/lib/types/ui';
import type { RuntimeAdapterStatus } from '@xln/core/node/api/public/runtime-module';
import type { ExternalWallet } from './financial/external';
import type { FormationForm } from './financial/formation';
import type { TokenCatalogEntry } from './token-meta';
import type { WalletSetup } from './wallet-setup';
import type { OpenForm } from './open-forms';
import type { NetworkCatalog } from './network-catalog';
import { applyDesign, readDesign, saveDesign, type DesignPrefs } from './design';

export type ThemeName = 'dark' | 'light';

/** Comfort = the phone-first screens; Desk = the dense desktop console on wide viewports. */
export type Density = 'comfort' | 'compact' | 'desk';

export type VaultKind = 'brainvault' | 'mnemonic' | 'sandbox' | 'remote' | 'test';

export type VaultMeta = {
  id: string;
  name: string;
  kind: VaultKind;
  createdAt: number;
  /** The level that, with the name and passphrase, reopens this wallet. Not a secret. */
  brainvault?: { shardCount: number; multiplier: number };
  deviceProtection?: ProtectedVaultSecrets;
  remote?: { wsUrl: string };
  /** The Entity its owner looked at last, so a reload stays on the chosen network. */
  entityId?: string;
  /** What its owner chose at the start, with the hubs that were not asked yet. The next start goes on with it. */
  setup?: WalletSetup;
  /** Display labels for manually connected deployments, by chain and Depository. Never a price source. */
  networkTickers?: Record<string, string>;
};

export type Toast = {
  id: number;
  key?: string;
  text: string;
  kind: 'info' | 'danger';
  /** The committed trade that the notice tells of; its receipt opens from there. */
  receipt?: SwapReceiptEvent;
};

/** The three places money lives. Each can be hidden from Home. */
export type PlaceKey = 'onchain' | 'reserve' | 'accounts';
export type PlaceVisibility = Record<PlaceKey, boolean>;

function sameExternalWallet(a: ExternalWallet | null, b: ExternalWallet | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.owner !== b.owner || a.depository !== b.depository || a.native !== b.native) return false;
  if (a.rows.length !== b.rows.length || a.catalog.length !== b.catalog.length) return false;
  for (let i = 0; i < a.rows.length; i += 1) {
    const left = a.rows[i];
    const right = b.rows[i];
    if (
      !left ||
      !right ||
      left.tokenId !== right.tokenId ||
      left.balance !== right.balance ||
      left.allowance !== right.allowance ||
      left.error !== right.error ||
      left.allowanceError !== right.allowanceError
    ) {
      return false;
    }
  }
  for (let i = 0; i < a.catalog.length; i += 1) {
    const left = a.catalog[i];
    const right = b.catalog[i];
    if (
      !left ||
      !right ||
      left.tokenId !== right.tokenId ||
      left.symbol !== right.symbol ||
      left.name !== right.name ||
      left.decimals !== right.decimals
    ) {
      return false;
    }
  }
  return true;
}

const VAULTS_KEY = 'xln-ui-vaults';
const ACTIVE_VAULT_KEY = 'xln-ui-active-vault';
const ROUTE_DISCOVERY_KEY = 'xln-ui-route-discovery';
const THEME_KEY = 'xln-ui-theme';
const DENSITY_KEY = 'xln-ui-density';
function savedDensity(): Density {
  const value = getStoredItem(DENSITY_KEY);
  return value === 'desk' || value === 'compact' ? value : 'comfort';
}
const PRO_MODE_KEY = 'xln-ui-pro-mode';
const GUIDE_VISIBLE_KEY = 'xln-ui-guide-visible';
const GUIDE_DOCK_KEY = 'xln-ui-guide-dock';
const USD_PER_PX_KEY = 'xln-ui-usd-per-px';
const SCALE_MODE_KEY = 'xln-ui-scale-mode';
const PLACES_KEY = 'xln-ui-places';
const PLAIN_BARS_KEY = 'xln-ui-plain-bars';
const CREDIT_BARS_KEY = 'xln-ui-credit-bars';
const KEPT_TERMS_KEY = 'xln-ui-kept-terms';
const HIDDEN_ORDERS_KEY = 'xln-ui-hidden-orders';
const INACTIVITY_LOCK_KEY = 'xln-ui-inactivity-lock-minutes';
const PERSISTED_UI_LOCK_KEY = 'xln-ui-screen-locked-vault';
const SIGNED_OUT_VAULTS_KEY = 'xln-ui-signed-out-vaults';

export function isPersistedUiLocked(vaultId: string | null | undefined): boolean {
  if (!vaultId) return false;
  return getStoredItem(PERSISTED_UI_LOCK_KEY)?.toLowerCase() === vaultId.toLowerCase();
}

function setPersistedUiLock(vaultId: string | null): void {
  if (typeof localStorage === 'undefined') return;
  if (vaultId) localStorage.setItem(PERSISTED_UI_LOCK_KEY, vaultId.toLowerCase());
  else localStorage.removeItem(PERSISTED_UI_LOCK_KEY);
}

function readSignedOutVaults(): Set<string> {
  return new Set(readHidden(SIGNED_OUT_VAULTS_KEY).map(id => id.toLowerCase()));
}

export function isVaultSignedOut(vaultId: string | null | undefined): boolean {
  if (!vaultId) return false;
  return readSignedOutVaults().has(vaultId.toLowerCase());
}

export function markVaultSignedOut(vaultId: string): void {
  if (typeof localStorage === 'undefined') return;
  const next = readSignedOutVaults();
  next.add(vaultId.toLowerCase());
  localStorage.setItem(SIGNED_OUT_VAULTS_KEY, JSON.stringify([...next]));
}

export function clearVaultSignedOut(vaultId: string): void {
  if (typeof localStorage === 'undefined') return;
  const next = readSignedOutVaults();
  if (!next.delete(vaultId.toLowerCase())) return;
  localStorage.setItem(SIGNED_OUT_VAULTS_KEY, JSON.stringify([...next]));
}

export const USD_PER_PX_MIN = 0.01;
export const USD_PER_PX_MAX = 1_000_000;
const USD_PER_PX_DEFAULT = 10;

const getStoredItem = (key: string): string | null =>
  typeof localStorage === 'undefined' ? null : localStorage.getItem(key);

/** A damaged value reads as none. Page settings then start from their defaults: they must never keep a wallet closed. */
function storedJson(key: string): unknown {
  try {
    return JSON.parse(getStoredItem(key) ?? 'null');
  } catch {
    return null;
  }
}

function readStoredVaults(): VaultMeta[] {
  if (getStoredItem(VAULTS_KEY) === null) return [];
  const parsed = storedJson(VAULTS_KEY);
  if (!Array.isArray(parsed) || !parsed.every(entry => {
    const v = entry as Partial<VaultMeta> | null;
    return v && typeof v.id === 'string' && v.id.length > 0 && typeof v.name === 'string'
      && typeof v.kind === 'string' && ['brainvault', 'mnemonic', 'sandbox', 'remote', 'test'].includes(v.kind)
      && typeof v.createdAt === 'number' && Number.isSafeInteger(v.createdAt);
  })) throw new Error('VAULT_REGISTRY_INVALID');
  return parsed;
}

/** Another tab may have changed the list since this page read it, so a change applies to what is stored now. */
function changeStoredVaults(change: (vaults: VaultMeta[]) => VaultMeta[]): VaultMeta[] {
  const vaults = change(readStoredVaults());
  localStorage.setItem(VAULTS_KEY, JSON.stringify(vaults));
  return vaults;
}

/** A damaged list must never look like a browser without wallets: App shows the failure instead. */
function loadVaults(): Pick<AppState, 'vaults' | 'vaultsDamaged'> {
  try {
    return { vaults: readStoredVaults(), vaultsDamaged: false };
  } catch {
    return { vaults: [], vaultsDamaged: true };
  }
}

/** Its text stays in this browser, because it can hold the only key of a test wallet. */
export function setDamagedVaultsAside(): void {
  localStorage.setItem(`${VAULTS_KEY}-damaged`, getStoredItem(VAULTS_KEY) ?? '');
  localStorage.removeItem(VAULTS_KEY);
}

/** A wallet saved or removed in another tab appears here too. */
export const followStoredVaults = (): void =>
  window.addEventListener('storage', ({ key }) => {
    if (key === VAULTS_KEY || key === null) useApp.setState(loadVaults());
  });

function readInitialTheme(): ThemeName {
  return getStoredItem(THEME_KEY) === 'dark' ? 'dark' : 'light';
}

export function clampUsdPerPx(value: number): number {
  if (!Number.isFinite(value)) return USD_PER_PX_DEFAULT;
  return Math.min(USD_PER_PX_MAX, Math.max(USD_PER_PX_MIN, value));
}

function readInitialUsdPerPx(): number {
  const stored = Number(getStoredItem(USD_PER_PX_KEY));
  const value = stored > 0 ? clampUsdPerPx(stored) : USD_PER_PX_DEFAULT;
  return value;
}

export type ScaleMode = 'auto' | 'fixed';

function readInitialScaleMode(): ScaleMode {
  return getStoredItem(SCALE_MODE_KEY) === 'fixed' ? 'fixed' : 'auto';
}

function readInitialPlaces(): PlaceVisibility {
  const defaults: PlaceVisibility = { onchain: true, reserve: true, accounts: true };
  try {
    const raw = getStoredItem(PLACES_KEY);
    if (!raw) return defaults;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return defaults;
    return {
      onchain: parsed['onchain'] !== false,
      reserve: parsed['reserve'] !== false,
      accounts: parsed['accounts'] !== false,
    };
  } catch {
    return defaults;
  }
}

/** A value that cannot be read only shows hidden rows again. */
function readHidden(key: string): string[] {
  try {
    const parsed: unknown = JSON.parse(getStoredItem(key) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

let toastSeq = 0;

/** `file` asks for the backup of the present state: only its owner can say that the download arrived. */
type ReplacingView = {
  step: string;
  file?: { name: string; download: () => void; check: (file: File) => Promise<void>; keep: () => void };
};

type AppState = {
  showXlnMascot: boolean;
  setShowXlnMascot: (visible: boolean) => void;
  xlnMascotDock: XlnMascotDockPlacement;
  setXlnMascotDock: (dock: XlnMascotDockPlacement) => void;

  theme: ThemeName;
  setTheme: (theme: ThemeName) => void;

  density: Density;
  setDensity: (density: Density) => void;

  /** Off until the person turns it on: Pro only shows more, it never unlocks a capability. */
  proMode: boolean;
  setProMode: (enabled: boolean) => void;

  /** Material, accent, number font, risk color: the brand axes anyone can set. */
  design: DesignPrefs;
  setDesign: (patch: Partial<DesignPrefs>) => void;


  /** Dollars per pixel for every bar. Persisted. */
  usdPerPx: number;
  /** `auto` fits the largest bar on Home to the track; `fixed` pins the user's own scale. */
  scaleMode: ScaleMode;
  setUsdPerPx: (usdPerPx: number) => void;
  setScaleMode: (mode: ScaleMode) => void;
  /** The bars on the screen need at least this many dollars for one pixel; in auto mode the scale follows them. */
  fitScale: (usdPerPx: number, debt: bigint) => void;
  /** The largest debt that a bar of the screen shows, in units of a dollar: so far from the left edge every bar has its zero. */
  barDebt: bigint;

  /** The green bars of Reserve and External on-chain, where the whole amount is always secured. */
  plainBars: boolean;
  setPlainBars: (visible: boolean) => void;
  /** Unused credit after the bar of an Account. Off by default: a limit is often far more than the money, and it is drawn whole or not at all. */
  creditBars: boolean;
  setCreditBars: (visible: boolean) => void;
  places: PlaceVisibility;
  setPlaceVisible: (place: PlaceKey, visible: boolean) => void;

  /** Announced fee changes that the person has accepted: Account, asset and policy version. */
  keptTerms: readonly string[];
  keepTerms: (change: string) => void;

  /** Orders that did not open and that the person took off the list. */
  hiddenOrders: readonly string[];
  hideOrder: (orderId: string) => void;

  vaults: VaultMeta[];
  vaultsDamaged: boolean;
  activeVaultId: string | null;
  addVault: (vault: VaultMeta) => void;
  rememberNetworkTicker: (vaultId: string, stack: string, ticker: string) => void;
  finishPasswordEnrollment: (id: string) => Promise<void>;
  revokeDeviceAccess: (id: string) => Promise<void>;
  removeVault: (id: string, options?: { preservePasswordVault?: boolean }) => Promise<void>;
  setActiveVault: (id: string | null) => void;
  passwordVaultRevision: number;

  /** Unlocked seed phrases and BrainVault V1 PQ roots, memory only. Never persisted. */
  sessionSeeds: Record<string, string>;
  sessionPqRoots: Record<string, Uint8Array>;
  unlockSeed: (vaultId: string, seed: string) => void;
  setSessionPqRoot: (vaultId: string, root: Uint8Array) => void;
  clearSessionPqRoot: (vaultId: string) => void;
  lockAll: () => void;

  /** Minutes of inactivity before ScreenLock hides the UI (0 = never, default). Background receiving continues. */
  inactivityLockMinutes: number;
  setInactivityLockMinutes: (minutes: number) => void;
  /** True when ScreenLock hides balances/sending while the embedded Runtime remains live in the background. */
  uiLocked: boolean;
  setUiLocked: (locked: boolean) => void;

  /** The company form as it was typed, memory only: its own advice sends the person to another screen for gas. */
  formationDraft: (FormationForm & { failure?: string }) | null;
  formationRevision: number;
  keepFormationDraft: (draft: FormationForm | null) => void;
  /** Only the submission that cleared this draft may put it back on failure. */
  startFormation: (draft: FormationForm) => (message: string) => void;

  adapterStatus: RuntimeAdapterStatus;
  height: number;
  commandReady: boolean;
  commandReadyReason: string | null;
  /** One view for every network behind the j-catchup fence; empty once every chain drained. */
  chainSync: readonly ChainSyncView[];
  setChainSync: (views: readonly ChainSyncView[]) => void;
  /** Entities whose first hub Account this session is opening right now. */
  openingFirstHub: readonly string[];
  setOpeningFirstHub: (entityIds: readonly string[]) => void;
  operatorRuntimeId: string;
  /** The open wallet is closed for a moment, to go on from a newer copy of itself. It opens again by itself. */
  replacing: ReplacingView | null;
  /** True while an embedded runtime is booting or seeding: keep the gate up. */
  booting: boolean;
  setBooting: (booting: boolean) => void;
  setAdapterState: (state: {
    status?: RuntimeAdapterStatus;
    height?: number;
    commandReady?: boolean;
    commandReadyReason?: string | null;
    operatorRuntimeId?: string;
  }) => void;

  /** Every network that this site names, by its name. Empty without a site. */
  networks: NetworkCatalog;
  /** Forms that wait for their owner, by Entity. Another wallet never sees them. */
  keptForms: Readonly<Record<string, OpenForm>>;
  /** Grows with every choice of another Entity: a screen then starts anew and carries nothing over. */
  screenVisit: number;
  activeEntityId: string | null;
  setActiveEntityId: (entityId: string | null) => void;

  /** The active signer's current chain snapshot; memory only, independent of Runtime frame cadence. */
  externalWallet: ExternalWallet | null;
  tokenCatalog: TokenCatalogEntry[];
  setExternalWallet: (wallet: ExternalWallet | null) => void;

  routeDiscovery: 'relay' | 'local';
  setRouteDiscovery: (source: 'relay' | 'local') => void;
  /** The token that the person chose last. Null until then: a form starts with the dollar of its network. */
  selectedTokenId: TokenId | null;
  setSelectedTokenId: (tokenId: number) => void;

  toasts: Toast[];
  toast: (text: string, kind?: Toast['kind'], key?: string, receipt?: SwapReceiptEvent) => void;
  /** Exact text of the last failure shown as a sentence, for Connection diagnostics. */
  lastFailure: string;
  setLastFailure: (message: string) => void;
  dismissToast: (id: number) => void;
  /** Drop every toast: they speak of the Entity that is left. The Toasts view times the rest. */
  clearToasts: () => void;
  /** A toast belongs to the screen that raised it. One with a key tells how something ended that outlives the screen. */
  clearScreenToasts: () => void;
};

export const useApp = create<AppState>((set, get) => ({
  showXlnMascot: getStoredItem(GUIDE_VISIBLE_KEY) === 'true',
  setShowXlnMascot: visible => {
    localStorage.setItem(GUIDE_VISIBLE_KEY, String(visible));
    set({ showXlnMascot: visible });
  },
  xlnMascotDock: normalizeXlnMascotDock(storedJson(GUIDE_DOCK_KEY)),
  setXlnMascotDock: dock => {
    localStorage.setItem(GUIDE_DOCK_KEY, JSON.stringify(dock));
    set({ xlnMascotDock: dock });
  },

  theme: readInitialTheme(),
  setTheme: theme => {
    localStorage.setItem(THEME_KEY, theme);
    document.documentElement.dataset['theme'] = theme;
    document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', theme);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#161616' : '#f4f4f5');
    set({ theme });
  },

  proMode: getStoredItem(PRO_MODE_KEY) === 'true',
  setProMode: enabled => {
    localStorage.setItem(PRO_MODE_KEY, String(enabled));
    set({ proMode: enabled });
  },

  design: (() => {
    const prefs = readDesign();
    applyDesign(prefs);
    return prefs;
  })(),
  setDesign: patch => {
    const design = { ...get().design, ...patch };
    saveDesign(design);
    set({ design });
  },

  density: savedDensity(),
  setDensity: density => {
    localStorage.setItem(DENSITY_KEY, density);
    set({ density });
  },

  usdPerPx: readInitialUsdPerPx(),
  scaleMode: readInitialScaleMode(),
  setScaleMode: mode => {
    localStorage.setItem(SCALE_MODE_KEY, mode);
    set({ scaleMode: mode });
  },
  barDebt: 0n,
  fitScale: (needed, barDebt) => {
    if (barDebt !== get().barDebt) set({ barDebt });
    const shown = get().usdPerPx;
    if (get().scaleMode !== 'auto' || !(needed > 0)) return;
    const usdPerPx = niceUsdPerPx(needed, 1);
    // A balance that moves around a step must not make every bar jump forth and back.
    if (usdPerPx === shown || (usdPerPx < shown && niceUsdPerPx(needed * 1.25, 1) === shown)) return;
    set({ usdPerPx });
  },
  setUsdPerPx: value => {
    const usdPerPx = clampUsdPerPx(value);
    localStorage.setItem(USD_PER_PX_KEY, String(usdPerPx));
    localStorage.setItem(SCALE_MODE_KEY, 'fixed');
    set({ usdPerPx, scaleMode: 'fixed' });
  },

  plainBars: getStoredItem(PLAIN_BARS_KEY) !== 'false',
  setPlainBars: visible => {
    localStorage.setItem(PLAIN_BARS_KEY, String(visible));
    set({ plainBars: visible });
  },
  creditBars: getStoredItem(CREDIT_BARS_KEY) === 'true',
  setCreditBars: visible => {
    localStorage.setItem(CREDIT_BARS_KEY, String(visible));
    set({ creditBars: visible });
  },
  places: readInitialPlaces(),
  setPlaceVisible: (place, visible) => {
    const places = { ...get().places, [place]: visible };
    localStorage.setItem(PLACES_KEY, JSON.stringify(places));
    set({ places });
  },

  keptTerms: readHidden(KEPT_TERMS_KEY),
  keepTerms: change => {
    // A notice ends on its day, so a short memory is enough.
    const keptTerms = [...get().keptTerms, change].slice(-100);
    localStorage.setItem(KEPT_TERMS_KEY, JSON.stringify(keptTerms));
    set({ keptTerms });
  },

  hiddenOrders: readHidden(HIDDEN_ORDERS_KEY),
  hideOrder: orderId => {
    // Old orders leave the view by themselves, so a short memory is enough.
    const hiddenOrders = [...get().hiddenOrders, orderId].slice(-100);
    localStorage.setItem(HIDDEN_ORDERS_KEY, JSON.stringify(hiddenOrders));
    set({ hiddenOrders });
  },

  ...loadVaults(),
  activeVaultId: getStoredItem(ACTIVE_VAULT_KEY),
  addVault: vault => set({ vaults: changeStoredVaults(vaults => [...vaults.filter(v => v.id !== vault.id), vault]) }),
  rememberNetworkTicker: (vaultId, stack, ticker) => set({
    vaults: changeStoredVaults(vaults => vaults.map(vault => vault.id !== vaultId ? vault : {
      ...vault, networkTickers: { ...vault.networkTickers, [stack]: ticker },
    })),
  }),
  passwordVaultRevision: 0,
  finishPasswordEnrollment: async id => {
    if (!hasPasswordVault(id)) {
      throw new Error('Encrypted wallet must be saved before completing password enrollment.');
    }
    const vault = get().vaults.find(v => v.id === id);
    if (!vault) throw new Error('Wallet is no longer saved on this device.');
    // Keep deviceProtection intact by default so reloads and desktop restarts never
    // log the user out or stop background payment reception. ScreenLock enforces
    // the password when the user enables an inactivity timeout or clicks Lock screen.
    set(state => ({ passwordVaultRevision: state.passwordVaultRevision + 1 }));
  },
  revokeDeviceAccess: async id => {
    const vault = get().vaults.find(v => v.id.toLowerCase() === id.toLowerCase());
    markVaultSignedOut(id);
    let deleteError: unknown = null;
    // Never delete the device key of a passwordless demo/test wallet: it may be the only local copy.
    if (vault?.deviceProtection && hasPasswordVault(vault.id)) {
      try {
        await deleteVaultDeviceKey(vault.id, vault.deviceProtection);
      } catch (error) {
        deleteError = error;
      }
      const { deviceProtection: _deviceProtection, ...withoutDevice } = vault;
      set({ vaults: changeStoredVaults(vaults => [...vaults.filter(v => v.id !== vault.id), withoutDevice]) });
    }
    if (isPersistedUiLocked(id)) setPersistedUiLock(null);
    if (deleteError) throw deleteError;
  },
  removeVault: async (id, options) => {
    const vault = get().vaults.find(v => v.id === id);
    if (vault?.deviceProtection) await deleteVaultDeviceKey(id, vault.deviceProtection);
    if (!options?.preservePasswordVault) {
      removePasswordVault(id);
    }
    clearVaultSignedOut(id);
    clearCopilotVaultThreads(id);
    if (isPersistedUiLocked(id)) setPersistedUiLock(null);
    const vaults = changeStoredVaults(stored => stored.filter(v => v.id !== id));
    const sessionSeeds = { ...get().sessionSeeds };
    delete sessionSeeds[id];
    const sessionPqRoots = { ...get().sessionPqRoots };
    sessionPqRoots[id]?.fill(0);
    delete sessionPqRoots[id];
    set(state => ({ vaults, sessionSeeds, sessionPqRoots, passwordVaultRevision: state.passwordVaultRevision + 1 }));
    if (get().activeVaultId === id) {
      localStorage.removeItem(ACTIVE_VAULT_KEY);
      useCopilotStore.getState().syncActiveVault(null);
      set({ activeVaultId: null });
    }
  },
  setActiveVault: id => {
    if (id) localStorage.setItem(ACTIVE_VAULT_KEY, id);
    else localStorage.removeItem(ACTIVE_VAULT_KEY);
    useCopilotStore.getState().syncActiveVault(id);
    set({ activeVaultId: id });
  },

  sessionSeeds: {},
  sessionPqRoots: {},
  unlockSeed: (vaultId, seed) => set({ sessionSeeds: { ...get().sessionSeeds, [vaultId]: seed } }),
  setSessionPqRoot: (vaultId, root) => {
    const next = new Uint8Array(root);
    if (next.length !== 32) {
      next.fill(0);
      throw new Error(`SESSION_PQ_ROOT_LENGTH_INVALID:${next.length}`);
    }
    if (next.every(byte => byte === 0)) throw new Error('SESSION_PQ_ROOT_ZERO');
    const previous = get().sessionPqRoots[vaultId];
    if (previous && previous !== next) previous.fill(0);
    set({ sessionPqRoots: { ...get().sessionPqRoots, [vaultId]: next } });
  },
  clearSessionPqRoot: vaultId => {
    const existing = get().sessionPqRoots[vaultId];
    if (!existing) return;
    existing.fill(0);
    const sessionPqRoots = { ...get().sessionPqRoots };
    delete sessionPqRoots[vaultId];
    set({ sessionPqRoots });
  },
  inactivityLockMinutes: normalizeInactivityLockMinutes(getStoredItem(INACTIVITY_LOCK_KEY)),
  setInactivityLockMinutes: minutes => {
    const normalized = normalizeInactivityLockMinutes(minutes);
    localStorage.setItem(INACTIVITY_LOCK_KEY, String(normalized));
    set({ inactivityLockMinutes: normalized });
  },
  uiLocked: false,
  setUiLocked: uiLocked => {
    const activeId = get().activeVaultId;
    if (uiLocked && activeId) setPersistedUiLock(activeId);
    else if (!uiLocked) setPersistedUiLock(null);
    set({ uiLocked });
  },
  lockAll: () => {
    // Do NOT clear the persisted ScreenLock marker here: tab takeover calls lockAll(),
    // and clearing it would let a reload bypass an explicit ScreenLock.
    for (const root of Object.values(get().sessionPqRoots)) root.fill(0);
    set({ sessionSeeds: {}, sessionPqRoots: {}, formationDraft: null, formationRevision: get().formationRevision + 1, uiLocked: false });
  },

  formationDraft: null,
  formationRevision: 0,
  keepFormationDraft: formationDraft => set({ formationDraft, formationRevision: get().formationRevision + 1 }),
  startFormation: draft => {
    const { activeVaultId, formationRevision } = get();
    const revision = formationRevision + 1;
    set({ formationDraft: null, formationRevision: revision });
    return failure => {
      // Leaving the page is fine. A later edit, submission, or lock owns the slot now.
      const current = get();
      if (current.activeVaultId !== activeVaultId || current.formationRevision !== revision) return;
      const { approval } = draft;
      const validApproval = approval && approval.request.expiresAt > Date.now() ? approval : null;
      set({
        formationDraft: { ...draft, approval: validApproval, failure },
        formationRevision: revision + 1,
        lastFailure: failure,
      });
    };
  },

  adapterStatus: 'disconnected',
  height: 0,
  commandReady: false,
  commandReadyReason: null,
  chainSync: [],
  setChainSync: chainSync => set({ chainSync }),
  openingFirstHub: [],
  setOpeningFirstHub: openingFirstHub => set({ openingFirstHub }),
  operatorRuntimeId: '',
  replacing: null,
  booting: false,
  setBooting: booting => set({ booting }),
  setAdapterState: state =>
    set(prev => {
      const nextStatus = state.status !== undefined ? state.status : prev.adapterStatus;
      const nextHeight = state.height !== undefined ? state.height : prev.height;
      const nextReady = state.commandReady !== undefined ? state.commandReady : prev.commandReady;
      const nextReason = state.commandReadyReason !== undefined ? state.commandReadyReason : prev.commandReadyReason;
      const nextOperator = state.operatorRuntimeId !== undefined ? state.operatorRuntimeId : prev.operatorRuntimeId;
      if (
        nextStatus === prev.adapterStatus &&
        nextHeight === prev.height &&
        nextReady === prev.commandReady &&
        nextReason === prev.commandReadyReason &&
        nextOperator === prev.operatorRuntimeId
      ) {
        return prev;
      }
      return {
        adapterStatus: nextStatus,
        height: nextHeight,
        commandReady: nextReady,
        commandReadyReason: nextReason,
        operatorRuntimeId: nextOperator,
      };
    }),

  networks: new Map(),
  keptForms: {},
  screenVisit: 0,
  activeEntityId: null,
  setActiveEntityId: entityId =>
    set(prev =>
      prev.activeEntityId === entityId
        ? prev
        : { activeEntityId: entityId, externalWallet: null, tokenCatalog: [], ...(entityId ? {} : { keptForms: {} }) },
    ),

  externalWallet: null,
  tokenCatalog: [],
  setExternalWallet: wallet =>
    set(prev => {
      if (sameExternalWallet(prev.externalWallet, wallet)) return prev;
      return { externalWallet: wallet, tokenCatalog: wallet?.catalog ?? [] };
    }),

  routeDiscovery: getStoredItem(ROUTE_DISCOVERY_KEY) === 'local' ? 'local' : 'relay',
  setRouteDiscovery: routeDiscovery => {
    localStorage.setItem(ROUTE_DISCOVERY_KEY, routeDiscovery);
    set({ routeDiscovery });
  },
  selectedTokenId: null,
  setSelectedTokenId: tokenId => set({ selectedTokenId: asTokenId(tokenId) }),

  lastFailure: '',
  setLastFailure: lastFailure => set({ lastFailure }),

  toasts: [],
  toast: (text, kind = 'info', key, receipt) => {
    const id = ++toastSeq;
    set({
      toasts: [...get().toasts.filter(toast => !key || toast.key !== key), { id, text, kind, ...(key ? { key } : {}), ...(receipt ? { receipt } : {}) }],
    });
  },
  dismissToast: id => set({ toasts: get().toasts.filter(t => t.id !== id) }),
  clearToasts: () => set({ toasts: [] }),
  clearScreenToasts: () => set({ toasts: get().toasts.filter(toast => toast.key) }),
}));

registerPerfAppSnapshotReader(() => {
  const state = useApp.getState();
  return { booting: state.booting, chainSync: state.chainSync, vaultCount: state.vaults.length };
});
