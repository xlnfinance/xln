import type { SiteTheme } from '#lib/components/Landing/theme.ts';
import type { MacRelease } from '#lib/install/macos-release.ts';
import type { TestnetRelease } from '#lib/install/testnet-release.ts';
import { OPUS_INSTALL_VARIANTS } from './opus-meta.ts';

export type InstallVariantId = 'A1' | 'B1' | 'C1' | 'A2' | 'B2' | 'C2';

export type InstallVariantMeta = Readonly<{
  id: InstallVariantId;
  label: string;
  author: string;
  title: string;
  rationale: string;
  pros: readonly string[];
  cons: readonly string[];
}>;

export type InstallProps = {
  mac: MacRelease | null;
  macLoaded: boolean;
  macBytes: number;
  release: TestnetRelease;
  theme: SiteTheme;
  testnet: boolean | null;
  onOpenWallet: () => void;
  onOpenQr: () => void;
};

export type ArchitectureModeId = 'web' | 'extension' | 'desktop' | 'cli' | 'mobile' | 'hub';

export type ArchitectureMode = Readonly<{
  id: ArchitectureModeId;
  name: string;
  shortName: string;
  trustLevel: 'preview' | 'daily' | 'strong';
  frontendOrigin: string;
  frontendTrustNote: string;
  frontendLocal: boolean;
  adapterLabel: string;
  adapterDetail: string;
  runtimeHost: string;
  persistence: string;
  watchtowerNote: string;
  keyNote: string;
  summary: string;
}>;

export const SHARED_ENGINE_STATEMENT =
  'Every platform runs the exact same wallet interface and the exact same Runtime (Runtime → Entity → Account). Desktop, Extension, Mobile, and Console are thin shells that control where the interface comes from and how long the engine stays awake.';

export const DEFAULT_ARCHITECTURE_MODE: ArchitectureMode = {
  id: 'desktop',
  name: 'Desktop app (macOS / Windows / Linux)',
  shortName: 'Desktop',
  trustLevel: 'strong',
  frontendOrigin: 'localhost · Secure Upgrades',
  frontendTrustNote: 'Served from your computer over loopback. Changes only when you run an update.',
  frontendLocal: true,
  adapterLabel: 'Local loopback R-Adapter',
  adapterDetail: 'Pinned interface talking directly to the local app engine.',
  runtimeHost: 'Embedded app engine (plus bundled CLI daemon)',
  persistence: 'Hides to the menu bar tray and keeps receiving',
  watchtowerNote: 'Answers disputes automatically while awake and online.',
  keyNote: 'Local device storage, separated from normal web browsing.',
  summary: 'Everyday spending with local code integrity and background tray operation.',
};

