// Host-owned navigation only. A skin cannot supply text for an action, a
// destination, a draft, an account identifier or a transaction command.
export const FLOWS = {
  pay: { label: 'Pay', detail: 'Enter a recipient and amount', route: '/pay', tab: 'send' },
  receive: { label: 'Receive', detail: 'Show your payment address', route: '/receive', tab: 'receive' },
  swap: { label: 'Swap', detail: 'Choose tokens and review a quote', route: '/swap', tab: 'swap' },
  move: { label: 'Move', detail: 'Choose where to move funds', route: '/move', tab: 'move' },
  lend: { label: 'Lending', detail: 'View loans and savings', route: '/lend', tab: 'lending' },
  manage: { label: 'Manage', detail: 'Review account settings', route: '/manage', tab: 'configure' },
} as const;

export type FlowId = keyof typeof FLOWS;
export type WalletSkin = Readonly<{
  version: 1;
  name: string;
  layout: 'tiles' | 'rows';
  accent: 'lagoon' | 'iris' | 'amber';
  actions: readonly FlowId[];
}>;

const fields = ['version', 'name', 'layout', 'accent', 'actions'];
export const SKIN_SIZE_LIMIT = 2048;
const storageKey = 'xln-wallet-skin';
const change = 'xln-wallet-skin-changed';

export function parseSkin(source: string): WalletSkin {
  if (source.length > SKIN_SIZE_LIMIT || new TextEncoder().encode(source).length > SKIN_SIZE_LIMIT)
    throw new Error('A skin must fit in 2 KB.');
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error('Enter a complete JSON object.');
  }
  // All v1 keys and values are colon-free. Count separators too, because
  // JSON.parse otherwise silently keeps only the last of two identical keys.
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !fields.every(key => Object.hasOwn(value, key)) ||
    source.split(':').length !== fields.length + 1
  )
    throw new Error('Use each field once: version, name, layout, accent, actions.');
  const { version, name, layout, accent, actions } = value as Record<string, unknown>;
  if (version !== 1) throw new Error('Only skin version 1 is supported.');
  if (typeof name !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} _-]{0,31}$/u.test(name) || name !== name.trim())
    throw new Error('Use a name of 1–32 letters, numbers, spaces, hyphens or underscores.');
  if (layout !== 'tiles' && layout !== 'rows') throw new Error('Choose tiles or rows.');
  if (accent !== 'lagoon' && accent !== 'iris' && accent !== 'amber') throw new Error('Choose lagoon, iris or amber.');
  if (
    !Array.isArray(actions) ||
    actions.length !== Object.keys(FLOWS).length ||
    !actions.every((id: unknown): id is FlowId => typeof id === 'string' && Object.hasOwn(FLOWS, id)) ||
    new Set(actions).size !== actions.length
  )
    throw new Error('Include pay, receive, swap, move, lend and manage exactly once each.');
  return Object.freeze({ version, name, layout, accent, actions: Object.freeze(actions) });
}

let cached: { source: string; skin: WalletSkin } | undefined;

// A broken appearance preference must never prevent access to a wallet.
export function readSkin(): WalletSkin | null {
  if (typeof window === 'undefined') return null;
  try {
    const source = window.localStorage.getItem(storageKey);
    if (source === null) return null;
    if (cached?.source !== source) cached = { source, skin: parseSkin(source) };
    return cached.skin;
  } catch (error) {
    console.warn('Wallet skin unavailable. Using the standard controls.', error);
    return null;
  }
}

export function installSkin(source: string | null): void {
  if (source === null) window.localStorage.removeItem(storageKey);
  else window.localStorage.setItem(storageKey, JSON.stringify(parseSkin(source)));
  window.dispatchEvent(new Event(change));
}

export function subscribeSkin(run: (skin: WalletSkin | null) => void): () => void {
  const refresh = () => run(readSkin());
  refresh();
  if (typeof window === 'undefined') return () => {};
  const sync = (event: StorageEvent) => {
    if (event.key === storageKey || event.key === null) refresh();
  };
  window.addEventListener(change, refresh);
  window.addEventListener('storage', sync);
  return () => {
    window.removeEventListener(change, refresh);
    window.removeEventListener('storage', sync);
  };
}
