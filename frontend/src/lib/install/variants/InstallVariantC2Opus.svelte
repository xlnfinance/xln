<script lang="ts">
  import { onMount } from 'svelte';
  import { Check, Copy, Download, Globe, QrCode } from 'lucide-svelte';
  import { GITHUB_RELEASES_URL, launcherCommands, MAC_INSTALL_COMMAND } from '#lib/install/platforms.ts';
  import RunItYourself from '#lib/install/RunItYourself.svelte';
  import SecurityTradeoffs from '#lib/install/SecurityTradeoffs.svelte';
  import type { ReleaseFile } from '#lib/install/testnet-release.ts';
  import {
    ARCHITECTURE_MODES,
    SHARED_ENGINE_STATEMENT,
    type ArchitectureMode,
    type ArchitectureModeId,
    type InstallProps,
  } from './model.ts';

  /** The hash of each tab is also its link, for example /install#extension. */
  const TABS = [
    { id: 'cli', hash: 'console', name: 'Console', testid: 'install-channel-cli' },
    { id: 'desktop', hash: 'desktop', name: 'Desktop', testid: 'install-channel-desktop' },
    { id: 'extension', hash: 'extension', name: 'Extension', testid: 'install-channel-extension' },
    { id: 'mobile', hash: 'mobile', name: 'Mobile', testid: 'install-channel-mobile' },
    { id: 'web', hash: 'web', name: 'Web', testid: 'install-channel-web' },
    { id: 'hub', hash: 'hub', name: 'Hub', testid: 'install-channel-hub' },
  ] as const;

  /** The rows under the drawings. They follow the drawing from top to bottom. */
  const LAYERS: readonly Readonly<{ name: string; read: (mode: ArchitectureMode) => string }>[] = [
    { name: 'Interface code from', read: mode => mode.frontendOrigin },
    { name: 'R-Adapter', read: mode => mode.adapterLabel },
    { name: 'Runtime lives in', read: mode => mode.runtimeHost },
    { name: 'Stays awake', read: mode => mode.persistence },
  ];

  /** The shortest form of `persistence`, for the bar at the foot of each drawing. */
  const AWAKE: Readonly<Record<ArchitectureModeId, string>> = {
    web: 'while the tab is open',
    extension: 'while Chrome runs',
    desktop: 'also in the tray',
    cli: 'while the machine is on',
    mobile: 'while on screen',
    hub: 'day and night',
  };

  let { mac, macLoaded, macBytes, release, testnet, onOpenWallet, onOpenQr }: InstallProps = $props();

  let active = $state<ArchitectureModeId>('cli');
  let copied = $state('');

  const modeOf = (id: ArchitectureModeId): ArchitectureMode => {
    const found = ARCHITECTURE_MODES.find(item => item.id === id);
    if (!found) throw new Error(`INSTALL_MODE_UNKNOWN: ${id}`);
    return found;
  };
  const size = (bytes: number): string => (bytes ? `${Math.round(bytes / 1e6)} MB` : '');

  const mode = $derived(modeOf(active));
  const tab = $derived(TABS.find(item => item.id === active) ?? TABS[0]);
  const commands = $derived(release.launcher ? launcherCommands(release.launcher.url) : null);
  const consoleRows = $derived([
    { name: 'curl', note: 'Mac with Apple silicon. Installs the application and the xln command, and checks the checksum.', command: mac ? MAC_INSTALL_COMMAND : null },
    { name: 'bunx', note: 'Any system with Bun 1.3 or newer. Starts your node and opens localhost:8080.', command: commands?.bunx ?? null },
    { name: 'npm', note: 'Any system with Node.js; Bun comes with it. Starts your node and opens localhost:8080.', command: commands?.npx ?? null },
  ]);
  const macFile = $derived<ReleaseFile | null>(mac && { url: mac.url, sha256: mac.sha256, bytes: macBytes });

  onMount(() => {
    const agent = navigator.userAgent;
    // An iPad presents itself as a Mac, but only the iPad has a touch screen.
    if (/Android|iPhone|iPad/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)) active = 'mobile';
    followHash();
  });

  function followHash(): void {
    const target = TABS.find(item => `#${item.hash}` === window.location.hash);
    if (target) active = target.id;
  }

  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      copied = text;
      setTimeout(() => { if (copied === text) copied = ''; }, 1600);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  /** Arrow keys move between the tabs of one list, as a screen reader announces them. */
  function moveTab(event: KeyboardEvent): void {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step || !(event.currentTarget instanceof HTMLElement)) return;
    const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]')];
    const next = tabs[(tabs.findIndex(item => item === document.activeElement) + step + tabs.length) % tabs.length];
    next?.focus();
    next?.click();
  }
