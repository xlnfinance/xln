export type InstallChannelId = 'cli' | 'web' | 'desktop' | 'mobile' | 'extension';

export type InstallChannel = Readonly<{
  id: InstallChannelId;
  group: 'native' | 'sovereign';
  title: string;
  label: string;
  summary: string;
  platforms: readonly string[];
  benefit: string;
  tradeoff: string;
  href: string;
  action: string;
  secondaryHref?: string;
  secondaryAction?: string;
  supportsQr?: boolean;
  command?: string;
}>;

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

export const LOCAL_RUNTIME_COMMAND = 'bunx --bun xlnfinance';
export const AIRGAPPED_DERIVE_COMMAND = 'bunx --bun xlnfinance --derive-cli';
export const DEFAULT_RELEASE_VERSION = 'v0.1.31';

export const GITHUB_RELEASES_URL = 'https://github.com/xlnfinance/xln/releases/latest';
export const NPM_PACKAGE_URL = 'https://www.npmjs.com/package/xlnfinance';

export const MOBILE_QR_TARGETS = [
  {
    id: 'install',
    label: 'Install Hub',
    url: 'https://xln.finance/install',
    note: 'Open this install hub directly on your phone for APK / TestFlight links.',
  },
  {
    id: 'wallet',
    label: 'Web Wallet',
    url: 'https://xln.finance/ui/',
    note: 'Launch the mobile web wallet directly in your phone browser.',
  },
] as const;

export const INSTALL_CHANNELS: readonly InstallChannel[] = [
  {
    id: 'desktop',
    group: 'native',
    title: 'Desktop',
    label: 'macOS · Win · Linux',
    summary: 'Standalone desktop app with local wallet code, native links, and background sync.',
    platforms: ['macOS Apple Silicon', 'Windows', 'Linux'],
    benefit: 'On Mac, the unlocked app can receive payments from the menu bar.',
    tradeoff: 'Quitting XLN, losing connectivity or putting the Mac to sleep interrupts live receipt.',
    href: GITHUB_RELEASES_URL,
    action: 'Download',
  },
  {
    id: 'mobile',
    group: 'native',
    title: 'Mobile',
    label: 'iOS · Android',
    summary: 'Full xln wallet packaged for iPhone, iPad, and Android.',
    platforms: ['iOS TestFlight', 'Android APK'],
    benefit: 'Biometric OS protection, push dispute alerts, and native payment links.',
    tradeoff: 'iOS ships through TestFlight; Android through a signed APK or Google Play.',
    href: GITHUB_RELEASES_URL,
    action: 'Download',
    supportsQr: true,
  },
  {
    id: 'extension',
    group: 'native',
    title: 'Browser Extension',
    label: 'Chrome',
    summary: 'Pinned Chrome extension with strict CSP and zero website permissions.',
    platforms: ['Chromium / Brave'],
    benefit: 'Isolated from web pages with zero arbitrary host permissions.',
    tradeoff: 'Unsigned builds use Developer mode; auto-updates require Chrome Web Store.',
    href: GITHUB_RELEASES_URL,
    action: 'Download',
  },
  {
    id: 'cli',
    group: 'sovereign',
    title: 'CLI / Local Server',
    label: 'Recommended',
    summary: 'One command starts a persistent background node on 127.0.0.1:8080.',
    platforms: ['macOS', 'Windows', 'Linux'],
    benefit: 'Keeps running after you close the browser and guards your channels.',
    tradeoff: 'Requires Bun and a terminal.',
    href: NPM_PACKAGE_URL,
    action: 'Package details',
    command: LOCAL_RUNTIME_COMMAND,
  },
  {
    id: 'web',
    group: 'sovereign',
    title: 'Web Wallet',
    label: 'Instant',
    summary: 'Open immediately in any browser with nothing to install.',
    platforms: ['Main UI (/ui/)', 'Alt Shell (/app)'],
    benefit: 'Fastest way to try xln on any device.',
    tradeoff: 'The server can replace the code you receive. This is fundamental and cannot be fixed.',
    href: '/ui/',
    action: 'Open Wallet',
    secondaryHref: '/app',
    secondaryAction: 'Alt Shell',
  },
] as const;

export const SECURITY_TRADEOFF_SURFACES: readonly SecuritySurfaceRow[] = [
  {
    id: 'cli',
    name: 'CLI Daemon / Server',
    subtitle: 'Self-managed uptime',
    href: NPM_PACKAGE_URL,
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
    href: GITHUB_RELEASES_URL,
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
      tier: 'high',
      badge: 'Check signatures',
      detail: 'Verify published signatures and checksums. Local test builds can be unsigned.',
    },
  },
  {
    id: 'extension',
    name: 'Chrome Extension',
    subtitle: 'Good daily balance',
    href: GITHUB_RELEASES_URL,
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
