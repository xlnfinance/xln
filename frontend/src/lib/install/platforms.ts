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
  bunx: `bunx --bun ${url}`,
  npx: `npx --yes -p bun -p ${url} xlnfinance`,
});
/** Derives the wallet's keys in the terminal, so that no browser ever holds the passphrase. */
export const deriveCommand = (url: string): string => `${launcherCommands(url).bunx} --derive-cli`;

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
    benefit: 'Biometric protection of the system, push alerts about disputes and payment links.',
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
      tier: 'high',
      badge: 'Check the build',
      detail: 'Verify checksums against signed manifest on /releases or build from source.',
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
      detail: 'Active while Chrome runs; pair with a standalone watchtower when offline.',
    },
    verification: {
      tier: 'medium',
      badge: 'Zip / Web Store',
      detail: 'Compare unpacked release hash against /releases until Web Store listing is live.',
    },
  },
  {
    id: 'web',
    name: 'Web Wallet',
    subtitle: 'Quick preview & small floats',
    href: '/ui/',
    codeIntegrity: {
      tier: 'limited',
      badge: 'Server-Served',
      detail: 'Server sends fresh JS on every reload — inherent limitation of any web app.',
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
