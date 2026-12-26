<script lang="ts">
  import { onMount } from 'svelte';
  import { Check, Copy, Download } from 'lucide-svelte';
  import { isMacRelease, type MacRelease } from './macos-release.ts';
  import { launcherCommands, MAC_INSTALL_COMMAND, type LauncherId } from './platforms.ts';
  import { readTestnetRelease, type ReleaseFile, type TestnetRelease } from './testnet-release.ts';

  type System = 'macos' | 'windows' | 'linux';
  const CONSOLES = [['curl', 'curl'], ['bunx', 'bunx'], ['npx', 'npm']] as const;
  const SYSTEMS = [['macos', 'macOS'], ['windows', 'Windows'], ['linux', 'Linux']] as const;

  let mac = $state<MacRelease | null>(null);
  let macLoaded = $state(false);
  let { release = $bindable({}) }: { release?: TestnetRelease } = $props();
  let macBytes = $state(0);
  let chosenConsole = $state<LauncherId | null>(null);
  let system = $state<System>('macos');
  let onMac = $state(true);
  let copied = $state('');

  const commands = $derived(release.launcher ? launcherCommands(release.launcher.url) : null);
  // The curl line installs on a Mac only. Another computer sees the first line that works on it.
  const consoleTab = $derived<LauncherId>(chosenConsole ?? (commands && !onMac ? 'bunx' : 'curl'));
  const command = $derived(consoleTab === 'curl' ? (mac ? MAC_INSTALL_COMMAND : null) : commands?.[consoleTab] ?? null);
  const desktop = $derived<ReleaseFile | null>(system === 'macos' ? mac && { ...mac, bytes: macBytes } : release[system] ?? null);

  onMount(() => {
    const agent = navigator.userAgent;
    system = /Windows/.test(agent) ? 'windows' : /Linux|X11/.test(agent) && !/Android/.test(agent) ? 'linux' : 'macos';
    onMac = system === 'macos';
    void readRecord('/macos-release.json').then(record => { macLoaded = true; if (isMacRelease(record)) void showMac(record); });
    void readRecord('/testnet-release.json').then(record => { release = readTestnetRelease(record); });
  });

  /** Without a readable record nothing is offered for download. */
  async function readRecord(path: string): Promise<unknown> {
    try {
      const response = await fetch(path, { cache: 'no-store', redirect: 'error' });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  }

  async function showMac(record: MacRelease): Promise<void> {
    mac = record;
    // Only our own server may be asked for the size: GitHub does not let a page read it.
    if (record.channel === 'testnet') {
      const answer = await fetch(record.url, { method: 'HEAD' }).catch(() => null);
      macBytes = Number(answer?.headers.get('content-length') ?? 0);
    }
  }

  async function copy(text: string): Promise<void> {
    await navigator.clipboard.writeText(text);
    copied = text;
    setTimeout(() => { if (copied === text) copied = ''; }, 1600);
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

<div class="options">
  <article class="site-card console" id="console" data-testid="install-channel-cli">
    <header>
      <h3>In the console</h3>
      <span class="tag good">Recommended</span>
      <p>{commands ? 'Starts your own xln node on this computer and opens its wallet in your browser.' : 'One line installs xln on your computer.'}</p>
    </header>
    <div class="tabs" role="tablist" tabindex="-1" aria-label="Way to install in the console" onkeydown={moveTab}>
      {#each CONSOLES as [id, name]}
        <button type="button" role="tab" id="console-{id}" aria-controls="console-panel" aria-selected={consoleTab === id} tabindex={consoleTab === id ? 0 : -1} onclick={() => { chosenConsole = id; }}>
          {name}{#if id !== 'curl' && !commands}<small>soon</small>{/if}
        </button>
      {/each}
    </div>
    <div class="panel" id="console-panel" role="tabpanel" aria-labelledby="console-{consoleTab}">
      {#if command}
        <div class="command" data-testid="install-primary-command">
          <code>{command}</code>
          <button type="button" class="site-button" onclick={() => copy(command)} aria-label="Copy the command">
            {#if copied === command}<Check size={16} /> Copied{:else}<Copy size={16} /> Copy{/if}
          </button>
        </div>
      {/if}
      {#if consoleTab === 'curl'}
        <p>
          {#if mac}For a Mac with Apple silicon. Installs the Mac application and the <code>xln</code> command into your home folder, checks the checksum and changes nothing else.{macBytes ? ` The download is ${Math.round(macBytes / 1e6)} MB.` : ''} <a href="/install.sh">Read the script</a>{:else if macLoaded}No Mac build is published right now.{:else}Checking published builds…{/if}
        </p>
      {:else if commands}
        <p>
          {consoleTab === 'bunx' ? 'Needs Bun 1.3 or newer.' : 'Needs Node.js. Bun comes with the command.'}
          The node stays on after you close the browser and listens only on this computer, at <code>localhost:8080</code>.
        </p>
      {:else}
        <p>Comes with the next testnet release. Today, use <button type="button" class="inline" onclick={() => { chosenConsole = 'curl'; }}>curl</button> on a Mac, or the web version.</p>
      {/if}
    </div>
  </article>

  <article class="site-card" id="desktop" data-testid="install-channel-desktop">
    <header>
      <h3>Desktop application</h3>
      <p>The wallet’s code is on your computer, so our server cannot replace it. It reaches the networks through xln.finance.</p>
    </header>
    <div class="tabs" role="tablist" tabindex="-1" aria-label="Your system" onkeydown={moveTab}>
      {#each SYSTEMS as [id, name]}
        <button type="button" role="tab" id="system-{id}" aria-controls="system-panel" aria-selected={system === id} tabindex={system === id ? 0 : -1} onclick={() => { system = id; }}>
          {name}{#if !(id === 'macos' ? mac : release[id])}<small>soon</small>{/if}
        </button>
      {/each}
    </div>
    <div class="panel" id="system-panel" role="tabpanel" aria-labelledby="system-{system}">
      {#if desktop}
        <a class="site-button" href={desktop.url} download data-testid="desktop-download">
          <Download size={16} /> Download for {SYSTEMS.find(([id]) => id === system)?.[1]}
        </a>
        <p>{system === 'macos' ? 'Apple silicon' : '64-bit Intel and AMD'}{desktop.bytes ? `, ${Math.round(desktop.bytes / 1e6)} MB` : ''}</p>
        <details>
          <summary>{system === 'linux' ? 'How to start it' : 'Your system will warn you. How to open it'}</summary>
          {#if system === 'macos'}
            <ol>
              <li>Unpack the file, move xln to Applications and open it. macOS says that it cannot check the developer. Press <strong>Done</strong>.</li>
              <li>Open <strong>System Settings → Privacy &amp; Security</strong>, scroll down and press <strong>Open Anyway</strong>.</li>
            </ol>
          {:else if system === 'windows'}
            <ol>
              <li>Unpack the file and open <strong>Xln Wallet.exe</strong>. Windows says that it protected your PC.</li>
              <li>Press <strong>More info</strong>, then <strong>Run anyway</strong>.</li>
            </ol>
          {:else}
            <ol>
              <li>Unpack the file.</li>
              <li>Open <strong>xln-wallet</strong> in the unpacked folder.</li>
            </ol>
          {/if}
          {#if system !== 'linux'}<p>The warning appears because this test build has no paid developer signature. To be sure that the file is ours, compare its checksum.</p>{/if}
          <p>SHA-256 <code class="sum">{desktop.sha256}</code></p>
        </details>
      {:else}
        <p class="soon">Soon. The build for {SYSTEMS.find(([id]) => id === system)?.[1]} is not published yet.</p>
      {/if}
    </div>
  </article>

  <article class="site-card" id="web" data-testid="install-channel-web">
    <header>
      <h3>Web version</h3>
      <span class="tag risk">Server compromise risk</span>
      <p>Only for small amounts. The server sends the wallet’s code on every visit, so whoever breaks into the server can take your money. Good for trying xln.</p>
    </header>
    <div class="panel">
      <a class="site-quiet" href="/ui/">Open in the browser</a>
      <p>Nothing to install, on any computer or phone. It has no node of its own and works through our server.</p>
    </div>
  </article>
</div>

<style>
  .options {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px;
  }

  article {
    display: flex;
    flex-direction: column;
    padding: 28px;
    scroll-margin-top: 84px;
  }

  .console {
    grid-column: 1 / -1;
  }

  header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 16px;
    margin-bottom: 20px;
  }

  p {
    color: var(--ink-2);
  }

  header p {
    flex-basis: 100%;
  }

  .tag {
    padding: 3px 10px;
    border-radius: 7px;
    background: var(--press);
    font-size: 14px;
    font-weight: 600;
    white-space: nowrap;
  }

  .tag.good {
    color: var(--own);
  }

  .tag.risk {
    background: var(--risk-bg);
    color: var(--risk);
  }

  .tabs {
    display: flex;
    flex-wrap: wrap;
    align-self: flex-start;
    gap: 2px;
    max-width: 100%;
    box-sizing: border-box;
    margin-bottom: 16px;
    padding: 4px;
    border-radius: 12px;
    background: var(--well);
  }

  .tabs button {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-height: 40px;
    padding: 0 14px;
    border: 0;
    border-radius: 9px;
    background: transparent;
    color: var(--ink-2);
    font: inherit;
    font-size: 15px;
    font-weight: 550;
    cursor: pointer;
  }

  .tabs button:hover {
    color: var(--ink);
  }

  .tabs button[aria-selected='true'] {
    background: var(--card);
    box-shadow: 0 1px 3px rgb(0 0 0 / 0.16);
    color: var(--ink);
  }

  .tabs small {
    color: var(--ink-3);
    font-size: 13px;
    font-weight: 400;
  }

  .panel {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 14px;
    font-size: 15px;
  }

  .command {
    display: flex;
    align-items: center;
    gap: 16px;
    width: 100%;
    box-sizing: border-box;
    padding: 10px 10px 10px 20px;
    border-radius: 12px;
    background: var(--well);
  }

  .command code {
    flex: 1;
    min-width: 0;
    font-size: 16px;
    line-height: 1.5;
    overflow-wrap: anywhere;
    user-select: all;
  }

  .inline {
    padding: 0;
    border: 0;
    background: none;
    color: var(--ink);
    font: inherit;
    text-decoration: underline;
    text-underline-offset: 3px;
    cursor: pointer;
  }

  details {
    width: 100%;
  }

  summary {
    color: var(--ink);
    font-weight: 550;
    cursor: pointer;
  }

  details ol {
    display: grid;
    gap: 8px;
    margin: 12px 0;
    padding-left: 20px;
    color: var(--ink-2);
  }

  details p + p {
    margin-top: 10px;
  }

  .sum {
    font-size: 13px;
    overflow-wrap: anywhere;
    user-select: all;
  }

  @media (max-width: 900px) {
    .options {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  @media (max-width: 640px) {
    article {
      padding: 20px;
    }

    .tabs button {
      padding: 0 9px;
      font-size: 14px;
      gap: 4px;
      white-space: nowrap;
    }

    .tabs small {
      font-size: 11px;
    }

    .command {
      flex-direction: column;
      align-items: stretch;
      padding: 16px;
    }
  }
</style>
