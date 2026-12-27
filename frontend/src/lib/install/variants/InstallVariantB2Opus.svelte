<script lang="ts">
  import { onMount } from 'svelte';
  import { Check, ChevronDown, Copy, Download, Globe, QrCode, ShieldAlert, ShieldCheck } from 'lucide-svelte';
  import {
    GITHUB_RELEASES_URL,
    hubLines,
    launcherCommands,
    MAC_INSTALL_COMMAND,
    type LauncherId,
  } from '#lib/install/platforms.ts';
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

  type System = 'macos' | 'windows' | 'linux';
  type Pinned = 'desktop' | 'extension' | 'mobile';
  type StepId = 'look' | 'daily' | 'node' | 'shared';

  const SYSTEMS = [
    ['macos', 'macOS', 'Apple silicon'],
    ['windows', 'Windows', '64-bit Intel and AMD'],
    ['linux', 'Linux', '64-bit Intel and AMD'],
  ] as const;
  const PINNED = [['desktop', 'Desktop'], ['extension', 'Chrome extension'], ['mobile', 'Phone']] as const;
  const LAUNCHERS = [['curl', 'curl'], ['bunx', 'bunx'], ['npx', 'npm']] as const;
  const LAUNCHER_NOTES: Readonly<Record<LauncherId, string>> = {
    curl: 'For a Mac with Apple silicon. Installs the Mac application and the xln command, and checks the checksum.',
    bunx: 'Needs Bun 1.3 or newer. Starts your own node and opens its wallet at localhost:8080.',
    npx: 'Needs Node.js; Bun comes with the command. Starts your own node and opens its wallet at localhost:8080.',
  };
  const STEPS = [
    { id: 'look', anchor: 'web', name: 'Look around', way: 'Web preview' },
    { id: 'daily', anchor: 'desktop', name: 'Use it daily', way: 'Pinned app' },
    { id: 'node', anchor: 'console', name: 'Run your own node', way: 'Always on, on your machine' },
    { id: 'shared', anchor: 'hub', name: 'Share control', way: 'Server, hub or board' },
  ] as const;

  let { mac, macLoaded, macBytes, release, testnet, onOpenWallet, onOpenQr }: InstallProps = $props();

  let system = $state<System>('macos');
  let onPhone = $state(false);
  let pinned = $state<Pinned>('desktop');
  let chosenLauncher = $state<LauncherId | null>(null);
  let opened = $state<Record<StepId, boolean>>({ look: false, daily: false, node: false, shared: false });
  let copied = $state('');

  const modeOf = (id: ArchitectureModeId): ArchitectureMode => {
    const found = ARCHITECTURE_MODES.find(item => item.id === id);
    if (!found) throw new Error(`INSTALL_MODE_UNKNOWN: ${id}`);
    return found;
  };
  const size = (bytes: number): string => (bytes ? `${Math.round(bytes / 1e6)} MB` : '');

  const commands = $derived(release.launcher ? launcherCommands(release.launcher.url) : null);
  const launcher = $derived<LauncherId>(chosenLauncher ?? (system !== 'macos' ? 'bunx' : 'curl'));
  const command = $derived(launcher === 'curl' ? (system === 'macos' && mac ? MAC_INSTALL_COMMAND : null) : commands?.[launcher] ?? null);
  const hubCommand = $derived(release.launcher ? hubLines(release.launcher.url).slice(0, 2).join('\n') : null);
  const builds = $derived<Readonly<Record<System, ReleaseFile | null>>>({
    macos: mac && { url: mac.url, sha256: mac.sha256, bytes: macBytes },
    windows: release.windows ?? null,
    linux: release.linux ?? null,
  });
  const systemName = $derived(SYSTEMS.find(([id]) => id === system)?.[1] ?? '');

  onMount(() => {
    const agent = navigator.userAgent;
    // An iPad presents itself as a Mac, but only the iPad has a touch screen.
    if (/Android|iPhone|iPad/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)) {
      onPhone = true;
      pinned = 'mobile';
    } else if (/Windows/.test(agent)) system = 'windows';
    else if (/Linux|X11/.test(agent)) system = 'linux';
    followHash();
  });

  /** Links such as #extension open the tab that they name. */
  function followHash(): void {
    const target = PINNED.find(([id]) => `#${id}` === window.location.hash);
    if (target) pinned = target[0];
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
    const next = tabs[(tabs.findIndex(tab => tab === document.activeElement) + step + tabs.length) % tabs.length];
    next?.focus();
    next?.click();
  }
