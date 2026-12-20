<script lang="ts">
  import MacDownload from '#lib/install/MacDownload.svelte';
  import { onDestroy, onMount } from 'svelte';
  import {
    ArrowDown,
    ArrowRight,
    ArrowUpRight,
    Check,
    Copy,
    Globe2,
    KeyRound,
    Laptop,
    Puzzle,
    QrCode,
    Smartphone,
    Terminal,
  } from 'lucide-svelte';
  import {
    AIRGAPPED_DERIVE_COMMAND,
    DEFAULT_RELEASE_VERSION,
    GITHUB_RELEASES_URL,
    INSTALL_CHANNELS,
    LOCAL_RUNTIME_COMMAND,
    type InstallChannel,
  } from '#lib/install/platforms.ts';
  import QrInstallModal from '#lib/install/QrInstallModal.svelte';
  import SecurityTradeoffs from '#lib/install/SecurityTradeoffs.svelte';
  import './install-page.css';

  let releaseTag = $state(DEFAULT_RELEASE_VERSION);
  let copiedTarget = $state<'primary' | 'cli' | 'derive' | null>(null);
  let qrModalOpen = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  const nativeChannels = INSTALL_CHANNELS.filter((item) => item.group === 'native');
  const sovereignChannels = INSTALL_CHANNELS.filter((item) => item.group === 'sovereign');

  const copyCommand = async (target: 'primary' | 'cli' | 'derive', text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard may be unavailable in restricted or headless contexts.
    }
    copiedTarget = target;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copiedTarget = null;
    }, 1400);
  };

  onMount(async () => {
    try {
      const response = await fetch('/docs-catalog/releases/manifest.json');
      if (!response.ok) return;
      const manifest = (await response.json()) as { latest?: unknown };
      if (typeof manifest?.latest === 'string' && manifest.latest.trim()) {
        releaseTag = `v${manifest.latest.trim().replace(/^v/i, '')}`;
      }
    } catch {
      // Retain pinned default version if static catalog is omitted.
    }
  });

  onDestroy(() => clearTimeout(copyTimer));

  const actionIcon = (channel: InstallChannel): 'down' | 'right' | 'upRight' => {
    if (channel.action === 'Download') return 'down';
    if (channel.href.startsWith('http')) return 'upRight';
    return 'right';
  };
</script>

<svelte:head>
  <title>Install xln finance</title>
  <meta
    name="description"
    content="Check app availability, compare wallet options — or open immediately in your browser with clear security tradeoffs."
  />
</svelte:head>

