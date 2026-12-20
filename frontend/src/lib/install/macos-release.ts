type MacBuild = Readonly<{
  version: string;
  arch: 'arm64';
  sha: string;
  sha256: string;
  url: string;
}>;

export type MacRelease = MacBuild & (
  | { channel: 'testnet'; teamId?: never }
  | { channel: 'release'; teamId: string }
);
export function isMacRelease(value: unknown): value is MacRelease {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { channel, version, arch, sha, sha256, teamId, url } = value as Record<string, unknown>;
  if (!(typeof version === 'string' && /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version)
    && arch === 'arm64'
    && typeof sha === 'string' && /^[\da-f]{40}$/.test(sha)
    && typeof sha256 === 'string' && /^[\da-f]{64}$/.test(sha256))) return false;
  if (channel === 'testnet') {
    return teamId === undefined && url === `/downloads/xln-testnet-${sha}-mac-arm64.zip`;
  }
  return channel === 'release'
    && typeof teamId === 'string' && /^[A-Z0-9]{10}$/.test(teamId)
    && url === `https://github.com/xlnfinance/xln/releases/download/v${version}/xln-finance-${version}-mac-arm64-signed-notarized.zip`;
}
