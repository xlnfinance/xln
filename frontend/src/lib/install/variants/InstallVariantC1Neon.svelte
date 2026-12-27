<script lang="ts">
  import { onMount } from 'svelte';
  import {
    ArrowRight,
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

  let { mac, macBytes, release, onOpenWallet, onOpenQr }: InstallProps = $props();

  type GoalId = 'try' | 'daily' | 'vault' | 'hub';
  type DeviceId = 'macos' | 'windows' | 'linux' | 'phone' | 'server';

  let goal = $state<GoalId>('daily');
  let device = $state<DeviceId>('macos');
  let copied = $state('');

  const launchers = $derived(release.launcher ? launcherCommands(release.launcher.url) : null);

  const recommendedModeId = $derived.by<ArchitectureModeId>(() => {
    if (goal === 'hub' || device === 'server') return 'hub';
    if (goal === 'try') return 'web';
    if (device === 'phone') return 'mobile';
    if (goal === 'vault') return 'cli';
    return 'desktop';
  });

  const mode = $derived(ARCHITECTURE_MODES.find(m => m.id === recommendedModeId) ?? DEFAULT_ARCHITECTURE_MODE);

  const primaryDesktop = $derived(
    device === 'macos'
      ? (mac ? { label: 'Download macOS arm64', url: mac.url, bytes: macBytes, sha: mac.sha256 } : null)
      : device === 'windows' && release.windows
        ? { label: 'Download Windows x64', url: release.windows.url, bytes: release.windows.bytes, sha: release.windows.sha256 }
        : device === 'linux' && release.linux
          ? { label: 'Download Linux x64', url: release.linux.url, bytes: release.linux.bytes, sha: release.linux.sha256 }
          : null,
  );

  const consoleCmd = $derived(
    device === 'macos' && mac
      ? MAC_INSTALL_COMMAND
      : launchers?.bunx ?? null,
  );

  onMount(() => {
    const ua = navigator.userAgent;
    if (/Android|iPhone|iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) device = 'phone';
    else if (/Windows/.test(ua)) device = 'windows';
    else if (/Linux|X11/.test(ua)) device = 'linux';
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

<div class="c1-wrap" data-testid="install-variant-c1">
  <section class="site-wide intro">
    <span class="kicker">Guided setup · testnet</span>
    <h1>Pick the right xln for you</h1>
    <p class="lede">Two clicks to match your device and security level. Every option runs the exact same wallet engine.</p>
  </section>

  <section class="site-wide picker-grid">
    <div class="site-card questions">
      <div class="q-block">
        <h2>1. How will you use xln?</h2>
        <div class="choice-list">
          {#each [
            ['try', 'Try testnet fast', 'Zero install, small test amounts'],
            ['daily', 'Daily wallet', 'Pinned local code on your device'],
            ['vault', 'Larger balances', 'Independent node & multi-signer ready'],
            ['hub', 'Run a hub / server', '24/7 server Runtime + operator UI'],
          ] as const as [id, title, sub]}
            <button
              type="button"
              class="choice"
              class:selected={goal === id}
              onclick={() => { goal = id; }}
            >
              <strong>{title}</strong>
              <span>{sub}</span>
            </button>
          {/each}
        </div>
      </div>

      <div class="q-block">
        <h2>2. Which device?</h2>
        <div class="device-pills">
          {#each [
            ['macos', 'macOS'],
            ['windows', 'Windows'],
            ['linux', 'Linux'],
            ['phone', 'Phone'],
            ['server', 'Server'],
          ] as const as [id, label]}
            <button
              type="button"
              class="dpill"
              class:selected={device === id}
              onclick={() => { device = id; }}
            >
              {label}
            </button>
          {/each}
        </div>
      </div>
    </div>

    <div class="site-card result" data-testid="c1-recommendation">
      <div class="result-top">
        <span class="rec-tag">Recommended for you</span>
        <span class="origin" class:local={mode.frontendLocal} class:remote={!mode.frontendLocal}>
          {#if mode.frontendLocal}<ShieldCheck size={14} />{:else}<ShieldAlert size={14} />{/if}
          {mode.frontendOrigin}
        </span>
      </div>

      <h3>{mode.name}</h3>
      <p class="summary">{mode.summary}</p>

      <div class="cta-area">
        {#if recommendedModeId === 'web'}
          <button type="button" class="site-button" data-testid="landing-open-react" onclick={onOpenWallet}>
            <Globe size={16} /> Open web preview <ArrowRight size={15} />
          </button>
          {#if release.chrome}
            <a class="site-quiet" href={release.chrome.url} download><Puzzle size={15} /> Or try Chrome extension</a>
          {/if}
        {:else if recommendedModeId === 'desktop' && primaryDesktop}
          <a class="site-button" href={primaryDesktop.url} download>
            <Download size={16} /> {primaryDesktop.label}{primaryDesktop.bytes ? ` (${Math.round(primaryDesktop.bytes / 1e6)} MB)` : ''}
          </a>
          <p class="sha">SHA-256 <code>{primaryDesktop.sha}</code></p>
        {:else if recommendedModeId === 'cli' && consoleCmd}
          <div class="cmd-row">
            <code>{consoleCmd}</code>
            <button type="button" class="site-button" onclick={() => copyText(consoleCmd)}>
              {#if copied === consoleCmd}<Check size={15} /> Copied{:else}<Copy size={15} /> Copy{/if}
            </button>
          </div>
          <p class="hint">Listens on localhost:8080 and keeps running when you close the browser.</p>
        {:else if recommendedModeId === 'mobile'}
          {#if release.android}
            <a class="site-button" href={release.android.url} download>
              <Download size={16} /> Download Android APK ({Math.round(release.android.bytes / 1e6)} MB)
            </a>
          {/if}
          <button type="button" class="site-quiet" onclick={onOpenQr}><QrCode size={15} /> Open web wallet by QR</button>
        {:else if recommendedModeId === 'hub'}
          {#if launchers}
            <div class="cmd-row">
              <code>{launchers.bunx} hub --derive-cli</code>
              <button type="button" class="site-button" onclick={() => copyText(`${launchers.bunx} hub --derive-cli`)}>
                {#if copied === `${launchers.bunx} hub --derive-cli`}<Check size={15} /> Copied{:else}<Copy size={15} /> Copy{/if}
              </button>
            </div>
          {:else}
            <span class="hint">Console hub package will appear once the testnet release finishes publishing.</span>
          {/if}
        {:else}
          <button type="button" class="site-button" onclick={onOpenWallet}>Open web preview while build publishes</button>
        {/if}
      </div>

      <div class="mini-arch">
        <div class="mini-title"><Layers size={14} /> Architecture snapshot</div>
        <div class="mini-flow">
          <div class="node" class:risk={!mode.frontendLocal}>
            <small>UI origin</small>
            <strong>{mode.frontendLocal ? 'Pinned / localhost' : 'Remote server'}</strong>
          </div>
          <ArrowRight size={14} />
          <div class="node adapter">
            <small>Bridge</small>
            <strong>R-Adapter</strong>
          </div>
          <ArrowRight size={14} />
          <div class="node engine">
            <small>Nested stack</small>
            <strong>Runtime → Entity → Account</strong>
          </div>
        </div>
        <p class="arch-note">{mode.persistence}. {mode.watchtowerNote}</p>
      </div>
    </div>
  </section>

  <section class="site-wide shelf">
    <div class="shelf-head">
      <h2>All 6 downloads &amp; modes</h2>
      <p>{SHARED_ENGINE_STATEMENT}</p>
    </div>
    <div class="compact-grid">
      <div class="site-card crow" id="console">
        <Terminal size={18} />
        <div><strong>Console</strong><span>{device === 'macos' && mac ? 'curl (Mac)' : launchers ? 'bunx / npm' : 'Soon'}</span></div>
        {#if consoleCmd}
          <button type="button" class="site-quiet" onclick={() => copyText(consoleCmd)}>{copied === consoleCmd ? 'Copied' : 'Copy'}</button>
        {/if}
      </div>
      <div class="site-card crow" id="desktop">
        <Monitor size={18} />
        <div>
          <strong>macOS arm64</strong>
          {#if mac}
            <span><button type="button" class="sha-copy" title={mac.sha256} onclick={() => copyText(mac.sha256)}>{copied === mac.sha256 ? 'SHA copied' : `SHA ${mac.sha256.slice(0, 8)}…`}</button></span>
            <details class="sha-full"><summary>Full SHA-256</summary><code class="mono">{mac.sha256}</code></details>
          {:else}
            <span>Soon</span>
          {/if}
        </div>
        {#if mac}<a class="site-quiet" href={mac.url} download>Download</a>{/if}
      </div>
      <div class="site-card crow">
        <Monitor size={18} />
        <div>
          <strong>Windows x64</strong>
          {#if release.windows}
            <span><button type="button" class="sha-copy" title={release.windows.sha256} onclick={() => copyText(release.windows!.sha256)}>{copied === release.windows.sha256 ? 'SHA copied' : `SHA ${release.windows.sha256.slice(0, 8)}…`}</button></span>
            <details class="sha-full"><summary>Full SHA-256</summary><code class="mono">{release.windows.sha256}</code></details>
          {:else}
            <span>Soon</span>
          {/if}
        </div>
        {#if release.windows}<a class="site-quiet" href={release.windows.url} download>Download</a>{/if}
      </div>
      <div class="site-card crow">
        <Monitor size={18} />
        <div>
          <strong>Linux x64</strong>
          {#if release.linux}
            <span><button type="button" class="sha-copy" title={release.linux.sha256} onclick={() => copyText(release.linux!.sha256)}>{copied === release.linux.sha256 ? 'SHA copied' : `SHA ${release.linux.sha256.slice(0, 8)}…`}</button></span>
            <details class="sha-full"><summary>Full SHA-256</summary><code class="mono">{release.linux.sha256}</code></details>
          {:else}
            <span>Soon</span>
          {/if}
        </div>
        {#if release.linux}<a class="site-quiet" href={release.linux.url} download>Download</a>{/if}
      </div>
      <div class="site-card crow" id="extension">
        <Puzzle size={18} />
        <div>
          <strong>Chrome Extension</strong>
          {#if release.chrome}
            <span>{Math.round(release.chrome.bytes / 1e6)} MB · <button type="button" class="sha-copy" title={release.chrome.sha256} onclick={() => copyText(release.chrome!.sha256)}>{copied === release.chrome.sha256 ? 'SHA copied' : `SHA ${release.chrome.sha256.slice(0, 8)}…`}</button></span>
            <details class="sha-full"><summary>Full SHA-256</summary><code class="mono">{release.chrome.sha256}</code></details>
          {:else}
            <span>Soon</span>
          {/if}
        </div>
        {#if release.chrome}<a class="site-quiet" href={release.chrome.url} download>Download</a>{/if}
      </div>
      <div class="site-card crow" id="mobile">
        <Smartphone size={18} />
        <div>
          <strong>Android APK</strong>
          {#if release.android}
            <span>{Math.round(release.android.bytes / 1e6)} MB · <button type="button" class="sha-copy" title={release.android.sha256} onclick={() => copyText(release.android!.sha256)}>{copied === release.android.sha256 ? 'SHA copied' : `SHA ${release.android.sha256.slice(0, 8)}…`}</button></span>
            <details class="sha-full"><summary>Full SHA-256</summary><code class="mono">{release.android.sha256}</code></details>
          {:else}
            <span>Soon</span>
          {/if}
        </div>
        {#if release.android}<a class="site-quiet" href={release.android.url} download>Download</a>{/if}
      </div>
      <div class="site-card crow">
        <Server size={18} />
        <div><strong>All GitHub builds</strong><span>Checksums &amp; source</span></div>
        <a class="site-quiet" href={GITHUB_RELEASES_URL} target="_blank" rel="noreferrer">Open</a>
      </div>
      <div class="site-card crow" id="web">
        <Globe size={18} />
        <div><strong>Web preview</strong><span>Small testnet amounts</span></div>
        <a class="site-quiet" href="/ui/">Launch</a>
      </div>
    </div>
  </section>

  <section class="site-wide shelf">
    <RunItYourself launcherUrl={release.launcher?.url} />
  </section>

  <SecurityTradeoffs />
</div>

<style>
  .intro {
    padding-top: clamp(32px, 5vw, 64px);
    padding-bottom: 24px;
  }

  .kicker {
    display: inline-block;
    margin-bottom: 10px;
    color: var(--own);
    font-size: 13px;
    font-weight: 650;
    text-transform: uppercase;
    letter-spacing: 0.02em;
  }

  .lede {
    margin-top: 12px;
    color: var(--ink-2);
    font-size: 17px;
    max-width: 58ch;
  }

  .picker-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr);
    gap: 18px;
    align-items: stretch;
  }

  .questions,
  .result {
    padding: 24px;
    border: 1px solid var(--line);
  }

  .questions {
    display: grid;
    gap: 22px;
  }

  .q-block h2 {
    font-size: 17px;
    letter-spacing: -0.01em;
    margin-bottom: 10px;
  }

  .choice-list {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }

  .choice {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 3px;
    padding: 12px;
    border: 1.5px solid var(--line);
    border-radius: 12px;
    background: var(--well);
    color: var(--ink);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .choice strong {
    font-size: 14px;
  }

  .choice span {
    font-size: 12px;
    color: var(--ink-2);
  }

  .choice.selected {
    border-color: var(--own);
    background: var(--card);
    box-shadow: 0 0 0 1px var(--own);
  }

  .device-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .dpill {
    min-height: 36px;
    padding: 0 14px;
    border: 1.5px solid var(--line);
    border-radius: 999px;
    background: var(--well);
    color: var(--ink-2);
    font: inherit;
    font-size: 13px;
    font-weight: 550;
    cursor: pointer;
  }

  .dpill.selected {
    border-color: var(--ink);
    background: var(--button);
    color: var(--button-ink);
  }

  .result {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .result-top {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }

  .rec-tag {
    font-size: 12px;
    font-weight: 700;
    color: var(--own);
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }

  .origin {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
  }

  .origin.local {
    background: var(--press);
    color: var(--own);
  }

  .origin.remote {
    background: var(--risk-bg);
    color: var(--risk);
  }

  .result h3 {
    font-size: 26px;
    letter-spacing: -0.025em;
  }

  .summary {
    color: var(--ink-2);
    font-size: 15px;
  }

  .cta-area {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 10px;
  }

  .cmd-row {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    box-sizing: border-box;
    padding: 8px 8px 8px 14px;
    border-radius: 12px;
    border: 1px solid var(--line);
    background: var(--well);
  }

  .cmd-row code {
    flex: 1;
    min-width: 0;
    font-size: 13px;
    overflow-wrap: anywhere;
  }

  .sha,
  .hint {
    font-size: 12px;
    color: var(--ink-3);
    overflow-wrap: anywhere;
  }

  .mini-arch {
    margin-top: auto;
    padding: 14px;
    border-radius: 12px;
    background: var(--well);
    border: 1px solid var(--line);
    display: grid;
    gap: 10px;
  }

  .mini-title {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    font-weight: 650;
    color: var(--ink-2);
  }

  .mini-flow {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    color: var(--ink-3);
  }

  .node {
    padding: 6px 10px;
    border-radius: 8px;
    border: 1px solid var(--own);
    background: var(--card);
    font-size: 12px;
  }

  .node.risk {
    border-color: var(--risk);
  }

  .node.adapter {
    border-color: var(--promise);
  }

  .node.engine {
    border-color: var(--owe);
  }

  .node small {
    display: block;
    font-size: 10px;
    color: var(--ink-3);
  }

  .arch-note {
    font-size: 12px;
    color: var(--ink-2);
  }

  .shelf {
    padding-top: clamp(52px, 6vw, 84px);
    padding-bottom: 12px;
  }

  .shelf-head {
    margin-bottom: 18px;
  }

  .shelf-head p {
    margin-top: 8px;
    color: var(--ink-2);
    font-size: 14px;
    max-width: 72ch;
  }

  .compact-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 12px;
  }

  .crow {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 14px;
    border: 1px solid var(--line);
  }

  .crow div {
    flex: 1;
    min-width: 0;
  }

  .crow strong {
    display: block;
    font-size: 13px;
  }

  .crow span {
    display: block;
    font-size: 12px;
    color: var(--ink-3);
  }

  .sha-copy {
    appearance: none;
    border: 0;
    background: transparent;
    padding: 0;
    font: inherit;
    color: inherit;
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
  }

  .sha-full {
    margin-top: 4px;
    font-size: 11px;
    color: var(--ink-3);
  }

  .sha-full summary {
    cursor: pointer;
  }

  .sha-full code {
    display: block;
    margin-top: 2px;
    overflow-wrap: anywhere;
    font-size: 10px;
    color: var(--ink-2);
  }

  @media (max-width: 1080px) {
    .compact-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }

  @media (max-width: 860px) {
    .picker-grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  @media (max-width: 560px) {
    .choice-list,
    .compact-grid {
      grid-template-columns: minmax(0, 1fr);
    }

    .cmd-row {
      flex-direction: column;
      align-items: stretch;
    }
  }
</style>