export const ARCHITECTURE_MODES: readonly ArchitectureMode[] = [
  {
    id: 'web',
    name: 'Web browser',
    shortName: 'Web',
    trustLevel: 'preview',
    frontendOrigin: 'Remote server (xln.finance)',
    frontendTrustNote: 'Delivered on every visit. Whoever controls the server can replace the interface.',
    frontendLocal: false,
    adapterLabel: 'Same-tab R-Adapter',
    adapterDetail: 'In-memory calls inside one browser tab.',
    runtimeHost: 'Embedded inside this browser tab',
    persistence: 'Stops when you close the tab',
    watchtowerNote: 'Watchtower required for offline dispute protection.',
    keyNote: 'Browser storage, affected by site and browser extensions.',
    summary: 'Fastest way to try testnet with nothing installed. Keep balances small.',
  },
  {
    id: 'extension',
    name: 'Chrome / Brave extension',
    shortName: 'Extension',
    trustLevel: 'daily',
    frontendOrigin: 'Pinned local MV3 bundle',
    frontendTrustNote: 'No remote scripts allowed. Code changes only when the extension version updates.',
    frontendLocal: true,
    adapterLabel: 'Offscreen R-Adapter',
    adapterDetail: 'Hidden offscreen document keeps the engine alive behind the popup.',
    runtimeHost: 'Extension worker + hidden offscreen page',
    persistence: 'Keeps receiving while Chrome is open',
    watchtowerNote: 'Use a watchtower for times when Chrome is completely closed.',
    keyNote: 'Isolated Chrome profile vault with zero host permissions.',
    summary: 'Great daily balance in the browser without trusting per-visit web code.',
  },
  DEFAULT_ARCHITECTURE_MODE,
  {
    id: 'cli',
    name: 'Console daemon (curl / bunx / npm)',
    shortName: 'Console',
    trustLevel: 'strong',
    frontendOrigin: 'localhost:8080 · Secure Upgrades',
    frontendTrustNote: 'Served by your own background node. Remote websites cannot swap it.',
    frontendLocal: true,
    adapterLabel: 'Authenticated localhost R-Adapter',
    adapterDetail: 'Browser connects locally to your independent node process.',
    runtimeHost: 'Standalone Bun process + local database',
    persistence: 'Survives browser restarts until you stop the machine',
    watchtowerNote: 'Online continuously while the host stays running.',
    keyNote: 'Optional --derive-cli keeps master keys outside browser memory.',
    summary: 'Highest independence for everyday users, power users, and self-hosters.',
  },
  {
    id: 'mobile',
    name: 'Mobile app (iOS / Android)',
    shortName: 'Mobile',
    trustLevel: 'daily',
    frontendOrigin: 'Pinned local app bundle',
    frontendTrustNote: 'Packaged inside the native app shell. Updates only through app installs.',
    frontendLocal: true,
    adapterLabel: 'In-app R-Adapter',
    adapterDetail: 'Local WebView communicating with the embedded engine.',
    runtimeHost: 'Embedded inside native mobile WebView',
    persistence: 'Mobile OS suspends background execution',
    watchtowerNote: 'Watchtower strongly recommended while phone sleeps.',
    keyNote: 'Device-scoped storage inside the mobile app sandbox.',
    summary: 'Full wallet on the go; pair with a second signer or watchtower for larger amounts.',
  },
  {
    id: 'hub',
    name: 'Server / Multi-Signer Hub',
    shortName: 'Server Hub',
    trustLevel: 'strong',
    frontendOrigin: 'Operator desktop(s) (localhost)',
    frontendTrustNote: 'Each operator runs a pinned local interface; the server cannot change their UI.',
    frontendLocal: true,
    adapterLabel: 'Authenticated remote R-Adapter',
    adapterDetail: 'Encrypted remote session between each operator UI and the server Runtime.',
    runtimeHost: 'Always-on server Runtime with local disk DB',
    persistence: '24/7 uptime for routing and dispute response',
    watchtowerNote: 'Runs continuously on dedicated infrastructure.',
    keyNote: 'Supports multi-signer boards so no single laptop holds quorum.',
    summary: 'Built for hubs, liquidity operators, and organizations with shared approval.',
  },
] as const;

export const NEON_INSTALL_VARIANTS: readonly InstallVariantMeta[] = [
  {
    id: 'A1',
    label: 'A1 (Current)',
    author: 'Current',
    title: 'Original install page',
    rationale: 'Preserves the existing baseline layout, copy, and security table so every new variant can be compared directly against it.',
    pros: [
      'Familiar baseline with all existing checks and links.',
      'Direct command and download cards above the fold.',
      'Full comparison table and self-hosting recipes below.',
    ],
    cons: [
      'Does not visually diagram Frontend origin vs Runtime, Entity, and Account.',
      'Harder for new users to pick the right mode quickly without reading everything.',
    ],
  },
  {
    id: 'B1',
    label: 'B1 (Neon)',
    author: 'Neon',
    title: 'Install-first + interactive nested-box blueprint',
    rationale: 'Keeps installing front and center like Stripe docs, then adds an interactive topology inspector showing the exact same Frontend and Runtime (Runtime -> Entity -> Account) connected over R-Adapter across all 6 modes.',
    pros: [
      'All real downloads and console commands appear immediately at the top.',
      'Interactive diagram clearly contrasts Remote Server vs localhost Secure Upgrades.',
      'Shows the thin-shell architecture without overwhelming non-technical visitors.',
    ],
    cons: [
      'More information density below the fold when all modes are explored.',
      'Still asks visitors to understand channel names when choosing their first setup.',
    ],
  },
  {
    id: 'C1',
    label: 'C1 (Neon)',
    author: 'Neon',
    title: 'Guided 2-step picker + compact architecture card',
    rationale: 'Inspired by Coinbase onboarding: answer two quick questions (goal and device) and get one clear recommendation with its live trust blueprint, while every other platform remains one click below.',
    pros: [
      'Fastest decision path for first-time visitors.',
      'Immediately pairs recommendation with honest Secure Upgrades and uptime tradeoffs.',
      'Keeps the full 6-platform download shelf directly accessible underneath.',
    ],
    cons: [
      'Hides non-selected platforms one scroll lower until you open the shelf.',
      'Power users may prefer seeing all commands side by side immediately.',
    ],
  },
] as const;

export const INSTALL_VARIANTS: readonly InstallVariantMeta[] = [
  ...NEON_INSTALL_VARIANTS,
  ...OPUS_INSTALL_VARIANTS,
];

export const isInstallVariantId = (value: string | null | undefined): value is InstallVariantId =>
  INSTALL_VARIANTS.some(variant => variant.id === value);
