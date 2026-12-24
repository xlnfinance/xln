import { normalizeLoopbackUrl } from '../../network/p2p/loopback-url';

/**
 * Networks are a list. An entry of jurisdictions.json names its place in it (`/rpc` the first, `/rpc2` the second, and
 * so on without an end), and the server that starts is told the address of each place. The entry never holds the
 * address, because wallets read the entry and an address can carry a paid key.
 */
export type RpcUrls = Readonly<Record<number, string>>;

const SLOT = '([2-9]|[1-9][0-9]{1,5})';
const PUBLIC_PATH = new RegExp(`^/rpc${SLOT}?$`);
const LOCAL_PATH = new RegExp(`^/(?:api/)?rpc${SLOT}?(?:\\?.*)?$`);

export const rpcPublicPath = (slot: number): string => slot === 1 ? '/rpc' : `/rpc${slot}`;
export const rpcUrlFlag = (slot: number): string => slot === 1 ? '--rpc-url' : `--rpc${slot}-url`;
export const rpcUrlEnv = (slot: number): string => slot === 1 ? 'ANVIL_RPC' : `ANVIL_RPC${slot}`;

const slotOf = (pattern: RegExp, path: string): number | null => {
  const match = pattern.exec(path);
  return match ? Number(match[1] ?? 1) : null;
};
export const rpcSlotOfPublicPath = (path: string): number | null => slotOf(PUBLIC_PATH, path);
/** The same places as a child process of this server writes them, with `/api` or a query. */
export const rpcSlotOfLocalPath = (path: string): number | null => slotOf(LOCAL_PATH, path);

/** The place of an entry, also when a stand wrote the local address itself into the entry. */
export const rpcSlotOf = (rpc: unknown, urls: RpcUrls): number | null => {
  const raw = String(rpc ?? '').trim();
  const slot = rpcSlotOfPublicPath(raw);
  if (slot !== null || !raw) return slot;
  const found = Object.entries(urls).find(([, url]) => url && normalizeLoopbackUrl(url) === normalizeLoopbackUrl(raw));
  return found ? Number(found[0]) : null;
};

/** The places after the first one that this server has an address for, in order. */
export const secondaryRpcSlots = (urls: RpcUrls): number[] =>
  Object.keys(urls).map(Number).filter(slot => slot > 1 && urls[slot]).sort((left, right) => left - right);

export const isRpcUrlFlag = (arg: string): boolean => new RegExp(`^--rpc${SLOT}?-url(?:=|$)`).test(arg);

/** Every address given by a flag or, without one, by the environment. */
export const readRpcUrls = (
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  getArg: (name: string, defaultValue: string) => string,
): Record<number, string> => {
  const named = [
    ...argv.map(arg => new RegExp(`^--rpc${SLOT}-url(?:=|$)`).exec(arg)?.[1]),
    ...Object.keys(env).map(name => new RegExp(`^ANVIL_RPC${SLOT}$`).exec(name)?.[1]),
  ].flatMap(slot => slot === undefined ? [] : [Number(slot)]);
  const urls: Record<number, string> = {};
  for (const slot of new Set([1, 2, ...named])) {
    const fromEnv = env[rpcUrlEnv(slot)] || (slot === 2 ? env['RPC_TRON'] : '') || '';
    urls[slot] = getArg(rpcUrlFlag(slot), fromEnv);
  }
  return urls;
};