<main class="install-page">
  <header class="topbar-shell">
    <nav class="install-nav" aria-label="Install navigation">
      <div class="nav-brand">
        <a class="wordmark" href="/">xln</a>
        <a class="version-pill" href="/releases" title="Foundation Hanko verified manifest">
          {releaseTag}
        </a>
      </div>

      <div class="nav-links">
        <a href="/install" class="nav-link active">Install</a>
        <a href="/releases" class="nav-link">Releases</a>
        <a href="/docs" class="nav-link">Docs</a>
        <a
          href="https://github.com/xlnfinance/xln"
          class="nav-link nav-hide-sm"
          target="_blank"
          rel="noreferrer"
        >
          GitHub <ArrowUpRight size={13} />
        </a>
        <a href="/ui/" class="nav-cta">
          Open Wallet <ArrowRight size={13} />
        </a>
      </div>
    </nav>
  </header>

  <section class="hero">
    <div class="hero-copy">
      <p class="eyebrow">xln · {releaseTag}</p>
      <h1>Download <em>xln</em></h1>
      <p class="lede">
        Testnet only. Use test funds and a new wallet. Start in a browser or run XLN locally.
        <a class="guide-link" href="#wallet-guide">Compare convenience and security ↓</a>
      </p>
    </div>

    <div class="hero-terminal">
      <div class="command" data-testid="install-primary-command">
        <div><span>$</span><code>{LOCAL_RUNTIME_COMMAND}</code></div>
        <button
          type="button"
          onclick={() => copyCommand('primary', LOCAL_RUNTIME_COMMAND)}
          aria-label="Copy install command"
        >
          {#if copiedTarget === 'primary'}<Check size={16} />{:else}<Copy size={16} />{/if}
        </button>
      </div>
      <div class="runtime-flow" aria-label="Local connection architecture">
        <span>browser UI</span>
        <i>↔</i>
        <span>127.0.0.1:8080</span>
        <i>↔</i>
        <strong>local xln app &amp; watchtower</strong>
      </div>
    </div>
  </section>

  <section class="bento-stack" aria-labelledby="channels-title">
    <h2 id="channels-title" class="sr-only">All install options</h2>

    <div class="bento-row">
      <aside class="section-label-card">
        <div class="section-icon"><Laptop size={18} /></div>
        <div>
          <span class="section-kicker">Apps</span>
          <h3>Desktop, Mobile &amp; Extension</h3>
          <p>
            Installed apps bundle wallet code locally. Check the build and its source before installing.
          </p>
        </div>
        <a class="section-meta-link" href="/releases">
          Signed releases <ArrowUpRight size={12} />
        </a>
      </aside>

      {#each nativeChannels as channel}
        <article class="bento-card" id={channel.id} data-testid={`install-channel-${channel.id}`}>
          <div class="card-top">
            <div class="icon" aria-hidden="true">
              {#if channel.id === 'desktop'}<Laptop size={19} />{/if}
              {#if channel.id === 'mobile'}<Smartphone size={19} />{/if}
              {#if channel.id === 'extension'}<Puzzle size={19} />{/if}
            </div>
            <span class="badge">{channel.label}</span>
          </div>

          <h4>{channel.title}</h4>
          <p class="summary">{channel.summary}</p>
          <div class="platforms">{channel.platforms.join(' · ')}</div>

          <dl class="card-points">
            <div><dt>+</dt><dd>{channel.benefit}</dd></div>
            <div class="tradeoff"><dt>−</dt><dd>{channel.tradeoff}</dd></div>
          </dl>

          <div class="card-actions">
            {#if channel.id === 'desktop'}
              <MacDownload />
            {:else}
              <a
                class="card-cta"
                href={channel.href}
                target={channel.href.startsWith('http') ? '_blank' : undefined}
                rel="noreferrer"
              >
                {channel.action}
                {#if actionIcon(channel) === 'down'}<ArrowDown size={14} />
                {:else if actionIcon(channel) === 'upRight'}<ArrowUpRight size={14} />
                {:else}<ArrowRight size={14} />{/if}
              </a>
            {/if}
            {#if channel.supportsQr}
              <button
                type="button"
                class="qr-btn"
                onclick={() => {
                  qrModalOpen = true;
                }}
              >
                <QrCode size={14} /> QR Code
              </button>
            {/if}
          </div>
        </article>
      {/each}
    </div>

    <div class="bento-row">
      <aside class="section-label-card">
        <div class="section-icon"><Terminal size={18} /></div>
        <div>
          <span class="section-kicker">Web &amp; Self-Hosted</span>
          <h3>Browser, CLI &amp; Server</h3>
          <p>
            Start in one click online, run a persistent local node, or keep keys completely offline.
          </p>
        </div>
        <a class="section-meta-link" href="/ui/">
          Launch Web Wallet <ArrowRight size={12} />
        </a>
      </aside>

      {#each sovereignChannels as channel}
        <article
          class="bento-card"
          class:primary={channel.id === 'cli'}
          data-testid={`install-channel-${channel.id}`}
        >
          <div class="card-top">
            <div class="icon" aria-hidden="true">
              {#if channel.id === 'cli'}<Terminal size={19} />{/if}
              {#if channel.id === 'web'}<Globe2 size={19} />{/if}
            </div>
            <span class="badge" class:badge-sage={channel.id === 'cli'}>{channel.label}</span>
          </div>

          <h4>{channel.title}</h4>
          <p class="summary">{channel.summary}</p>
          <div class="platforms">{channel.platforms.join(' · ')}</div>

          {#if channel.command}
            <button
              class="mini-command"
              type="button"
              onclick={() => copyCommand('cli', channel.command ?? LOCAL_RUNTIME_COMMAND)}
              aria-label="Copy local runtime command"
            >
              <code>{channel.command}</code>
              {#if copiedTarget === 'cli'}<Check size={14} />{:else}<Copy size={14} />{/if}
            </button>
          {/if}

          <dl class="card-points">
            <div><dt>+</dt><dd>{channel.benefit}</dd></div>
            <div class="tradeoff"><dt>−</dt><dd>{channel.tradeoff}</dd></div>
          </dl>

          <div class="card-actions">
            <a
              class="card-cta"
              href={channel.href}
              target={channel.href.startsWith('http') ? '_blank' : undefined}
              rel="noreferrer"
            >
              {channel.action}
              {#if actionIcon(channel) === 'upRight'}<ArrowUpRight size={14} />
              {:else}<ArrowRight size={14} />{/if}
            </a>
            {#if channel.secondaryHref && channel.secondaryAction}
              <a class="secondary-cta" href={channel.secondaryHref}>
                {channel.secondaryAction} <ArrowRight size={13} />
              </a>
            {/if}
          </div>
        </article>
      {/each}

      <article class="bento-card" data-testid="install-sovereign-ops">
        <div class="card-top">
          <div class="icon" aria-hidden="true"><KeyRound size={19} /></div>
          <span class="badge">Offline &amp; Server</span>
        </div>

        <h4>Offline Keys &amp; Watchtower</h4>
        <p class="summary">
          Generate keys offline or run a watchtower on a server you maintain.
        </p>
        <div class="platforms">cli · server · xlnd</div>

        <button
          class="mini-command"
          type="button"
          onclick={() => copyCommand('derive', AIRGAPPED_DERIVE_COMMAND)}
          aria-label="Copy offline key derivation command"
        >
          <code>{AIRGAPPED_DERIVE_COMMAND}</code>
          {#if copiedTarget === 'derive'}<Check size={14} />{:else}<Copy size={14} />{/if}
        </button>

        <dl class="card-points">
          <div><dt>+</dt><dd>A connected, funded watchtower can respond to disputes while your wallet is offline.</dd></div>
          <div class="tradeoff"><dt>−</dt><dd>You manage server uptime and release checksum verification.</dd></div>
        </dl>

        <div class="card-actions">
          <a class="card-cta" href="/releases">
            Verify Checksums <ArrowRight size={14} />
          </a>
          <a class="secondary-cta" href={GITHUB_RELEASES_URL} target="_blank" rel="noreferrer">
            GitHub Releases <ArrowUpRight size={13} />
          </a>
        </div>
      </article>
    </div>
  </section>

  <SecurityTradeoffs />

  <footer class="install-footer">
    <span>xln finance · open source · AGPL-3.0</span>
    <div class="footer-links">
      <a href="/releases">Verified Releases</a>
      <a href={GITHUB_RELEASES_URL} target="_blank" rel="noreferrer">GitHub Releases</a>
      <a href="https://github.com/xlnfinance/xln" target="_blank" rel="noreferrer">Source</a>
    </div>
  </footer>

  <QrInstallModal open={qrModalOpen} onClose={() => { qrModalOpen = false; }} />
</main>