</script>

<svelte:window onhashchange={followHash} />

{#snippet fileRow(name: string, note: string, file: ReleaseFile | null, waiting: string)}
  <div class="entry">
    <div class="label"><h3>{name}</h3><p>{note}</p></div>
    {#if file}
      <button type="button" class="hash" title={file.sha256} aria-label={`Copy the SHA-256 checksum for ${name}`} onclick={() => copy(file.sha256)}>
        SHA-256 <code>{file.sha256.slice(0, 6)}…{file.sha256.slice(-6)}</code>
        {#if copied === file.sha256}<Check size={14} />{:else}<Copy size={14} />{/if}
      </button>
      <a class="site-button" href={file.url} download aria-label={`Download for ${name}`}><Download size={16} /> {size(file.bytes) || 'Download'}</a>
    {:else}
      <span class="soon">{waiting}</span>
    {/if}
  </div>
{/snippet}

<!-- One mode cut open. The dashed line is the edge of a machine: what lies above it comes from somewhere else. -->
{#snippet cutaway(item: ArchitectureMode)}
  <svg viewBox="0 0 180 256" aria-hidden="true">
    {#if item.frontendLocal}
      <rect class="package" x="55" y="2" width="70" height="24" rx="6" />
      <text x="90" y="18" text-anchor="middle">update</text>
      <path class="gated" d="M90 26V66" />
      <path class="gate" d="M80 46H100" />
    {:else}
      <rect class="server" x="40" y="2" width="100" height="24" rx="6" />
      <text class="danger" x="90" y="18" text-anchor="middle">remote server</text>
      <path class="open" d="M90 26V66M84 60 90 66 96 60" />
    {/if}
    <path class="edge" d="M2 46H74M106 46H178" />

    {#if item.id === 'hub'}
      <rect class="frontend" x="18" y="60" width="144" height="26" rx="7" />
      <rect class="frontend" x="14" y="64" width="152" height="26" rx="7" />
    {/if}
    <rect class="frontend" class:danger={!item.frontendLocal} x="10" y="68" width="160" height="28" rx="7" />
    <text class="strong" x="90" y="86" text-anchor="middle">{item.id === 'hub' ? 'Frontends' : 'Frontend'}</text>

    <path class="wire" d="M90 96V130" />
    {#if item.id === 'hub'}<path class="edge" d="M2 113H82M98 113H178" />{/if}
    <circle class="plug" cx="90" cy="113" r="4.5" />

    <rect class="outer" x="10" y="130" width="160" height="90" rx="9" />
    <text x="20" y="146">Runtime</text>
    <rect class="middle" x="20" y="153" width="140" height="59" rx="7" />
    <text x="30" y="169">Entity</text>
    <rect class="inner" x="30" y="176" width="120" height="28" rx="5" />
    <text class="strong" x="90" y="194" text-anchor="middle">Account</text>

    <text class="life" x="90" y="246" text-anchor="middle">{AWAKE[item.id]}</text>
  </svg>
{/snippet}

<div data-testid="install-variant-c2">
  <section class="column intro">
    <h1>Install xln</h1>
    <p class="lede">One wallet, six ways to run it.{#if testnet !== false}{' '}<span class:unknown={testnet === null}>This is the testnet: test funds have no real value.</span>{/if}</p>

    <div class="tabs" role="tablist" tabindex="-1" aria-label="Way to run xln" onkeydown={moveTab}>
      {#each TABS as item (item.id)}
        <button type="button" role="tab" id={item.hash} aria-controls="c2-panel" aria-selected={active === item.id} tabindex={active === item.id ? 0 : -1} onclick={() => { active = item.id; }}>{item.name}</button>
      {/each}
    </div>

    <div id="c2-panel" role="tabpanel" aria-labelledby={tab.hash} data-testid={tab.testid}>
      <p class="summary">{mode.summary}{#if active === 'cli'}{' '}<strong>Recommended.</strong>{/if}</p>

      {#if active === 'cli'}
        {#each consoleRows as row (row.name)}
          {@const command = row.command}
          <div class="entry console">
            <div class="label"><h3>{row.name}</h3><p>{row.note}</p></div>
            {#if command}
              <div class="command">
                <code>{command}</code>
                <button type="button" class="site-button" aria-label={`Copy the ${row.name} command`} onclick={() => copy(command)}>
                  {#if copied === command}<Check size={16} /> Copied{:else}<Copy size={16} /> Copy{/if}
                </button>
              </div>
            {:else}
              <span class="soon">{row.name === 'curl' && !macLoaded ? 'Checking…' : 'Soon'}</span>
            {/if}
          </div>
        {/each}
        <p class="after">curl runs a script from our site. <a href="/install.sh">Read it first</a></p>
      {:else if active === 'desktop'}
        {@render fileRow('macOS', 'Apple silicon', macFile, macLoaded ? 'Soon' : 'Checking…')}
        {@render fileRow('Windows', '64-bit Intel and AMD', release.windows ?? null, 'Soon')}
        {@render fileRow('Linux', '64-bit Intel and AMD', release.linux ?? null, 'Soon')}
        <details>
          <summary>Your system may warn you. How to open it</summary>
          <p>These test builds have no paid developer signature. Compare the checksum to be sure that the file is ours.</p>
          <p><strong>macOS:</strong> press Done on the warning, then open System Settings → Privacy &amp; Security and press Open Anyway.</p>
          <p><strong>Windows:</strong> open Xln Wallet.exe, press More info, then Run anyway.</p>
          <p><strong>Linux:</strong> open xln-wallet in the unpacked folder.</p>
        </details>
      {:else if active === 'extension'}
        {@render fileRow('Chrome and Brave', 'No access to the sites you visit', release.chrome ?? null, 'Soon')}
        <ol>
          <li>Unpack the downloaded file.</li>
          <li>Open <code>chrome://extensions</code> and turn on Developer mode.</li>
          <li>Press Load unpacked and choose the folder.</li>
        </ol>
        <p class="after">A hidden page keeps the engine running while Chrome is open, also when the popup is closed.</p>
      {:else if active === 'mobile'}
        {@render fileRow('Android', 'Test APK, installed by hand', release.android ?? null, 'Soon')}
        {@render fileRow('iPhone and iPad', 'Through TestFlight', null, 'Soon')}
        <div class="entry">
          <div class="label"><h3>Web wallet on this or another phone</h3><p>Runs in the browser, with the risks of the web preview</p></div>
          <button type="button" class="site-quiet" onclick={onOpenQr}><QrCode size={16} /> QR code</button>
        </div>
        <p class="after">A phone pauses apps in the background. Use <a href="#hub">a watchtower</a> with it. Save your backup before you replace an older test APK.</p>
      {:else if active === 'web'}
        <div class="entry">
          <div class="label"><h3>Web preview</h3><p>Any computer or phone, nothing to install</p></div>
          <button type="button" class="site-button" data-testid="landing-open-react" onclick={onOpenWallet}><Globe size={16} /> Open</button>
        </div>
        <p class="warning"><strong>Server compromise risk.</strong> The server sends the wallet’s code on every visit. Whoever breaks into the server can take your money. It has no node of its own.</p>
      {:else}
        <div class="servers"><RunItYourself launcherUrl={release.launcher?.url} /></div>
      {/if}
    </div>

    <p class="elsewhere">
      {#if active !== 'web'}
        <button type="button" class="inline" data-testid="landing-open-react" onclick={onOpenWallet}>Open the web preview</button>
      {/if}
      <a href={GITHUB_RELEASES_URL} target="_blank" rel="noreferrer">All builds on GitHub</a>
    </p>
  </section>

  <section class="site-wide compare" aria-labelledby="c2-compare">
    <h2 id="c2-compare">The same engine, cut open six times</h2>
    <p class="lead">{SHARED_ENGINE_STATEMENT}</p>
    <p class="lead">The dashed line is the edge of a machine. On the web, new interface code crosses it on every visit. Everywhere else it crosses only when you update.</p>

    <div class="drawings" role="group" aria-label="Choose a mode to read about">
      {#each ARCHITECTURE_MODES as item (item.id)}
        <button type="button" aria-pressed={active === item.id} aria-controls="c2-detail" onclick={() => { active = item.id; }}>
          <strong>{item.shortName}</strong>
          {@render cutaway(item)}
        </button>
      {/each}
    </div>

    <div class="layers">
      {#each LAYERS as row (row.name)}
        <h3>{row.name}</h3>
        <ul>
          {#each ARCHITECTURE_MODES as item (item.id)}
            <li class:current={active === item.id} class:danger={row === LAYERS[0] && !item.frontendLocal}><span>{item.shortName}</span>{row.read(item)}</li>
          {/each}
        </ul>
      {/each}
    </div>

    <div class="detail" id="c2-detail" aria-live="polite">
      <div><h3>{mode.name}</h3><a href="#{tab.hash}">Install this way</a></div>
      <dl>
        <div><dt>Who can change the interface</dt><dd>{mode.frontendTrustNote}</dd></div>
        <div><dt>How it reaches the engine</dt><dd>{mode.adapterDetail}</dd></div>
        <div><dt>Where the keys are</dt><dd>{mode.keyNote}</dd></div>
        <div><dt>Who answers a dispute</dt><dd>{mode.watchtowerNote}</dd></div>
      </dl>
    </div>
  </section>

  <SecurityTradeoffs />
</div>

<style>
  .column {
    width: min(860px, 100% - 64px);
    margin-inline: auto;
  }

  .intro {
    padding-top: clamp(40px, 6vw, 92px);
  }

  .lede {
    margin: 16px 0 clamp(32px, 4vw, 52px);
    color: var(--ink-2);
    font-size: 18px;
  }

  .tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 0 28px;
    border-bottom: 1px solid var(--line);
  }

  .tabs button {
    min-height: 46px;
    margin-bottom: -1px;
    padding: 0;
    border: 0;
    border-bottom: 2px solid transparent;
    background: transparent;
    color: var(--ink-3);
    font: inherit;
    font-size: 16px;
    font-weight: 550;
    cursor: pointer;
    scroll-margin-top: 110px;
  }

  .tabs button:hover {
    color: var(--ink);
  }

  .tabs button[aria-selected='true'] {
    border-bottom-color: var(--ink);
    color: var(--ink);
  }

  .summary {
    padding: 26px 0;
    font-size: 17px;
  }

  .summary strong {
    color: var(--own);
  }

  .entry {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto 136px;
    align-items: center;
    gap: 8px 28px;
    padding: 20px 0;
    border-top: 1px solid var(--line);
  }

  .entry.console {
    grid-template-columns: minmax(0, 1fr);
    gap: 14px;
  }

  .label {
    min-width: 0;
  }

  .label h3 {
    font-size: 16px;
  }

  .label p {
    color: var(--ink-3);
    font-size: 15px;
  }

  .entry > :global(.site-button),
  .entry > :global(.site-quiet),
  .soon {
    grid-column: 3;
  }

  .entry.console .soon {
    grid-column: 1;
    text-align: left;
  }

  .soon {
    color: var(--ink-3);
    font-size: 15px;
    text-align: center;
  }

  .command {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 9px 9px 9px 18px;
    border-radius: 11px;
    background: var(--card);
  }

  .command code {
    flex: 1;
    min-width: 0;
    font-size: 15px;
    overflow-wrap: anywhere;
    user-select: all;
  }

  .hash {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-height: 32px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--ink-3);
    font: inherit;
    font-size: 13px;
    white-space: nowrap;
    cursor: pointer;
  }

  .hash:hover {
    color: var(--ink);
  }

  .after,
  details,
  ol,
  .warning {
    padding: 20px 0;
    border-top: 1px solid var(--line);
    color: var(--ink-2);
    font-size: 15px;
  }

  .intro ol {
    display: grid;
    gap: 6px;
    padding-left: 20px;
  }

  summary {
    color: var(--ink);
    font-weight: 550;
    cursor: pointer;
  }

  details p {
    margin-top: 10px;
  }

  .warning strong {
    color: var(--risk);
  }

  .servers {
    padding-bottom: 20px;
  }

  .elsewhere {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 24px;
    padding-top: 20px;
    border-top: 1px solid var(--line);
    font-size: 15px;
  }

  .inline {
    padding: 0;
    border: 0;
    background: none;
    color: var(--ink);
    font: inherit;
    text-decoration: underline;
    text-decoration-color: var(--line);
    text-underline-offset: 3px;
    cursor: pointer;
  }

  .compare {
    padding-top: clamp(80px, 9vw, 136px);
  }

  .lead {
    max-width: 46em;
    margin-top: 16px;
    color: var(--ink-2);
  }

  .drawings {
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
    margin-top: 40px;
    border-top: 1px solid var(--line);
  }

  .drawings button {
    min-width: 0;
    padding: 16px 12px 12px;
    border: 0;
    border-bottom: 2px solid transparent;
    background: transparent;
    color: var(--ink-2);
    font: inherit;
    font-size: 15px;
    text-align: center;
    cursor: pointer;
  }

  .drawings button:hover {
    background: var(--press);
  }

  .drawings button[aria-pressed='true'] {
    border-bottom-color: var(--ink);
    background: var(--card);
  }

  .drawings svg {
    display: block;
    width: 100%;
    max-width: 210px;
    height: auto;
    margin: 14px auto 0;
  }

  text {
    fill: var(--ink-2);
    font-size: 12px;
  }

  text.strong {
    fill: var(--ink);
    font-weight: 600;
  }

  text.danger {
    fill: var(--risk);
  }

  text.life {
    fill: var(--ink);
    font-size: 13px;
  }

  .package,
  .outer,
  .inner {
    fill: var(--well);
    stroke: var(--line);
  }

  .middle,
  .frontend {
    fill: var(--card);
    stroke: var(--line);
  }

  .frontend.danger,
  .server {
    fill: var(--risk-bg);
    stroke: var(--risk);
  }

  .gated,
  .gate,
  .open,
  .wire {
    fill: none;
    stroke-width: 1.5;
  }

  .gated {
    stroke: var(--own);
    stroke-dasharray: 2 4;
  }

  .gate {
    stroke: var(--own);
    stroke-width: 3;
    stroke-linecap: round;
  }

  .open {
    stroke: var(--risk);
  }

  .edge {
    fill: none;
    stroke: var(--ink-3);
    stroke-dasharray: 3 4;
  }

  .wire {
    stroke: var(--promise);
  }

  .plug {
    fill: var(--promise);
  }

  .layers h3 {
    padding: 16px 12px 0;
    border-top: 1px solid var(--line);
    color: var(--ink-3);
    font-size: 14px;
    font-weight: 400;
  }

  .layers ul {
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
    padding: 0;
    list-style: none;
  }

  .layers li {
    padding: 6px 12px 16px;
    color: var(--ink-2);
    font-size: 14px;
    line-height: 1.45;
    overflow-wrap: anywhere;
  }

  .layers li.current {
    color: var(--ink);
    font-weight: 600;
  }

  .layers li.danger {
    color: var(--risk);
  }

  .layers li span {
    display: none;
  }

  .detail {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 3fr);
    gap: 24px 40px;
    padding: 32px 12px 0;
    border-top: 1px solid var(--ink);
  }

  .detail a {
    display: inline-block;
    margin-top: 8px;
    font-size: 15px;
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .detail dl {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 20px 40px;
    margin: 0;
    font-size: 15px;
  }

  .detail dt {
    color: var(--ink-3);
  }

  .detail dd {
    margin: 2px 0 0;
  }

  @media (max-width: 1080px) {
    .drawings {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }

    /* Six columns do not fit any more: each layer becomes a list of the six modes. */
    .layers ul {
      grid-template-columns: minmax(0, 1fr);
      padding: 6px 0 14px;
    }

    .layers li {
      display: grid;
      grid-template-columns: 104px minmax(0, 1fr);
      gap: 12px;
      padding: 4px 12px;
    }

    .layers li span {
      display: inline;
    }

    .detail {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  @media (max-width: 640px) {
    .column {
      width: calc(100% - 40px);
    }

    .tabs {
      gap: 0 20px;
    }

    .entry {
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 8px 16px;
    }

    .entry > :global(.site-button),
    .entry > :global(.site-quiet),
    .soon {
      grid-column: 2;
    }

    .entry .hash {
      grid-area: 2 / 1 / auto / -1;
      justify-self: start;
    }

    .command {
      flex-direction: column;
      align-items: stretch;
      padding: 14px;
    }

    .drawings {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .drawings button {
      padding-inline: 6px;
    }

    .layers h3,
    .layers li,
    .detail {
      padding-inline: 0;
    }

    .detail dl {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