</script>

<svelte:window onhashchange={followHash} />

{#snippet commandBox(text: string)}
  <div class="command">
    <code>{text}</code>
    <button type="button" class="site-button" aria-label="Copy the command" onclick={() => copy(text)}>
      {#if copied === text}<Check size={16} /> Copied{:else}<Copy size={16} /> Copy{/if}
    </button>
  </div>
{/snippet}

{#snippet checksum(file: ReleaseFile, name: string)}
  <button type="button" class="hash" title={file.sha256} aria-label={`Copy the SHA-256 checksum for ${name}`} onclick={() => copy(file.sha256)}>
    SHA-256 <code>{file.sha256.slice(0, 6)}…{file.sha256.slice(-6)}</code>
    {#if copied === file.sha256}<Check size={14} />{:else}<Copy size={14} />{/if}
  </button>
{/snippet}

<!-- The same line on every step: who delivers the interface, what connects it, and the engine that never changes. -->
{#snippet wiring(step: StepId, id: ArchitectureModeId)}
  {@const mode = modeOf(id)}
  <div class="wiring">
    <div class="line" role="img" aria-label={`Frontend from ${mode.frontendOrigin}, connected by ${mode.adapterLabel} to the Runtime, which holds the Entity, which holds the Account`}>
      <span class="origin" class:remote={!mode.frontendLocal}>
        {#if mode.frontendLocal}<ShieldCheck size={17} />{:else}<ShieldAlert size={17} />{/if}
        <span><small>Frontend from</small>{mode.frontendOrigin}</span>
      </span>
      <span class="adapter">
        <svg viewBox="0 0 120 10" preserveAspectRatio="none" aria-hidden="true"><path d="M0 5H120" /></svg>
        <span>{mode.adapterLabel}</span>
      </span>
      <span class="nest">Runtime<span class="nest entity">Entity<span class="nest account">Account</span></span></span>
    </div>
    <button type="button" class="more" aria-expanded={opened[step]} aria-controls="b2-facts-{step}" onclick={() => { opened[step] = !opened[step]; }}>
      Technical details <ChevronDown size={15} />
    </button>
    <dl id="b2-facts-{step}" hidden={!opened[step]}>
      <div><dt>Interface</dt><dd>{mode.frontendTrustNote}</dd></div>
      <div><dt>R-Adapter</dt><dd>{mode.adapterDetail}</dd></div>
      <div><dt>Runtime</dt><dd>{mode.runtimeHost}</dd></div>
      <div><dt>Awake</dt><dd>{mode.persistence}</dd></div>
      <div><dt>Disputes</dt><dd>{mode.watchtowerNote}</dd></div>
      <div><dt>Keys</dt><dd>{mode.keyNote}</dd></div>
    </dl>
  </div>
{/snippet}

<div data-testid="install-variant-b2">
  <section class="site-wide hero">
    {#if testnet !== false}<p class="net" class:unknown={testnet === null}>Testnet. Test funds have no real value.</p>{/if}
    <h1>Install xln at the level you need</h1>
    <p class="lede">Every step runs the same wallet. Each one removes something that you have to trust.</p>
    <div class="actions">
      {#if onPhone}
        {#if release.android}<a class="site-button" href={release.android.url} download><Download size={16} /> Download for Android</a>{/if}
      {:else}
        {#if command}
          <button type="button" class="site-button" onclick={() => copy(command)}>
            {#if copied === command}<Check size={16} /> Copied. Paste it in your terminal{:else}<Copy size={16} /> Copy install command{/if}
          </button>
        {/if}
        {#if builds[system]}<a class="site-quiet" href={builds[system]?.url} download><Download size={16} /> Download for {systemName}</a>{/if}
      {/if}
      <button type="button" class="site-quiet" data-testid="landing-open-react" onclick={onOpenWallet}><Globe size={16} /> Open web preview</button>
    </div>
    <nav aria-label="Steps">
      {#each STEPS as step, index (step.id)}
        <a href="#{step.anchor}"><span>{index + 1}</span><strong>{step.name}</strong><small>{step.way}</small></a>
      {/each}
    </nav>
  </section>

  <section class="site-wide" aria-label="Ways to install, from least to most independent">
    <ol class="ladder">
      <li id="web" data-testid="install-channel-web">
        <span class="number" aria-hidden="true">1</span>
        <article class="site-card">
          <header><h2>Look around</h2><span class="tag risk">Server compromise risk</span></header>
          <p class="why">Nothing to install. Our server sends the wallet’s code on every visit, so whoever breaks into the server can take your money. Keep amounts small.</p>
          <div class="actions">
            <button type="button" class="site-button" onclick={onOpenWallet}><Globe size={16} /> Open web preview</button>
            <button type="button" class="site-quiet" onclick={onOpenQr}><QrCode size={16} /> Open on a phone by QR code</button>
          </div>
          {@render wiring('look', 'web')}
        </article>
      </li>

      <li id="desktop" data-testid="install-channel-desktop">
        <span class="number" aria-hidden="true">2</span>
        <article class="site-card">
          <header><h2>Use it daily</h2><span class="tag good">Code stays on your device</span></header>
          <p class="why">You no longer trust our server with the code. The interface is pinned in the app and changes only when you update it.</p>
          <div class="tabs" role="tablist" tabindex="-1" aria-label="Kind of app" onkeydown={moveTab}>
            {#each PINNED as [id, name] (id)}
              <button type="button" role="tab" id={id === 'desktop' ? 'b2-desktop' : id} aria-controls="b2-pinned" aria-selected={pinned === id} tabindex={pinned === id ? 0 : -1} onclick={() => { pinned = id; }}>{name}</button>
            {/each}
          </div>
          <div class="pinned" id="b2-pinned" role="tabpanel" aria-labelledby={pinned === 'desktop' ? 'b2-desktop' : pinned}>
            {#if pinned === 'desktop'}
              <ul class="builds">
                {#each SYSTEMS as [id, name, chip] (id)}
                  {@const file = builds[id]}
                  <li>
                    <div><strong>{name}</strong><small>{chip}</small></div>
                    {#if file}
                      {@render checksum(file, name)}
                      <a class={id === system && !onPhone ? 'site-button' : 'site-quiet'} href={file.url} download aria-label={`Download for ${name}`}><Download size={16} /> {size(file.bytes) || 'Download'}</a>
                    {:else}
                      <span class="soon">{id === 'macos' && !macLoaded ? 'Checking…' : 'Soon'}</span>
                    {/if}
                  </li>
                {/each}
              </ul>
              <details>
                <summary>Your system may warn you. How to open it</summary>
                <p>These test builds have no paid developer signature. Compare the checksum to be sure that the file is ours.</p>
                <p><strong>macOS:</strong> press Done on the warning, then open System Settings → Privacy &amp; Security and press Open Anyway.</p>
                <p><strong>Windows:</strong> open Xln Wallet.exe, press More info, then Run anyway.</p>
                <p><strong>Linux:</strong> open xln-wallet in the unpacked folder.</p>
              </details>
            {:else if pinned === 'extension'}
              <ul class="builds">
                <li>
                  <div><strong>Chrome and Brave</strong><small>No access to the sites you visit</small></div>
                  {#if release.chrome}
                    {@render checksum(release.chrome, 'the Chrome extension')}
                    <a class="site-button" href={release.chrome.url} download data-testid="chrome-download"><Download size={16} /> {size(release.chrome.bytes)}</a>
                  {:else}<span class="soon">Soon</span>{/if}
                </li>
              </ul>
              <p>Unpack the file. Open <code>chrome://extensions</code>, turn on Developer mode, press Load unpacked and choose the folder. A hidden page keeps the engine running while Chrome is open.</p>
            {:else}
              <ul class="builds">
                <li>
                  <div><strong>Android</strong><small>Test APK, installed by hand</small></div>
                  {#if release.android}
                    {@render checksum(release.android, 'Android')}
                    <a class="site-button" href={release.android.url} download data-testid="android-download"><Download size={16} /> {size(release.android.bytes)}</a>
                  {:else}<span class="soon">Soon</span>{/if}
                </li>
                <li>
                  <div><strong>iPhone and iPad</strong><small>Through TestFlight</small></div>
                  <span class="soon">Soon</span>
                </li>
              </ul>
              <p>A phone pauses apps in the background. Add a <a href="#run-it-yourself">watchtower</a>, so that a dispute is answered while the phone sleeps. Save your backup before you replace an older test APK.</p>
            {/if}
          </div>
          {@render wiring('daily', pinned)}
        </article>
      </li>

      <li id="console" class="recommended" data-testid="install-channel-cli">
        <span class="number" aria-hidden="true">3</span>
        <article class="site-card">
          <header><h2>Run your own node</h2><span class="tag good">Recommended</span></header>
          <p class="why">Your wallet no longer depends on an open window. The node runs in the background, serves its own interface at localhost:8080 and stays on when you close the browser.</p>
          <div class="tabs" role="tablist" tabindex="-1" aria-label="Way to install in the console" onkeydown={moveTab}>
            {#each LAUNCHERS as [id, name] (id)}
              <button type="button" role="tab" id="b2-launcher-{id}" aria-controls="b2-console" aria-selected={launcher === id} tabindex={launcher === id ? 0 : -1} onclick={() => { chosenLauncher = id; }}>{name}</button>
            {/each}
          </div>
          <div class="pinned" id="b2-console" role="tabpanel" aria-labelledby="b2-launcher-{launcher}">
            {#if command}
              {@render commandBox(command)}
              <p>{LAUNCHER_NOTES[launcher]}{#if launcher === 'curl'}{' '}<a href="/install.sh">Read the script</a>{/if}</p>
            {:else if launcher === 'curl'}
              <p>{system !== 'macos' ? 'The curl installer is for macOS only. Use bunx or npm on Linux/Windows.' : macLoaded ? 'No Mac build is published right now.' : 'Checking published builds…'}</p>
            {:else}
              <p>Comes with the next testnet release.</p>
            {/if}
          </div>
          {@render wiring('node', 'cli')}
        </article>
      </li>

      <li id="hub">
        <span class="number" aria-hidden="true">4</span>
        <article class="site-card">
          <header><h2>Share control</h2><span class="tag">Hubs and organizations</span></header>
          <p class="why">You no longer depend on one computer or one person. The Runtime stays on a server day and night. Each signer approves from an interface pinned on their own computer, and you choose how many must agree.</p>
          {#if hubCommand}
            {@render commandBox(hubCommand)}
            <p>Starts a hub and creates its keys in the console, outside the browser.</p>
          {:else}
            <p>The hub commands work from the next testnet release.</p>
          {/if}
          <div class="actions"><a class="site-quiet" href="#run-it-yourself">All server commands</a></div>
          {@render wiring('shared', 'hub')}
        </article>
      </li>
    </ol>
  </section>

  <section class="site-wide same">
    <h2>What never changes</h2>
    <p>{SHARED_ENGINE_STATEMENT}</p>
    <p><a href={GITHUB_RELEASES_URL} target="_blank" rel="noreferrer">All builds on GitHub</a></p>
  </section>

  <section class="site-wide servers" aria-label="Servers of your own">
    <RunItYourself launcherUrl={release.launcher?.url} />
  </section>

  <SecurityTradeoffs />
</div>

<style>
  .hero {
    padding-top: clamp(32px, 5vw, 76px);
  }

  .net {
    margin-bottom: 12px;
    color: var(--ink-3);
    font-size: 14px;
  }

  h1 {
    max-width: 15em;
  }

  .lede {
    max-width: 36em;
    margin: 18px 0 28px;
    color: var(--ink-2);
    font-size: 18px;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
  }

  nav {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 20px;
    margin: clamp(36px, 4.5vw, 60px) 0 clamp(32px, 4vw, 52px);
  }

  nav a {
    display: grid;
    padding-top: 14px;
    border-top: 2px solid var(--line);
    font-size: 15px;
  }

  nav a:hover {
    border-top-color: var(--ink);
  }

  nav span,
  nav small {
    color: var(--ink-3);
    font-size: 14px;
  }

  .ladder {
    padding: 0;
    list-style: none;
  }

  .ladder > li {
    position: relative;
    display: grid;
    grid-template-columns: 40px minmax(0, 1fr);
    gap: 28px;
    padding-bottom: 28px;
    scroll-margin-top: 84px;
  }

  /* The rail between two numbers. */
  .ladder > li:not(:last-child)::before {
    content: '';
    position: absolute;
    top: 68px;
    bottom: -28px;
    left: 19.5px;
    width: 1px;
    background: var(--line);
  }

  .number {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    margin-top: 28px;
    box-sizing: border-box;
    border: 1px solid var(--line);
    border-radius: 50%;
    background: var(--bg);
    color: var(--ink);
    font-size: 15px;
    font-weight: 600;
  }

  .recommended .number {
    border-color: var(--button);
    background: var(--button);
    color: var(--button-ink);
  }

  article {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 18px;
    padding: 32px;
    border: 1px solid var(--line);
  }

  .recommended article {
    border-color: var(--ink-3);
  }

  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px 16px;
  }

  header h2 {
    font-size: 25px;
  }

  .tag {
    color: var(--ink-2);
    font-size: 14px;
    font-weight: 600;
  }

  .tag.good {
    color: var(--own);
  }

  .tag.risk {
    padding: 3px 10px;
    border-radius: 7px;
    background: var(--risk-bg);
    color: var(--risk);
  }

  article p {
    max-width: 46em;
    color: var(--ink-2);
    font-size: 15px;
  }

  article .why {
    font-size: 16px;
  }

  .tabs {
    display: flex;
    flex-wrap: wrap;
    justify-self: start;
    gap: 2px;
    padding: 3px;
    border-radius: 11px;
    background: var(--well);
  }

  .tabs button {
    min-height: 38px;
    padding: 0 14px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--ink-2);
    font: inherit;
    font-size: 15px;
    font-weight: 550;
    cursor: pointer;
    scroll-margin-top: 220px;
  }

  .tabs button:hover {
    color: var(--ink);
  }

  .tabs button[aria-selected='true'] {
    background: var(--card);
    box-shadow: 0 1px 2px rgb(0 0 0 / 0.16);
    color: var(--ink);
  }

  .pinned {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 14px;
  }

  .builds {
    padding: 0;
    list-style: none;
  }

  .builds li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto 136px;
    align-items: center;
    gap: 8px 24px;
    min-height: 66px;
    border-bottom: 1px solid var(--line);
  }

  .builds li:first-child {
    border-top: 1px solid var(--line);
  }

  .builds small {
    display: block;
    color: var(--ink-3);
    font-size: 14px;
  }

  .soon {
    grid-column: 3;
    color: var(--ink-3);
    font-size: 15px;
    text-align: center;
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

  summary {
    font-size: 15px;
    font-weight: 550;
    cursor: pointer;
  }

  details p {
    margin-top: 10px;
  }

  .command {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 10px 10px 10px 18px;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--well);
  }

  .command code {
    flex: 1;
    min-width: 0;
    font-size: 15px;
    overflow-wrap: anywhere;
    white-space: pre-wrap;
    user-select: all;
  }

  .wiring {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 14px;
    margin-top: 8px;
    padding-top: 22px;
    border-top: 1px solid var(--line);
  }

  .line {
    display: flex;
    align-items: center;
    font-size: 14px;
    font-weight: 550;
  }

  .origin {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 9px 14px;
    border: 1px solid var(--own);
    border-radius: 12px;
    color: var(--own);
  }

  .origin.remote {
    border-color: var(--risk);
    background: var(--risk-bg);
    color: var(--risk);
  }

  .origin :global(svg) {
    flex: none;
  }

  .origin small {
    display: block;
    color: var(--ink-2);
    font-size: 13px;
    font-weight: 400;
  }

  .adapter {
    display: grid;
    flex: 1;
    gap: 3px;
    min-width: 130px;
    color: var(--promise);
    font-size: 13px;
    text-align: center;
  }

  .adapter svg {
    display: block;
    width: 100%;
    height: 10px;
  }

  .adapter path {
    fill: none;
    stroke: var(--promise);
    stroke-width: 1.5;
    vector-effect: non-scaling-stroke;
  }

  .nest {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 6px 6px 6px 13px;
    border: 1px solid var(--line);
    border-radius: 14px;
    background: var(--well);
  }

  .nest.entity {
    border-radius: 10px;
    background: var(--card);
  }

  .nest.account {
    padding: 5px 12px;
    border-radius: 7px;
    background: var(--well);
  }

  .more {
    display: inline-flex;
    align-items: center;
    justify-self: start;
    gap: 5px;
    min-height: 32px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--ink-2);
    font: inherit;
    font-size: 14px;
    font-weight: 550;
    cursor: pointer;
  }

  .more:hover {
    color: var(--ink);
  }

  .more[aria-expanded='true'] :global(svg) {
    transform: rotate(180deg);
  }

  dl {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 18px 28px;
    margin: 0;
    font-size: 14px;
  }

  dl[hidden] {
    display: none;
  }

  dt {
    color: var(--ink-3);
  }

  dd {
    margin: 2px 0 0;
  }

  .same {
    padding-top: clamp(48px, 6vw, 84px);
  }

  .same p {
    max-width: 44em;
    margin-top: 16px;
    color: var(--ink-2);
    font-size: 17px;
  }

  .servers {
    padding-top: 48px;
  }

  @media (max-width: 980px) {
    nav {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    /* The line turns to run downwards. */
    .line {
      flex-direction: column;
      align-items: flex-start;
    }

    .adapter {
      flex: none;
      margin-left: 22px;
      padding: 9px 0 9px 14px;
      border-left: 1.5px solid var(--promise);
      text-align: left;
    }

    .adapter svg {
      display: none;
    }

    dl {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }

  @media (max-width: 640px) {
    .ladder > li {
      grid-template-columns: minmax(0, 1fr);
      gap: 12px;
    }

    .ladder > li:not(:last-child)::before {
      display: none;
    }

    .number {
      margin-top: 0;
    }

    article {
      padding: 20px;
    }

    .tabs button {
      padding: 0 10px;
      font-size: 14px;
    }

    .builds li {
      grid-template-columns: minmax(0, 1fr) auto;
      padding: 12px 0;
    }

    .builds .hash {
      grid-area: 2 / 1 / auto / -1;
      justify-self: start;
    }

    .soon {
      grid-column: 2;
    }

    .command {
      flex-direction: column;
      align-items: stretch;
      padding: 14px;
    }

    dl {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
