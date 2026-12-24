<script lang="ts">
  import { KeyRound, Puzzle, QrCode, Smartphone } from 'lucide-svelte';
  import SiteFooter from '#lib/components/Landing/SiteFooter.svelte';
  import SiteHeader from '#lib/components/Landing/SiteHeader.svelte';
  import InstallOptions from '#lib/install/InstallOptions.svelte';
  import { deriveCommand, GITHUB_RELEASES_URL, MORE_CHANNELS } from '#lib/install/platforms.ts';
  import QrInstallModal from '#lib/install/QrInstallModal.svelte';
  import SecurityTradeoffs from '#lib/install/SecurityTradeoffs.svelte';
  import type { TestnetRelease } from '#lib/install/testnet-release.ts';

  let release = $state<TestnetRelease>({});
  let qrModalOpen = $state(false);
</script>

<svelte:head>
  <title>Install xln</title>
  <meta name="description" content="Install the xln testnet from the console or as a desktop application, or open it in the browser. What each way protects, side by side." />
</svelte:head>

<div class="site install" lang="en">
  <SiteHeader />
  <main id="content">
    <section class="site-wide">
      <h1>Download xln</h1>
      <p class="lede">Testnet only. Use test funds and a new wallet. <a href="#wallet-guide">Compare convenience and security</a></p>
      <InstallOptions bind:release />
    </section>

    <section class="site-wide" aria-labelledby="more-title">
      <h2 id="more-title">Phone, extension and offline keys</h2>
      <div class="more">
        {#each MORE_CHANNELS as channel}
          <article class="site-card" id={channel.id} data-testid={`install-channel-${channel.id}`}>
            {#if channel.id === 'mobile'}<Smartphone size={22} />{:else}<Puzzle size={22} />{/if}
            <h3>{channel.title} <small>soon</small></h3>
            <p>{channel.summary}</p>
            <p>{channel.benefit}</p>
            <p>{channel.tradeoff}</p>
            <div class="actions">
              {#if channel.id === 'mobile'}
                <button type="button" class="site-quiet" onclick={() => { qrModalOpen = true; }}><QrCode size={16} /> Web wallet by QR code</button>
              {/if}
              <a class="site-link" href={GITHUB_RELEASES_URL} target="_blank" rel="noreferrer">Older builds on GitHub</a>
            </div>
          </article>
        {/each}
        <article class="site-card" data-testid="install-sovereign-ops">
          <KeyRound size={22} />
          <h3>Offline keys and watchtower {#if !release.launcher}<small>soon</small>{/if}</h3>
          <p>Create your keys in the console, outside the browser, or run a watchtower on a server you maintain.</p>
          {#if release.launcher}<code>{deriveCommand(release.launcher.url)}</code>{/if}
          <p>A connected, funded watchtower can respond to disputes while your wallet is offline.</p>
          <p>You look after the server and check the release checksums.</p>
          <div class="actions">
            <a class="site-quiet" href="/releases">Verify checksums</a>
          </div>
        </article>
      </div>
    </section>

    <SecurityTradeoffs />
  </main>
  <SiteFooter />
</div>

<QrInstallModal open={qrModalOpen} onClose={() => { qrModalOpen = false; }} />

<style>
  section {
    padding-top: clamp(28px, 4.5vw, 60px);
  }

  section + section {
    padding-top: clamp(64px, 7vw, 104px);
  }

  .lede {
    margin: 14px 0 32px;
    color: var(--ink-2);
    font-size: 17px;
  }

  h2 {
    margin-bottom: 28px;
  }

  .more {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 16px;
  }

  article {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 24px;
    scroll-margin-top: 84px;
  }

  h3 {
    margin-top: 6px;
  }

  small {
    margin-left: 4px;
    color: var(--ink-3);
    font-size: 14px;
    font-weight: 400;
  }

  article p {
    color: var(--ink-2);
    font-size: 15px;
  }

  article code {
    padding: 12px;
    border-radius: 10px;
    background: var(--well);
    font-size: 14px;
    overflow-wrap: anywhere;
    user-select: all;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px 16px;
    margin-top: auto;
    padding-top: 10px;
    font-size: 15px;
  }

  .actions .site-link {
    color: var(--ink-2);
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  @media (max-width: 900px) {
    .more {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
