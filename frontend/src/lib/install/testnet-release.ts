/**
 * The files of the current testnet release that a stranger can download. `/testnet-release.json` is `{}` until the
 * release is published, and a file that is not listed there is shown as "soon". The Mac file is a copy of the build that
 * the site offers: the page and install.sh take that one from the site, by its own record. See macos-release.ts.
 */
export const RELEASE_FILES = {
  launcher: 'xlnfinance.tgz',
  macos: 'xln-wallet-mac-arm64.zip',
  windows: 'xln-wallet-windows-x64.zip',
  linux: 'xln-wallet-linux-x64.tar.gz',
  chrome: 'xln-wallet-chrome.zip',
  android: 'xln-wallet-android-testnet.apk',
} as const;

export type ReleaseFile = Readonly<{ url: string; sha256: string; bytes: number }>;
export type TestnetRelease = Readonly<Partial<Record<keyof typeof RELEASE_FILES, ReleaseFile>>>;

export const testnetFileUrl = (sha: string, id: keyof typeof RELEASE_FILES): string =>
  `https://github.com/xlnfinance/xln/releases/download/testnet-${sha.slice(0, 9)}/${RELEASE_FILES[id]}`;

/** The page builds every address itself, so a wrong record cannot send a person to another site. */
export function readTestnetRelease(value: unknown): TestnetRelease {
  if (!value || typeof value !== 'object') return {};
  const { sha, files } = value as Record<string, unknown>;
  if (typeof sha !== 'string' || !/^[\da-f]{40}$/.test(sha) || !files || typeof files !== 'object') return {};
  const release: Partial<Record<keyof typeof RELEASE_FILES, ReleaseFile>> = {};
  for (const id of ['launcher', 'macos', 'windows', 'linux', 'chrome', 'android'] as const) {
    const file = (files as Record<string, unknown>)[id];
    if (!file || typeof file !== 'object') continue;
    const { sha256, bytes } = file as Record<string, unknown>;
    if (typeof sha256 !== 'string' || !/^[\da-f]{64}$/.test(sha256) || !Number.isSafeInteger(bytes) || Number(bytes) <= 0) continue;
    release[id] = {
      url: testnetFileUrl(sha, id),
      sha256,
      bytes: Number(bytes),
    };
  }
  return release;
}
