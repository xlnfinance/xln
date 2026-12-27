<script lang="ts">
  import { onMount } from 'svelte';
  import { ArrowUpRight, Check, Copy, Download, QrCode } from 'lucide-svelte';
  import {
    GITHUB_RELEASES_URL,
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

  type Device = 'macos' | 'windows' | 'linux' | 'phone';
  type LayerId = 'frontend' | 'adapter' | 'runtime' | 'entity' | 'account';
  type FileRow = Readonly<{
    key: string;
    anchor: string | undefined;
    testid: string | undefined;
    mode: ArchitectureModeId;
    name: string;
    detail: string;
    file: ReleaseFile | null;
  }>;

  const DEVICES = [['macos', 'macOS'], ['windows', 'Windows'], ['linux', 'Linux'], ['phone', 'Phone']] as const;
  const LAUNCHERS = [['curl', 'curl'], ['bunx', 'bunx'], ['npx', 'npm']] as const;
  const LAUNCHER_NOTES: Readonly<Record<LauncherId, string>> = {
    curl: 'For a Mac with Apple silicon. Installs the Mac application and the xln command, and checks the checksum.',
    bunx: 'Needs Bun 1.3 or newer. Starts your own node and opens its wallet at localhost:8080.',
    npx: 'Needs Node.js; Bun comes with the command. Starts your own node and opens its wallet at localhost:8080.',
  };
  /** The machine that the drawing puts a border around. A hub has two, see the drawing. */
  const PLACES: Readonly<Record<ArchitectureModeId, string>> = {
    web: 'Your browser',
    extension: 'Your computer, inside Chrome',
    desktop: 'Your computer',
    cli: 'Your computer',
    mobile: 'Your phone',
    hub: 'Each operator’s computer',
  };
  const LAYER_NAMES: Readonly<Record<LayerId, string>> = {
    frontend: 'Frontend',
    adapter: 'R-Adapter',
    runtime: 'Runtime',
    entity: 'Entity',
    account: 'Account',
  };

  let { mac, macLoaded, macBytes, release, testnet, onOpenWallet, onOpenQr }: InstallProps = $props();

  let device = $state<Device>('macos');
  let chosenLauncher = $state<LauncherId | null>(null);
  let modeId = $state<ArchitectureModeId>('cli');
  let layer = $state<LayerId>('frontend');
  let hubNoteOpen = $state(false);
  let openingNoteOpen = $state(false);
  let copied = $state('');

  const modeOf = (id: ArchitectureModeId): ArchitectureMode => {
    const found = ARCHITECTURE_MODES.find(item => item.id === id);
    if (!found) throw new Error(`INSTALL_MODE_UNKNOWN: ${id}`);
    return found;
  };
  const size = (bytes: number): string => (bytes ? `${Math.round(bytes / 1e6)} MB` : '');

  const commands = $derived(release.launcher ? launcherCommands(release.launcher.url) : null);
  const launcher = $derived<LauncherId>(chosenLauncher ?? (device !== 'macos' ? 'bunx' : 'curl'));
  const command = $derived(launcher === 'curl' ? (device === 'macos' && mac ? MAC_INSTALL_COMMAND : null) : commands?.[launcher] ?? null);
  const macFile = $derived<ReleaseFile | null>(mac && { url: mac.url, sha256: mac.sha256, bytes: macBytes });
  const deviceFile = $derived(device === 'phone' ? null : device === 'macos' ? macFile : release[device] ?? null);
  const deviceName = $derived(DEVICES.find(([id]) => id === device)?.[1] ?? '');
  const mode = $derived(modeOf(modeId));
  const layerText = $derived.by((): string => {
    switch (layer) {
      case 'frontend': return mode.frontendTrustNote;
      case 'adapter': return `${mode.adapterDetail} The interface reaches the engine only through this connection.`;
      case 'runtime': return `${mode.runtimeHost}. It writes every change to its own log before anything leaves it.`;
      case 'entity': return 'You, a company or a hub. One signer decides, or a board with its own threshold.';
      case 'account': return 'The balance between you and one counterparty. Both sides sign each new state, so either can prove it on chain.';
    }
  });
  const rows = $derived<readonly FileRow[]>([
    { key: 'macos', anchor: 'desktop', testid: 'install-channel-desktop', mode: 'desktop', name: 'macOS', detail: 'Apple silicon', file: macFile },
    { key: 'windows', anchor: undefined, testid: undefined, mode: 'desktop', name: 'Windows', detail: '64-bit Intel and AMD', file: release.windows ?? null },
    { key: 'linux', anchor: undefined, testid: undefined, mode: 'desktop', name: 'Linux', detail: '64-bit Intel and AMD', file: release.linux ?? null },
    { key: 'chrome', anchor: 'extension', testid: 'install-channel-extension', mode: 'extension', name: 'Chrome and Brave', detail: 'Extension, loaded in Developer mode', file: release.chrome ?? null },
    { key: 'android', anchor: 'mobile', testid: 'install-channel-mobile', mode: 'mobile', name: 'Android', detail: 'Test APK, installed by hand', file: release.android ?? null },
  ]);

  onMount(() => {
    const agent = navigator.userAgent;
    // An iPad presents itself as a Mac, but only the iPad has a touch screen.
    if (/Android|iPhone|iPad/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)) pickDevice('phone');
    else if (/Windows/.test(agent)) pickDevice('windows');
    else if (/Linux|X11/.test(agent)) pickDevice('linux');
  });

  function pickDevice(next: Device): void {
    device = next;
    chosenLauncher = null;
    modeId = next === 'phone' ? 'mobile' : 'cli';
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

  function layerKey(event: KeyboardEvent, id: LayerId): void {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    layer = id;
  }
</script>

{#snippet box(id: LayerId, x: number, y: number, width: number, height: number, detail: string)}
  <g
    class="layer"
    class:chosen={layer === id}
    role="button"
    tabindex="0"
    aria-pressed={layer === id}
    aria-label={`${LAYER_NAMES[id]}: ${detail}`}
    onclick={() => { layer = id; }}
    onkeydown={event => layerKey(event, id)}
  >
    <rect {x} {y} {width} {height} rx="10" />
    <text class="name" x={x + 16} y={y + 24}>{LAYER_NAMES[id]}</text>
    <text class="detail" class:own={id === 'frontend' && mode.frontendLocal} class:risk={id === 'frontend' && !mode.frontendLocal} x={x + 16} y={y + 43}>{detail}</text>
  </g>
{/snippet}

{#snippet modeCells(id: ArchitectureModeId)}
  {@const item = modeOf(id)}
  <td class="origin" class:remote={!item.frontendLocal}><span class="cell-label">Code from</span>{item.frontendOrigin}</td>
  <td class="awake"><span class="cell-label">Awake</span>{item.persistence}</td>
{/snippet}

{#snippet facts(read: (item: ArchitectureMode) => string)}
  <dl class="facts">
    {#each ARCHITECTURE_MODES as item (item.id)}
      <div><dt>{item.name}</dt><dd>{read(item)}</dd></div>
    {/each}
  </dl>
{/snippet}

<div data-testid="install-variant-a2">
  <section class="site-wide hero">
    <div class="start">
      {#if testnet !== false}<p class="net" class:unknown={testnet === null}>Testnet. Test funds have no real value.</p>{/if}
      <h1>Install xln</h1>
      <p class="lede">The wallet and its engine, running on a device you control. The app is the same everywhere. What differs is who delivers its code and how long it stays awake.</p>

      <div class="tabs" role="tablist" tabindex="-1" aria-label="Your device" onkeydown={moveTab}>
        {#each DEVICES as [id, name] (id)}
          <button type="button" role="tab" id="a2-device-{id}" aria-controls="a2-device-panel" aria-selected={device === id} tabindex={device === id ? 0 : -1} onclick={() => pickDevice(id)}>{name}</button>
        {/each}
      </div>

      <div class="site-card panel" id="a2-device-panel" role="tabpanel" aria-labelledby="a2-device-{device}">
        {#if device === 'phone'}
          <h2>On your phone</h2>
          {#if release.android}
            <a class="site-button wide" href={release.android.url} download data-testid="android-download"><Download size={16} /> Download for Android · {size(release.android.bytes)}</a>
          {:else}
            <p>The Android build is not published yet.</p>
          {/if}
          <button type="button" class="site-quiet wide" onclick={onOpenQr}><QrCode size={16} /> Web wallet by QR code</button>
          <p>The iPhone app will come through TestFlight. A phone pauses apps in the background, so use a watchtower with it.</p>
        {:else}
          <div class="panel-head">
            <h2>Run your own node</h2>
            <span class="tag">Recommended</span>
          </div>
          <div class="launchers" role="group" aria-label="Way to install in the console">
            {#each LAUNCHERS as [id, name] (id)}
              <button type="button" aria-pressed={launcher === id} onclick={() => { chosenLauncher = id; modeId = 'cli'; }}>{name}</button>
            {/each}
          </div>
          {#if command}
            <div class="command" data-testid="install-primary-command">
              <code>{command}</code>
              <button type="button" class="site-button" aria-label="Copy the command" onclick={() => copy(command)}>
                {#if copied === command}<Check size={16} /> Copied{:else}<Copy size={16} /> Copy{/if}
              </button>
            </div>
            <p>{LAUNCHER_NOTES[launcher]}{#if launcher === 'curl'}{' '}<a href="/install.sh">Read the script</a>{/if}</p>
          {:else if launcher === 'curl'}
            <p>{device !== 'macos' ? 'The curl installer is for macOS only. Use bunx or npm on Linux/Windows.' : macLoaded ? 'No Mac build is published right now.' : 'Checking published builds…'}</p>
          {:else}
            <p>Comes with the next testnet release.</p>
          {/if}
          <div class="or"><span>or as a desktop application</span></div>
          {#if deviceFile}
            <a class="site-quiet wide" href={deviceFile.url} download data-testid="desktop-download" onpointerenter={() => { modeId = 'desktop'; }} onfocus={() => { modeId = 'desktop'; }}>
              <Download size={16} /> Download for {deviceName}{deviceFile.bytes ? ` · ${size(deviceFile.bytes)}` : ''}
            </a>
            <p>Your system may warn about an unsigned test build. <a href="#a2-opening" onclick={() => { openingNoteOpen = true; }}>How to open it</a></p>
          {:else}
            <p>The build for {deviceName} is not published yet.</p>
          {/if}
        {/if}
      </div>

      <p class="preview">
        Only looking?
        <button type="button" class="inline" data-testid="landing-open-react" onclick={onOpenWallet}>Open the web preview</button>.
        Our server sends its code on every visit, so keep amounts small.
      </p>
    </div>

    <figure class="site-card canvas">
      <figcaption>What runs where</figcaption>
      <div class="modes" role="group" aria-label="Way to run xln">
        {#each ARCHITECTURE_MODES as item (item.id)}
          <button type="button" aria-pressed={modeId === item.id} onclick={() => { modeId = item.id; }}>{item.shortName}</button>
        {/each}
      </div>

      <svg viewBox="0 0 400 474" role="group" aria-label={`${mode.name}: the frontend, the R-Adapter and the nested Runtime, Entity and Account`}>
        <!-- Where the code comes from. It stays outside the border of the device. -->
        <rect class="source" class:risk={!mode.frontendLocal} x="90" y="1" width="220" height="38" rx="10" />
        <text class="name" x="200" y="25" text-anchor="middle">{mode.frontendLocal ? 'Release you installed' : 'xln.finance server'}</text>
        <path class="delivery" class:risk={!mode.frontendLocal} d="M200 39V96m-5-6 5 6 5-6" />
        <text class="detail" class:risk={!mode.frontendLocal} x="212" y="61">{mode.frontendLocal ? 'only when you update' : 'new code on every visit'}</text>

        {#if modeId === 'hub'}
          <rect class="place" x="1" y="72" width="398" height="104" rx="16" />
          <rect class="place" x="1" y="230" width="398" height="242" rx="16" />
          <text class="where" x="16" y="248">Your server</text>
          <rect class="more-operators" x="24" y="96" width="352" height="20" rx="10" />
        {:else}
          <rect class="place" x="1" y="72" width="398" height="400" rx="16" />
        {/if}
        <text class="where" x="16" y="91">{PLACES[modeId]}</text>

        {@render box('frontend', 16, 102, 368, 60, mode.frontendOrigin)}
        <path class="wire" d="M200 162V256" />
        <g
          class="layer adapter"
          class:chosen={layer === 'adapter'}
          role="button"
          tabindex="0"
          aria-pressed={layer === 'adapter'}
          aria-label={mode.adapterLabel}
          onclick={() => { layer = 'adapter'; }}
          onkeydown={event => layerKey(event, 'adapter')}
        >
          <rect x="68" y="188" width="264" height="30" rx="15" />
          <text class="name" x="200" y="208" text-anchor="middle">{mode.adapterLabel}</text>
        </g>
        {@render box('runtime', 16, 256, 368, 202, mode.runtimeHost)}
        {@render box('entity', 32, 312, 336, 132, modeId === 'hub' ? 'A board of several signers' : 'You, or a board of signers')}
        {@render box('account', 48, 368, 304, 62, 'Signed by both sides')}
      </svg>

      <div class="explain" aria-live="polite">
        <strong>{LAYER_NAMES[layer]}</strong>
        <p>{layerText}</p>
      </div>
      <dl class="state">
        <div><dt>Awake</dt><dd>{mode.persistence}</dd></div>
        <div><dt>Disputes</dt><dd>{mode.watchtowerNote}</dd></div>
      </dl>
    </figure>
  </section>

  <section class="site-wide block" aria-labelledby="a2-downloads">
    <div class="block-head">
      <h2 id="a2-downloads">All downloads</h2>
      <a class="outside" href={GITHUB_RELEASES_URL} target="_blank" rel="noreferrer">All builds on GitHub <ArrowUpRight size={15} /></a>
    </div>
    <table>
      <thead>
        <tr><th scope="col">Platform</th><th scope="col">Interface code from</th><th scope="col">Stays awake</th><th scope="col">SHA-256</th><th scope="col"><span class="hidden">Get it</span></th></tr>
      </thead>
      <tbody>
        <tr id="console" data-testid="install-channel-cli">
          <th scope="row">Console<small>curl, bunx or npm</small></th>
          {@render modeCells('cli')}
          <td class="sum">{launcher === 'curl' ? 'Checked by the script' : 'Not checked by bunx and npm'}</td>
          <td class="get">
            {#if command}
              <button type="button" class="site-quiet" onclick={() => copy(command)}>{#if copied === command}<Check size={15} /> Copied{:else}<Copy size={15} /> Copy {launcher === 'npx' ? 'npm' : launcher}{/if}</button>
            {:else}<span class="soon">Soon</span>{/if}
          </td>
        </tr>
        {#each rows as row (row.key)}
          {@const file = row.file}
          <tr id={row.anchor} data-testid={row.testid}>
            <th scope="row">{row.name}<small>{row.detail}</small></th>
            {@render modeCells(row.mode)}
            <td class="sum">
              {#if file}
                <button type="button" class="hash" title={file.sha256} aria-label={`Copy the SHA-256 checksum for ${row.name}`} onclick={() => copy(file.sha256)}>
                  <code>{file.sha256.slice(0, 6)}…{file.sha256.slice(-6)}</code>
                  {#if copied === file.sha256}<Check size={14} />{:else}<Copy size={14} />{/if}
                </button>
              {/if}
            </td>
            <td class="get">
              {#if file}
                <a class="site-quiet" href={file.url} download aria-label={`Download for ${row.name}`}><Download size={15} /> {size(file.bytes) || 'Download'}</a>
              {:else}<span class="soon">Soon</span>{/if}
            </td>
          </tr>
        {/each}
        <tr>
          <th scope="row">iPhone and iPad<small>Through TestFlight</small></th>
          {@render modeCells('mobile')}
          <td class="sum"></td>
          <td class="get"><span class="soon">Soon</span></td>
        </tr>
        <tr id="web" data-testid="install-channel-web">
          <th scope="row">Web preview<small>Server compromise risk</small></th>
          {@render modeCells('web')}
          <td class="sum">New code on every visit</td>
          <td class="get"><a class="site-quiet" href="/ui/">Open</a></td>
        </tr>
        <tr id="hub">
          <th scope="row">Server or hub<small>One or several signers</small></th>
          {@render modeCells('hub')}
          <td class="sum"></td>
          <td class="get"><a class="site-quiet" href="#a2-servers" onclick={() => { hubNoteOpen = true; }}>Commands</a></td>
        </tr>
      </tbody>
    </table>
  </section>

  <section class="site-wide block" aria-labelledby="a2-notes">
    <h2 id="a2-notes">Technical notes</h2>
    <div class="site-questions notes">
      <details id="a2-opening" bind:open={openingNoteOpen}>
        <summary>How to open a test build</summary>
        <div class="answer openings">
          <div><h3>macOS</h3><p>Unpack the file, move xln to Applications and open it. Press <strong>Done</strong> on the warning. Then open <strong>System Settings → Privacy &amp; Security</strong> and press <strong>Open Anyway</strong>.</p></div>
          <div><h3>Windows</h3><p>Unpack the file and open <strong>Xln Wallet.exe</strong>. Press <strong>More info</strong>, then <strong>Run anyway</strong>.</p></div>
          <div><h3>Linux</h3><p>Unpack the file and open <strong>xln-wallet</strong> in the unpacked folder.</p></div>
          <div><h3>Chrome and Brave</h3><p>Unpack the file. Open <code>chrome://extensions</code>, turn on <strong>Developer mode</strong>, press <strong>Load unpacked</strong> and choose the folder.</p></div>
          <div><h3>Android</h3><p>Save your backup before you replace an older test APK. Each test build has its own signature.</p></div>
        </div>
      </details>
      <details>
        <summary>One wallet, one engine</summary>
        <div class="answer"><p>{SHARED_ENGINE_STATEMENT}</p></div>
      </details>
      <details>
        <summary>Who can change the interface</summary>
        <div class="answer">{@render facts(item => item.frontendTrustNote)}</div>
      </details>
      <details>
        <summary>Who answers a dispute while you are away</summary>
        <div class="answer">{@render facts(item => item.watchtowerNote)}</div>
      </details>
      <details>
        <summary>Where the keys are</summary>
        <div class="answer">{@render facts(item => item.keyNote)}</div>
      </details>
      <details id="a2-servers" bind:open={hubNoteOpen}>
        <summary>Run a hub, a watchtower or your own network</summary>
        <div class="answer"><RunItYourself launcherUrl={release.launcher?.url} /></div>
      </details>
    </div>
  </section>

  <SecurityTradeoffs />
</div>

<style>
  .hero {
    display: grid;
    grid-template-columns: minmax(0, 1.12fr) minmax(0, 1fr);
    align-items: start;
    gap: clamp(32px, 5.5vw, 84px);
    padding-top: clamp(28px, 4.5vw, 64px);
  }

  .start,
  .canvas {
    min-width: 0;
  }

  .net {
    margin-bottom: 12px;
    color: var(--ink-3);
    font-size: 14px;
  }

  .lede {
    max-width: 34em;
    margin: 18px 0 30px;
    color: var(--ink-2);
    font-size: 18px;
  }

  .tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 22px;
    border-bottom: 1px solid var(--line);
  }

  .tabs button {
    min-height: 44px;
    margin-bottom: -1px;
    padding: 0;
    border: 0;
    border-bottom: 2px solid transparent;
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
    border-bottom-color: var(--ink);
    color: var(--ink);
  }

  .panel {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 14px;
    margin-top: 20px;
    padding: 24px;
    border: 1px solid var(--line);
  }

  .panel h2 {
    font-size: 20px;
    letter-spacing: -0.02em;
    line-height: 1.3;
  }

  .panel p {
    color: var(--ink-2);
    font-size: 14px;
  }

  .panel-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .tag {
    color: var(--own);
    font-size: 14px;
    font-weight: 600;
  }

  .launchers {
    display: flex;
    gap: 16px;
  }

  .launchers button {
    min-height: 32px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--ink-3);
    font: 500 14px/1 ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
    cursor: pointer;
  }

  .launchers button:hover,
  .launchers button[aria-pressed='true'] {
    color: var(--ink);
  }

  .launchers button[aria-pressed='true'] {
    text-decoration: underline;
    text-decoration-thickness: 2px;
    text-underline-offset: 7px;
  }

  .command {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 10px 10px 10px 16px;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--well);
  }

  .command code {
    flex: 1;
    min-width: 0;
    font-size: 14px;
    overflow-wrap: anywhere;
    user-select: all;
  }

  .or {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-top: 6px;
    color: var(--ink-3);
    font-size: 14px;
  }

  .or::before,
  .or::after {
    content: '';
    flex: 1;
    height: 1px;
    background: var(--line);
  }

  .wide {
    width: 100%;
    box-sizing: border-box;
  }

  .preview {
    margin-top: 18px;
    color: var(--ink-2);
    font-size: 14px;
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

  .canvas {
    margin: 0;
    padding: 24px;
    border: 1px solid var(--line);
  }

  .canvas figcaption {
    color: var(--ink);
    font-size: 15px;
    font-weight: 600;
  }

  .modes {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 2px;
    margin: 14px 0 22px;
    padding: 3px;
    border-radius: 11px;
    background: var(--well);
  }

  .modes button {
    min-height: 36px;
    padding: 0 4px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--ink-2);
    font: inherit;
    font-size: 14px;
    font-weight: 550;
    cursor: pointer;
  }

  .modes button:hover {
    color: var(--ink);
  }

  .modes button[aria-pressed='true'] {
    background: var(--card);
    box-shadow: 0 1px 2px rgb(0 0 0 / 0.16);
    color: var(--ink);
  }

  .canvas svg {
    display: block;
    width: 100%;
    max-width: 480px;
    height: auto;
    margin-inline: auto;
    font-family: inherit;
  }

  .canvas text {
    fill: var(--ink-2);
    font-size: 12.5px;
  }

  .canvas text.name {
    fill: var(--ink);
    font-size: 14px;
    font-weight: 600;
  }

  .canvas text.where {
    fill: var(--ink-3);
    font-size: 12px;
  }

  .canvas text.own {
    fill: var(--own);
  }

  .canvas text.risk {
    fill: var(--risk);
  }

  .source {
    fill: var(--card);
    stroke: var(--line);
  }

  .source.risk {
    fill: var(--risk-bg);
    stroke: var(--risk);
  }

  .delivery {
    fill: none;
    stroke: var(--own);
    stroke-dasharray: 3 4;
    stroke-width: 1.5;
  }

  .delivery.risk {
    stroke: var(--risk);
    stroke-dasharray: none;
  }

  .place {
    fill: none;
    stroke: var(--ink-3);
    stroke-dasharray: 2 5;
    stroke-linecap: round;
  }

  .more-operators {
    fill: var(--well);
    stroke: var(--line);
  }

  .wire {
    fill: none;
    stroke: var(--promise);
    stroke-width: 1.5;
  }

  .layer {
    cursor: pointer;
    outline: none;
  }

  .layer rect {
    fill: var(--card);
    stroke: var(--line);
    stroke-width: 1.25;
    transition: stroke 140ms ease;
  }

  .layer:hover rect {
    stroke: var(--ink-3);
  }

  .layer.adapter rect {
    stroke: var(--promise);
  }

  .layer.chosen rect {
    fill: var(--well);
    stroke: var(--ink);
    stroke-width: 1.75;
  }

  .layer:focus-visible rect {
    stroke: var(--promise);
    stroke-width: 3;
  }

  .explain {
    min-height: 92px;
    margin-top: 20px;
    font-size: 14px;
  }

  .explain p {
    margin-top: 2px;
    color: var(--ink-2);
  }

  .state {
    display: grid;
    gap: 8px;
    margin: 0;
    padding-top: 16px;
    border-top: 1px solid var(--line);
    font-size: 14px;
  }

  .state div {
    display: grid;
    grid-template-columns: 76px minmax(0, 1fr);
    gap: 12px;
  }

  .state dt {
    color: var(--ink-3);
  }

  .state dd {
    margin: 0;
  }

  .block {
    padding-top: clamp(64px, 7vw, 104px);
  }

  .block-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
  }

  .outside {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 15px;
    font-weight: 550;
  }

  .outside:hover {
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  table {
    width: 100%;
    margin-top: 24px;
    border-collapse: collapse;
    font-size: 14px;
    text-align: left;
  }

  tr {
    scroll-margin-top: 84px;
  }

  th,
  td {
    padding: 15px 20px 15px 0;
    border-bottom: 1px solid var(--line);
    color: var(--ink-2);
    font-weight: 400;
    vertical-align: middle;
  }

  thead th {
    padding-block: 10px;
    color: var(--ink-3);
  }

  tbody th {
    color: var(--ink);
    font-size: 15px;
    font-weight: 600;
  }

  tbody small {
    display: block;
    color: var(--ink-3);
    font-size: 14px;
    font-weight: 400;
  }

  .origin {
    color: var(--own);
  }

  .origin.remote {
    color: var(--risk);
  }

  .cell-label {
    display: none;
  }

  .get {
    padding-right: 0;
    text-align: right;
  }

  .soon {
    color: var(--ink-3);
  }

  .hash {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-height: 32px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--ink-2);
    font-size: 13px;
    white-space: nowrap;
    cursor: pointer;
  }

  .hash:hover {
    color: var(--ink);
  }

  .hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }

  .notes {
    margin-top: 24px;
  }

  .notes details {
    scroll-margin-top: 84px;
  }

  .answer {
    padding-bottom: 28px;
    color: var(--ink-2);
  }

  .answer > p {
    max-width: 44em;
  }

  .openings {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(300px, 100%), 1fr));
    gap: 24px 40px;
    font-size: 15px;
  }

  .openings h3 {
    margin-bottom: 6px;
    color: var(--ink);
    font-size: 15px;
  }

  .facts {
    display: grid;
    gap: 12px;
    margin: 0;
    font-size: 15px;
  }

  .facts div {
    display: grid;
    grid-template-columns: minmax(0, 300px) minmax(0, 1fr);
    gap: 4px 24px;
  }

  .facts dt {
    color: var(--ink);
    font-weight: 550;
  }

  .facts dd {
    margin: 0;
  }

  @media (max-width: 980px) {
    .hero {
      grid-template-columns: minmax(0, 1fr);
    }

    /* The rows become small blocks: name and button on the first line, the facts under them. */
    table,
    tbody {
      display: block;
    }

    thead {
      display: none;
    }

    tbody tr {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 6px 16px;
      padding: 18px 0;
      border-bottom: 1px solid var(--line);
    }

    tbody th,
    tbody td {
      padding: 0;
      border: 0;
    }

    .get {
      grid-area: 1 / 2;
    }

    .origin,
    .awake,
    .sum {
      grid-column: 1 / -1;
    }

    .sum:empty {
      display: none;
    }

    .cell-label {
      display: inline-block;
      width: 84px;
      color: var(--ink-3);
    }
  }

  @media (max-width: 640px) {
    .panel,
    .canvas {
      padding: 18px;
    }

    .command {
      flex-direction: column;
      align-items: stretch;
      padding: 14px;
    }

    .facts div {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
