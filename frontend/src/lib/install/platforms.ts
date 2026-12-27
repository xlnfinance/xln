export type TradeoffTier = 'high' | 'medium' | 'limited';

export type TradeoffMetric = Readonly<{
  tier: TradeoffTier;
  badge: string;
  detail: string;
}>;

export type SecuritySurfaceRow = Readonly<{
  id: 'web' | 'extension' | 'native' | 'cli';
  name: string;
  subtitle: string;
  href: string;
  codeIntegrity: TradeoffMetric;
  keyCustody: TradeoffMetric;
  liveness: TradeoffMetric;
  verification: TradeoffMetric;
}>;

export const MAC_INSTALL_COMMAND = 'curl -fsSL https://xln.finance/install.sh | bash';
export type LauncherId = 'bunx' | 'npx' | 'curl';

/** The node package comes from the release of its exact commit. Bun runs it, so npx brings Bun along. */
export const launcherCommands = (url: string): Readonly<Record<Exclude<LauncherId, 'curl'>, string>> => ({
  bunx: `bunx --bun xlnfinance@${url}`,
  npx: `npx --yes -p bun -p ${url} xlnfinance`,
});

/** `--derive-cli` makes the keys in the terminal, so that no browser ever holds the passphrase. */
export const hubLines = (url: string | undefined): readonly string[] => [
  ...(url ? [`alias xln='${launcherCommands(url).bunx}'`] : []),
  'xln hub --derive-cli',
  'xln hub status',
  'xln hub connect <your ID> <hub ID> <token ID>',
  'xln hub register <your ID> "My hub"',
];

export const WATCHTOWER_LINES = [
  'git clone https://github.com/xlnfinance/xln && cd xln && bun install',
  'echo "XLN_WATCHTOWER_PRIVATE_KEY=0x$(openssl rand -hex 32)" >> .env',
  'bun run watchtower --enable-last-resort-agent',
  'curl localhost:9100/healthz   # in a second window',
] as const;

/** No released version has these yet. */
export const JURISDICTION_LINES = [
  'bun run jurisdiction:new acme --chain-id 3913370042 --validators 4',
  'bun run jurisdiction show acme',
  'bun run jurisdiction test-tokens acme',
] as const;

export const GITHUB_RELEASES_URL = 'https://github.com/xlnfinance/xln/releases';

export const MOBILE_QR_TARGETS = [
  {
    id: 'install',
    label: 'Install page',
    url: 'https://xln.finance/install',
    note: 'Open this page on your phone.',
  },
  {
    id: 'wallet',
    label: 'Web Wallet',
    url: 'https://xln.finance/ui/',
    note: 'Launch the mobile web wallet directly in your phone browser.',
  },
] as const;

/** Beside the three ways that InstallOptions.svelte offers. No build of these fits the current testnet yet. */
export const MORE_CHANNELS = [
  {
    id: 'mobile',
    title: 'iPhone, iPad and Android',
    summary: 'The full xln wallet as an application for the phone.',
    benefit: 'The wallet’s code is on the phone. Unlocking with a fingerprint or face and alerts about disputes are planned.',
    tradeoff: 'iOS will come through TestFlight, Android as a signed APK or through Google Play.',
  },
  {
    id: 'extension',
    title: 'Chrome extension',
    summary: 'For Chrome and Brave, with fixed code and no access to the sites you visit.',
    benefit: 'Remote scripts cannot run in it. The code changes only with a new version.',
    tradeoff: 'Until it is in the Chrome Web Store, you load it in Developer mode and update it yourself.',
  },
] as const;

export const SECURITY_TRADEOFF_SURFACES: readonly SecuritySurfaceRow[] = [
  {
    id: 'cli',
    name: 'CLI Daemon / Server',
    subtitle: 'Self-managed uptime',
    href: '#console',
    codeIntegrity: {
      tier: 'high',
      badge: 'Full Control',
      detail: 'Auditable open-source package on your machine; remote servers cannot swap code.',
    },
    keyCustody: {
      tier: 'high',
      badge: 'Offline Capable',
      detail: '--derive-cli keeps your master keys completely outside browser memory.',
    },
    liveness: {
      tier: 'high',
      badge: 'Independent service',
      detail: 'Runs after you close the browser while the host stays online and the service is running.',
    },
    verification: {
      tier: 'medium',
      badge: 'Check the build',
      detail: 'The curl line compares a checksum. bunx and npx do not. The source is public, so you can build it yourself.',
    },
  },
  {
    id: 'native',
    name: 'Desktop & Mobile Apps',
    subtitle: 'Strong isolation',
    href: '#desktop',
    codeIntegrity: {
      tier: 'high',
      badge: 'Pinned App',
      detail: 'Bundled locally so remote website updates cannot alter wallet behavior.',
    },
    keyCustody: {
      tier: 'high',
      badge: 'Device storage',
      detail: 'Storage and unlock options depend on the operating system and build.',
    },
    liveness: {
      tier: 'medium',
      badge: 'Background',
      detail: 'Check background access on each device. On Mac, keep the wallet unlocked to receive.',
    },
    verification: {
      tier: 'medium',
      badge: 'Check the checksum',
      detail: 'Test builds have no developer signature. Compare the checksum shown beside the download.',
    },
  },
  {
    id: 'extension',
    name: 'Chrome Extension',
    subtitle: 'Good daily balance',
    href: '#extension',
    codeIntegrity: {
      tier: 'medium',
      badge: 'Pinned Bundle',
      detail: 'Strict MV3 CSP blocks remote scripts; code updates only with extension releases.',
    },
    keyCustody: {
      tier: 'medium',
      badge: 'Browser Vault',
      detail: 'Isolated from web pages with zero host permissions, inside the Chrome profile.',
    },
    liveness: {
      tier: 'medium',
      badge: 'While Chrome Open',
      detail: 'Active while Chrome runs. A watchtower of your own can answer an old state while you are offline.',
    },
    verification: {
      tier: 'medium',
      badge: 'Zip / Web Store',
      detail: 'Compare the SHA-256 checksum shown beside the download, or build it from the public source.',
    },
  },
  {
    id: 'web',
    name: 'Web Wallet',
    subtitle: 'Only for small amounts',
    href: '/ui/',
    codeIntegrity: {
      tier: 'limited',
      badge: 'Server compromise risk',
      detail: 'The server sends the wallet’s code on every visit, so whoever breaks into the server can take your money.',
    },
    keyCustody: {
      tier: 'limited',
      badge: 'Browser Storage',
      detail: 'The site and browser extensions can affect locally stored wallet data.',
    },
    liveness: {
      tier: 'limited',
      badge: 'Tab Open Only',
      detail: 'Closing the tab stops this wallet. A separate watchtower requires its own setup.',
    },
    verification: {
      tier: 'limited',
      badge: 'HTTPS Origin',
      detail: 'Depends on HTTPS host integrity unless bridged to your local daemon.',
    },
  },
] as const;
