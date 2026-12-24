import {
  ACTIVE_TAB_WEB_LOCK_NAME,
  ownsActiveTabLock,
  tryInitializeActiveTabLock,
} from '../../../frontend/src/lib/utils/control/activeTabLock';
import { hasPasswordVault } from '../../../frontend/src/lib/security/passwordVault';
import { unprotectVaultSecrets } from '../../../frontend/src/lib/security/vaultProtection';
import { countPaymentsWith } from '../../../frontend/src/lib/stores/network/paymentTerminalMonitor';
import type { XlnExtension } from './extension';
import { bootHostedVault, detectStack, shouldAutoResumeVault } from './hosted';
import { useApp, type VaultMeta } from './store';
import { startsEmpty } from './wallet-setup';

/** The wallet that a window has open, or null once its owner locked it. */
type OpenWallet = { vaultId: string; seed: string } | null;
/** The hidden page asks this when it starts, because Chrome may start it after a window. */
const WHO = 'who';

const CHANNEL = 'xln-standby';
/** `<wallet> <height>`: the last frame that a window had on screen. Payments above it are new to the owner. */
const SEEN_KEY = 'xln-extension-seen';
/** Held by a window from its first attempt to open a wallet, so nobody opens it behind its back while that fails. */
const WINDOW_LOCK = 'xln-window';
const LOOK_MS = 2_000;
const FIRST_RETRY_MS = 30_000;
const LAST_RETRY_MS = 600_000;

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * A window says which wallet it has open, and that it was locked. The keys go from memory to memory of one extension:
 * nothing is stored, and Chrome forgets them when it quits.
 */
export function handOverOpenWallet(): void {
  const channel = new BroadcastChannel(CHANNEL);
  let inCharge = false;
  useApp.subscribe((state, before) => {
    if (state.booting && !inCharge) {
      inCharge = true;
      void navigator.locks.request(WINDOW_LOCK, { mode: 'shared' }, () => new Promise<never>(() => {}));
    }
    // A wallet that closes goes back to height 0, which its owner has not seen.
    const moved = state.height !== before.height || state.sessionSeeds !== before.sessionSeeds;
    if (moved && state.height > 0 && ownsActiveTabLock() && openWallet()) localStorage.setItem(SEEN_KEY, `${state.activeVaultId} ${state.height}`);
    if (state.sessionSeeds === before.sessionSeeds && state.activeVaultId === before.activeVaultId) return;
    channel.postMessage(openWallet());
  });
  channel.onmessage = (event: MessageEvent<OpenWallet | typeof WHO>) => {
    if (event.data === WHO && ownsActiveTabLock()) channel.postMessage(openWallet());
  };
}

function openWallet(): OpenWallet {
  const { activeVaultId: vaultId, sessionSeeds } = useApp.getState();
  const seed = vaultId ? sessionSeeds[vaultId] : undefined;
  return vaultId && seed ? { vaultId, seed } : null;
}

/** Two looks in a row, because a window that reloads is gone for a moment only. */
async function windowsClosed(): Promise<void> {
  for (let quiet = 0; quiet < 2;) {
    await pause(LOOK_MS);
    const { held = [] } = await navigator.locks.query();
    const busy = held.some(lock => lock.name === WINDOW_LOCK || lock.name === ACTIVE_TAB_WEB_LOCK_NAME);
    quiet = busy ? 0 : quiet + 1;
  }
}

/** What the last window left open. After a start of Chrome no window has spoken: then only a wallet without a password opens. */
async function walletLeftOpen(said: OpenWallet | undefined): Promise<{ vault: VaultMeta; seed: string } | null> {
  const { vaults, activeVaultId } = useApp.getState();
  const vault = vaults.find(entry => entry.id === (said ? said.vaultId : activeVaultId));
  if (!vault || said === null) return null;
  if (said) return { vault, seed: said.seed };
  if (!shouldAutoResumeVault(vault, { manualGate: false, hasPassword: hasPasswordVault(vault.id) }) || !vault.deviceProtection) return null;
  const secrets = await unprotectVaultSecrets(vault.id, vault.deviceProtection);
  return secrets && { vault, seed: secrets.seed };
}

/**
 * The page that nobody sees. It opens the wallet only while no window has one, by the same one-owner lock as every tab,
 * and gives it back to the first window that asks. `show` mounts the ordinary wallet, whose backup, protection and
 * receipts then go on as in a window.
 */
export async function receiveWhileClosed(extension: XlnExtension, show: () => () => void): Promise<never> {
  let said: OpenWallet | undefined;
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (event: MessageEvent<OpenWallet>) => { said = event.data; };
  channel.postMessage(WHO);
  countPaymentsWith({
    setUnreadCount: extension.setUnreadCount,
    seenThrough: runtimeId => {
      const [vaultId, height] = localStorage.getItem(SEEN_KEY)?.split(' ') ?? [];
      return vaultId === runtimeId ? Number(height) : undefined;
    },
  });
  for (let retryMs = FIRST_RETRY_MS;;) {
    await windowsClosed();
    try {
      const wallet = await walletLeftOpen(said);
      if (wallet) await openUntilAsked(wallet, show);
      retryMs = FIRST_RETRY_MS;
    } catch (error) {
      console.error('[standby] the wallet did not open while its window is closed', error);
      await pause(retryMs);
      retryMs = Math.min(retryMs * 2, LAST_RETRY_MS);
    }
  }
}

async function openUntilAsked({ vault, seed }: { vault: VaultMeta; seed: string }, show: () => () => void): Promise<void> {
  const stack = await detectStack();
  // A test network that started again asks its owner the first questions anew. Nobody is here to answer them.
  if (!stack || stack.preflight?.resetPerformed || (await startsEmpty(vault.id, () => stack)))
    throw new Error('STANDBY_NEEDS_A_WINDOW');
  const release = await tryInitializeActiveTabLock(() => undefined);
  if (!release) return;
  try {
    await bootHostedVault(seed, {
      runtimeId: vault.id,
      vaultId: vault.id,
      vaultName: vault.name,
      kind: vault.kind,
      selfLabel: vault.name,
      stack,
      requireExistingLocalState: true,
    });
  } catch (error) {
    if (ownsActiveTabLock()) release();
    // A window that asked during the start is no failure.
    if (error instanceof Error && error.message === 'WALLET_OPEN_IN_OTHER_TAB') return;
    throw error;
  }
  const hide = show();
  while (ownsActiveTabLock()) await pause(LOOK_MS);
  hide();
}
