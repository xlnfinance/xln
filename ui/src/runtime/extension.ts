import { siteOrigin } from '@xln/core/support/site-origin';
import { isRecord } from '@xln/core/support/boundary-guards';

/** Set by native/extension/page.js before the wallet starts. */
export type XlnExtension = {
  site: string;
  /** The page that nobody sees: it receives while no window of the wallet is open. */
  hidden: boolean;
  /** The side panel, which is narrow and closes with one press. */
  panel: boolean;
  /** SHA-256 of the list of files in this copy. The build prints the same value. */
  checksum: () => Promise<string>;
  /** False for a folder that a person loaded in developer mode. */
  fromStore: () => Promise<boolean>;
  openTab: () => Promise<void>;
  /** The number on the icon. */
  setUnreadCount: (count: number) => void;
};

export const getExtension = (): XlnExtension | null =>
  typeof window === 'undefined' ? null : (window as { xlnExtension?: XlnExtension }).xlnExtension ?? null;

/** The sources of a build, written by ui/tools/release-record.ts. */
export type WalletRelease = { version: string; commit: string; committedAt: number };

export function readRelease(value: unknown): WalletRelease {
  if (!isRecord(value)) throw new Error('WALLET_RELEASE_INVALID');
  const { version, commit, committedAt } = value;
  if (typeof version !== 'string' || typeof commit !== 'string' || !/^[\da-f]{40}( with local changes)?$/.test(commit)
    || typeof committedAt !== 'number' || !Number.isSafeInteger(committedAt)) throw new Error('WALLET_RELEASE_INVALID');
  return { version, commit, committedAt };
}

/** A copy built from later sources than the site is not old. */
export const isNewer = (site: WalletRelease, own: WalletRelease): boolean => site.committedAt > own.committedAt;

const loadRelease = async (origin: string): Promise<WalletRelease> => {
  const response = await fetch(`${origin}/ui/release.json`, { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`WALLET_RELEASE_HTTP_${response.status}`);
  return readRelease(await response.json());
};

export const ownRelease = (): Promise<WalletRelease> => loadRelease(window.location.origin);
export const siteRelease = (): Promise<WalletRelease> => loadRelease(siteOrigin());
