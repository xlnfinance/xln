<script lang="ts">
  import { onMount } from 'svelte';
  import {
    Check,
    Copy,
    Download,
    Globe,
    Layers,
    Monitor,
    Puzzle,
    QrCode,
    Server,
    ShieldAlert,
    ShieldCheck,
    Smartphone,
    Terminal,
  } from 'lucide-svelte';
  import { GITHUB_RELEASES_URL, launcherCommands, MAC_INSTALL_COMMAND } from '#lib/install/platforms.ts';
  import RunItYourself from '#lib/install/RunItYourself.svelte';
  import SecurityTradeoffs from '#lib/install/SecurityTradeoffs.svelte';
  import {
    ARCHITECTURE_MODES,
    DEFAULT_ARCHITECTURE_MODE,
    SHARED_ENGINE_STATEMENT,
    type ArchitectureModeId,
    type InstallProps,
  } from './model.ts';

  let { mac, macLoaded, macBytes, release, testnet, onOpenWallet, onOpenQr }: InstallProps = $props();

  type DesktopOs = 'macos' | 'windows' | 'linux';
  type ConsoleMode = 'curl' | 'bunx' | 'npx';

  let os = $state<DesktopOs>('macos');
  let consoleMode = $state<ConsoleMode>('curl');
  let activeArch = $state<ArchitectureModeId>('desktop');
  let copied = $state('');

  const launchers = $derived(release.launcher ? launcherCommands(release.launcher.url) : null);
  const consoleCommand = $derived(consoleMode === 'curl' ? (mac ? MAC_INSTALL_COMMAND : null) : launchers?.[consoleMode] ?? null);
  const desktopFile = $derived(os === 'macos' ? (mac ? { ...mac, bytes: macBytes } : null) : release[os] ?? null);
  const arch = $derived(ARCHITECTURE_MODES.find(item => item.id === activeArch) ?? DEFAULT_ARCHITECTURE_MODE);

  onMount(() => {
    const ua = navigator.userAgent;
    if (/Windows/.test(ua)) {
      os = 'windows';
      consoleMode = 'bunx';
      activeArch = 'desktop';
    } else if (/Linux|X11/.test(ua) && !/Android/.test(ua)) {
      os = 'linux';
      consoleMode = 'bunx';
      activeArch = 'cli';
    } else if (/Android|iPhone|iPad/.test(ua)) {
      activeArch = 'mobile';
    }
  });

  async function copyText(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      copied = text;
      setTimeout(() => { if (copied === text) copied = ''; }, 1600);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }
</script>

