<script lang="ts">
  import { onMount } from 'svelte';
  import { Puzzle, QrCode, Smartphone } from 'lucide-svelte';
  import SiteFooter from '#lib/components/Landing/SiteFooter.svelte';
  import SiteHeader from '#lib/components/Landing/SiteHeader.svelte';
  import type { SiteTheme } from '#lib/components/Landing/theme.ts';
  import FirstPayment from '#lib/install/FirstPayment.svelte';
  import InstallOptions from '#lib/install/InstallOptions.svelte';
  import { GITHUB_RELEASES_URL, MORE_CHANNELS } from '#lib/install/platforms.ts';
  import QrInstallModal from '#lib/install/QrInstallModal.svelte';
  import RunItYourself from '#lib/install/RunItYourself.svelte';
  import SecurityTradeoffs from '#lib/install/SecurityTradeoffs.svelte';
  import { servesOnlyTestnets } from '#lib/install/site-network.ts';
  import type { TestnetRelease } from '#lib/install/testnet-release.ts';

  let release = $state<TestnetRelease>({});
  let qrModalOpen = $state(false);
  let theme = $state<SiteTheme>('light');
  let testnet = $state<boolean | null>(null);

  onMount(() => {
    void servesOnlyTestnets().then(answer => { testnet = answer; });
  });

  async function openWallet(): Promise<void> {
    // Loaded with the click: its chunk carries wallet code that this page does not need.
    const { resolveWalletShellUrl, savePreferredWalletShell } = await import('#lib/wallet-shells/registry.ts');
    localStorage.setItem('open', 'true');
    savePreferredWalletShell('react');
    window.location.assign(resolveWalletShellUrl('react', window.location.origin));
  }
</script>

<svelte:head>
  <title>Join xln</title>
  <meta name="description" content="Install the xln testnet from the console or as a desktop application, or open it in the browser. What each way protects, side by side." />
</svelte:head>

<div class="site install" lang="en">
  <SiteHeader bind:theme />
  <main id="content">
    <section class="site-wide">
      <h1>Join xln</h1>
      <p class="lede">Testnet only. Use test funds and a new wallet. <a href="#wallet-guide">Compare convenience and security</a></p>
      <div class="start">
        <button type="button" class="site-quiet" data-testid="landing-open-react" aria-describedby={testnet ? 'testnet-start first-steps' : 'first-steps'} onclick={openWallet}>{testnet ? 'Open test wallet' : 'Open wallet'}</button>
        {#if testnet !== false}<span class:unknown={testnet === null} id="testnet-start">Test funds have no real value.</span>{/if}
      </div>
      <InstallOptions bind:release />
    </section>

    <section class="site-wide" aria-labelledby="look-title">
      <h2 id="look-title">What you get</h2>
      <figure class="shot">
        {#key theme}
          <img
            src="/img/home-{theme}-1200.webp"
            srcset="/img/home-{theme}-1200.webp 1200w, /img/home-{theme}-2400.webp 2400w"
            sizes="(max-width: 640px) 760px, (max-width: 1304px) calc(100vw - 64px), 1240px"
            width="2400"
            height="1468"
            fetchpriority="high"
            alt="Home of the xln wallet with sample data: total balance, Accounts with two hubs, reserve, and bars that show where the money is"
          />
        {/key}
      </figure>
    </section>

    <FirstPayment {testnet} />

    <section class="site-wide" aria-labelledby="more-title">
      <h2 id="more-title">Phone, extension and your own servers</h2>
      <div class="more">
        <div class="channels">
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
        </div>
        <RunItYourself launcherUrl={release.launcher?.url} />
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
    margin: 14px 0 22px;
    color: var(--ink-2);
    font-size: 17px;
  }

  h2 {
    margin-bottom: 28px;
  }

  .start {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    margin: 0 0 32px;
    color: var(--ink-3);
    font-size: 14px;
  }

  .start > button {
    min-height: 46px;
  }

  .start span {
    margin-left: 6px;
  }

  .shot {
    margin: 0;
    overflow: hidden;
    border-radius: 16px;
    /* A hairline and a soft shadow lift the window off a page of the same colour. */
    box-shadow: 0 0 0 1px var(--line), 0 32px 56px -32px rgb(0 0 0 / 0.3);
  }

  .shot img {
    display: block;
    width: 100%;
    height: auto;
  }

  .more {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(0, 3fr);
    align-items: start;
    gap: 16px;
  }

  .channels {
    display: grid;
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

  @media (max-width: 640px) {
    .start > button {
      flex: 1 1 100%;
    }

    /* A whole desktop window is unreadable here: show its left part at a legible size, to the edge of the screen. */
    .shot {
      margin-right: -20px;
      border-radius: 14px 0 0 14px;
    }

    .shot img {
      width: 760px;
      max-width: none;
    }
  }
</style>