<div class="b1-wrap" data-testid="install-variant-b1">
  <section class="site-wide hero">
    <div class="hero-copy">
      <span class="kicker">
        {#if testnet === false}XLN Wallet{:else}Testnet release · test funds only{/if}
      </span>
      <h1>Install xln</h1>
      <p class="lede">
        One wallet engine across every device. Pick a pinned local app for security, or open the web preview in one click.
      </p>
      <div class="hero-actions">
        {#if desktopFile}
          <a class="site-button" href={desktopFile.url} download data-testid="b1-hero-download">
            <Download size={16} />
            Download for {os === 'macos' ? 'macOS' : os === 'windows' ? 'Windows' : 'Linux'}
          </a>
        {/if}
        <button type="button" class="site-quiet" data-testid="landing-open-react" onclick={onOpenWallet}>
          <Globe size={16} /> Open web preview
        </button>
        <a class="arch-jump" href="#architecture-blueprint">
          <Layers size={15} /> How it stays secure
        </a>
      </div>
    </div>

    <div class="site-card console-card" id="console" data-testid="install-channel-cli">
      <div class="card-head">
        <div>
          <span class="eyebrow"><Terminal size={15} /> Console daemon</span>
          <h2>One command, your own node</h2>
        </div>
        <span class="badge badge-own">Recommended</span>
      </div>
      <div class="seg" role="tablist" aria-label="Console installer">
        {#each [['curl', 'curl (Mac)'], ['bunx', 'bunx'], ['npx', 'npm']] as const as [id, label]}
          <button type="button" role="tab" aria-selected={consoleMode === id} onclick={() => { consoleMode = id; }}>
            {label}
          </button>
        {/each}
      </div>
      {#if consoleCommand}
        <div class="cmd-box">
          <code>{consoleCommand}</code>
          <button type="button" class="site-button" onclick={() => copyText(consoleCommand)}>
            {#if copied === consoleCommand}<Check size={15} /> Copied{:else}<Copy size={15} /> Copy{/if}
          </button>
        </div>
      {:else}
        <p class="muted">{macLoaded ? 'Not published for this selector yet. Switch tabs or use the desktop download below.' : 'Checking published builds…'}</p>
      {/if}
      <p class="foot-note">
        Serves the pinned wallet UI from <strong>localhost:8080</strong> (Secure Upgrades). Keeps receiving even after you close your browser tab.
      </p>
    </div>
  </section>

  <section class="site-wide shelf" aria-label="All download channels">
    <div class="shelf-head">
      <h2>All platforms</h2>
      <a class="muted-link" href={GITHUB_RELEASES_URL} target="_blank" rel="noreferrer">All checksums &amp; builds on GitHub</a>
    </div>
    <div class="grid-6">
      <article class="site-card tile" id="desktop" data-testid="install-channel-desktop">
        <div class="tile-top">
          <span class="icon-chip own"><Monitor size={18} /></span>
          <span class="origin-tag local">localhost · Secure Upgrades</span>
        </div>
        <h3>Desktop app</h3>
        <div class="seg compact" role="tablist" aria-label="Desktop OS">
          {#each [['macos', 'macOS'], ['windows', 'Windows'], ['linux', 'Linux']] as const as [id, label]}
            <button type="button" role="tab" aria-selected={os === id} onclick={() => { os = id; }}>{label}</button>
          {/each}
        </div>
        <p>Stays in your menu bar tray and keeps answering payments locally.</p>
        {#if desktopFile}
          <a class="site-button full" href={desktopFile.url} download>
            <Download size={15} /> {os === 'macos' ? 'macOS arm64' : os === 'windows' ? 'Windows x64' : 'Linux x64'}{desktopFile.bytes ? ` · ${Math.round(desktopFile.bytes / 1e6)} MB` : ''}
          </a>
          <details class="hash-box">
            <summary>Verify SHA-256 &amp; open note</summary>
            <code>{desktopFile.sha256}</code>
          </details>
        {:else}
          <span class="soon-chip">Build coming soon</span>
        {/if}
      </article>

      <article class="site-card tile" id="extension" data-testid="install-channel-extension">
        <div class="tile-top">
          <span class="icon-chip own"><Puzzle size={18} /></span>
          <span class="origin-tag local">Pinned MV3 bundle</span>
        </div>
        <h3>Chrome / Brave extension</h3>
        <p>No remote scripts. Hidden offscreen worker keeps the engine alive while Chrome is open.</p>
        {#if release.chrome}
          <a class="site-button full" href={release.chrome.url} download>
            <Download size={15} /> Extension zip · {Math.round(release.chrome.bytes / 1e6)} MB
          </a>
          <details class="hash-box">
            <summary>Developer mode steps &amp; SHA-256</summary>
            <p>Unzip, open chrome://extensions, turn on Developer mode, click Load unpacked.</p>
            <code>{release.chrome.sha256}</code>
          </details>
        {:else}
          <span class="soon-chip">Build coming soon</span>
        {/if}
      </article>

      <article class="site-card tile" id="mobile" data-testid="install-channel-mobile">
        <div class="tile-top">
          <span class="icon-chip neutral"><Smartphone size={18} /></span>
          <span class="origin-tag local">Pinned app bundle</span>
        </div>
        <h3>Android &amp; iPhone</h3>
        <p>Local mobile bundle. Pair with a watchtower because phones pause background apps.</p>
        <div class="tile-actions">
          {#if release.android}
            <a class="site-button full" href={release.android.url} download>
              <Download size={15} /> Android APK · {Math.round(release.android.bytes / 1e6)} MB
            </a>
          {/if}
          <button type="button" class="site-quiet full" onclick={onOpenQr}><QrCode size={15} /> Open by QR code</button>
        </div>
        {#if release.android}
          <details class="hash-box">
            <summary>Testnet APK SHA-256</summary>
            <code>{release.android.sha256}</code>
          </details>
        {/if}
      </article>

      <article class="site-card tile" id="web" data-testid="install-channel-web">
        <div class="tile-top">
          <span class="icon-chip risk"><Globe size={18} /></span>
          <span class="origin-tag remote">Remote server</span>
        </div>
        <h3>Web preview</h3>
        <p>Zero install. Our server sends fresh code every visit — keep balances tiny.</p>
        <a class="site-quiet full" href="/ui/">Launch web wallet</a>
      </article>

      <article class="site-card tile wide-2" id="hub-mode">
        <div class="tile-top">
          <span class="icon-chip promise"><Server size={18} /></span>
          <span class="origin-tag local">Operator UI (localhost) → remote Runtime</span>
        </div>
        <h3>Server / Multi-Signer Hub</h3>
        <p>Run the Runtime 24/7 on dedicated servers while operators approve from pinned local desktops over authenticated R-Adapter.</p>
        <a class="site-quiet" href="#run-it-yourself">Jump to hub setup commands</a>
      </article>
    </div>
  </section>

  <section class="site-wide blueprint-section" id="architecture-blueprint" aria-labelledby="bp-title">
    <div class="bp-header">
      <div>
        <span class="kicker">Under the hood · for engineers</span>
        <h2 id="bp-title">Where your interface and engine live</h2>
        <p class="bp-lead">{SHARED_ENGINE_STATEMENT}</p>
      </div>
    </div>

    <div class="mode-tabs" role="tablist" aria-label="Deployment topology">
      {#each ARCHITECTURE_MODES as mode (mode.id)}
        <button
          type="button"
          role="tab"
          aria-selected={activeArch === mode.id}
          class="mode-tab"
          class:active={activeArch === mode.id}
          onclick={() => { activeArch = mode.id; }}
        >
          {mode.shortName}
        </button>
      {/each}
    </div>

    <div class="site-card bp-canvas">
      <div class="bp-diagram" role="img" aria-label={`${arch.name} architecture: ${arch.frontendOrigin} connected via ${arch.adapterLabel} to Runtime, Entity, and Account`}>
        <div class="box frontend-box" class:untrusted={!arch.frontendLocal}>
          <div class="box-label">Frontend UI</div>
          <div class="origin-pill" class:local={arch.frontendLocal} class:remote={!arch.frontendLocal}>
            {#if arch.frontendLocal}<ShieldCheck size={14} />{:else}<ShieldAlert size={14} />{/if}
            {arch.frontendOrigin}
          </div>
          <p>{arch.frontendTrustNote}</p>
        </div>

        <div class="wire">
          <div class="wire-line">
            <span class="wire-dot"></span>
          </div>
          <span class="wire-name">{arch.adapterLabel}</span>
          <small>{arch.adapterDetail}</small>
        </div>

        <div class="nested-runtime">
          <span class="nested-title">Runtime <small>{arch.runtimeHost}</small></span>
          <div class="nested-entity">
            <span class="nested-title">Entity <small>Signer keys, board quorum, routing</small></span>
            <div class="nested-account">
              <strong>Account</strong>
              <span>Bilateral provable channels &amp; disputes</span>
            </div>
          </div>
        </div>
      </div>

      <div class="bp-facts">
        <div><span>Persistence</span><strong>{arch.persistence}</strong></div>
        <div><span>Dispute safety</span><strong>{arch.watchtowerNote}</strong></div>
        <div><span>Key boundary</span><strong>{arch.keyNote}</strong></div>
      </div>
    </div>
  </section>

  <section class="site-wide">
    <RunItYourself launcherUrl={release.launcher?.url} />
  </section>

  <SecurityTradeoffs />
</div>

<style>
  .b1-wrap {
    padding-bottom: 16px;
  }

  .hero {
    display: grid;
    grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
    gap: 28px;
    align-items: center;
    padding-top: clamp(32px, 5vw, 68px);
  }

  .kicker {
    display: inline-block;
    margin-bottom: 10px;
    color: var(--own);
    font-size: 13px;
    font-weight: 650;
    letter-spacing: 0.02em;
    text-transform: uppercase;
  }

  .lede {
    margin: 16px 0 24px;
    color: var(--ink-2);
    font-size: 17px;
    max-width: 52ch;
  }

  .hero-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
  }

  .arch-jump {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 6px;
    color: var(--ink-2);
    font-size: 14px;
    font-weight: 550;
  }

  .arch-jump:hover {
    color: var(--ink);
  }

  .console-card {
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 24px;
    border: 1px solid var(--line);
  }

  .card-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
  }

  .eyebrow {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
    font-weight: 600;
    color: var(--ink-2);
    margin-bottom: 4px;
  }

  .console-card h2 {
    font-size: 22px;
    letter-spacing: -0.02em;
  }

  .badge {
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 650;
    white-space: nowrap;
  }

  .badge-own {
    background: var(--press);
    color: var(--own);
  }

  .seg {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 3px;
    padding: 3px;
    border-radius: 10px;
    background: var(--well);
    align-self: flex-start;
  }

  .seg button {
    min-height: 34px;
    padding: 0 12px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--ink-2);
    font: inherit;
    font-size: 13px;
    font-weight: 550;
    cursor: pointer;
  }

  .seg button[aria-selected='true'] {
    background: var(--card);
    color: var(--ink);
    box-shadow: 0 1px 2px rgb(0 0 0 / 0.14);
  }

  .seg.compact button {
    min-height: 30px;
    padding: 0 9px;
    font-size: 12px;
  }

  .cmd-box {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 10px 10px 14px;
    border-radius: 12px;
    background: var(--well);
    border: 1px solid var(--line);
  }

  .cmd-box code {
    flex: 1;
    min-width: 0;
    font-size: 13px;
    overflow-wrap: anywhere;
  }

  .foot-note,
  .muted {
    color: var(--ink-2);
    font-size: 13px;
    line-height: 1.5;
  }

  .shelf {
    padding-top: clamp(56px, 6vw, 88px);
  }

  .shelf-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    gap: 12px;
    margin-bottom: 20px;
  }

  .muted-link {
    color: var(--ink-2);
    font-size: 14px;
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .grid-6 {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 14px;
  }

  .tile {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 20px;
    border: 1px solid var(--line);
  }

  .tile.wide-2 {
    grid-column: span 2;
  }

  .tile-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }

  .icon-chip {
    display: grid;
    place-items: center;
    width: 34px;
    height: 34px;
    border-radius: 10px;
    background: var(--press);
  }

  .icon-chip.own { color: var(--own); }
  .icon-chip.promise { color: var(--promise); }
  .icon-chip.neutral { color: var(--ink); }
  .icon-chip.risk { color: var(--risk); background: var(--risk-bg); }

  .origin-tag {
    padding: 3px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
  }

  .origin-tag.local {
    background: var(--press);
    color: var(--own);
  }

  .origin-tag.remote {
    background: var(--risk-bg);
    color: var(--risk);
  }

  .tile p {
    color: var(--ink-2);
    font-size: 14px;
  }

  .tile-actions {
    display: grid;
    gap: 8px;
    margin-top: auto;
  }

  .full {
    width: 100%;
    box-sizing: border-box;
    margin-top: auto;
  }

  .soon-chip {
    margin-top: auto;
    color: var(--ink-3);
    font-size: 13px;
    font-weight: 550;
  }

  .hash-box {
    font-size: 12px;
    color: var(--ink-2);
  }

  .hash-box summary {
    cursor: pointer;
    color: var(--ink);
    font-weight: 550;
  }

  .hash-box code {
    display: block;
    margin-top: 6px;
    font-size: 11px;
    overflow-wrap: anywhere;
  }

  .blueprint-section {
    padding-top: clamp(64px, 7vw, 100px);
    padding-bottom: 40px;
  }

  .bp-lead {
    margin-top: 12px;
    color: var(--ink-2);
    max-width: 72ch;
    font-size: 15px;
  }

  .mode-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin: 24px 0 14px;
  }

  .mode-tab {
    min-height: 36px;
    padding: 0 14px;
    border: 1px solid var(--line);
    border-radius: 999px;
    background: var(--card);
    color: var(--ink-2);
    font: inherit;
    font-size: 13px;
    font-weight: 550;
    cursor: pointer;
  }

  .mode-tab.active {
    border-color: var(--ink);
    background: var(--button);
    color: var(--button-ink);
  }

  .bp-canvas {
    padding: 24px;
    border: 1px solid var(--line);
  }

  .bp-diagram {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(150px, 0.7fr) minmax(0, 1.35fr);
    gap: 16px;
    align-items: center;
  }

  .frontend-box {
    display: grid;
    gap: 10px;
    padding: 18px;
    border-radius: 14px;
    border: 1.5px solid var(--own);
    background: var(--well);
  }

  .frontend-box.untrusted {
    border-color: var(--risk);
  }

  .box-label {
    font-size: 12px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--ink-3);
  }

  .origin-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 600;
  }

  .origin-pill.local {
    background: var(--press);
    color: var(--own);
  }

  .origin-pill.remote {
    background: var(--risk-bg);
    color: var(--risk);
  }

  .frontend-box p {
    font-size: 13px;
    color: var(--ink-2);
  }

  .wire {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 6px;
  }

  .wire-line {
    position: relative;
    width: 100%;
    height: 3px;
    border-radius: 999px;
    background: var(--line);
  }

  .wire-dot {
    position: absolute;
    top: -3px;
    left: 50%;
    width: 9px;
    height: 9px;
    border-radius: 999px;
    background: var(--promise);
    transform: translateX(-50%);
  }

  .wire-name {
    font-size: 13px;
    font-weight: 650;
    color: var(--promise);
  }

  .wire small {
    font-size: 12px;
    color: var(--ink-3);
  }

  .nested-runtime {
    display: grid;
    gap: 10px;
    padding: 14px;
    border-radius: 14px;
    border: 1.5px solid var(--promise);
    background: var(--well);
  }

  .nested-entity {
    display: grid;
    gap: 10px;
    padding: 12px;
    border-radius: 11px;
    border: 1.5px solid var(--owe);
    background: var(--card);
  }

  .nested-account {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1.5px solid var(--own);
    background: var(--well);
    font-size: 13px;
  }

  .nested-account strong {
    color: var(--own);
  }

  .nested-account span {
    color: var(--ink-2);
    font-size: 12px;
  }

  .nested-title {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px;
    font-size: 13px;
    font-weight: 700;
    color: var(--ink);
  }

  .nested-title small {
    font-size: 12px;
    font-weight: 450;
    color: var(--ink-3);
  }

  .bp-facts {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
    margin-top: 18px;
    padding-top: 16px;
    border-top: 1px solid var(--line);
  }

  .bp-facts span {
    display: block;
    font-size: 12px;
    color: var(--ink-3);
    margin-bottom: 2px;
  }

  .bp-facts strong {
    font-size: 13px;
    font-weight: 550;
    color: var(--ink);
  }

  @media (max-width: 1000px) {
    .hero,
    .bp-diagram {
      grid-template-columns: minmax(0, 1fr);
    }

    .grid-6 {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .tile.wide-2 {
      grid-column: span 2;
    }

    .bp-facts {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  @media (max-width: 640px) {
    .grid-6 {
      grid-template-columns: minmax(0, 1fr);
    }

    .tile.wide-2 {
      grid-column: auto;
    }

    .cmd-box {
      flex-direction: column;
      align-items: stretch;
    }
  }
</style>
