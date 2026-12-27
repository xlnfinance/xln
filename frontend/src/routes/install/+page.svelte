<script lang="ts">
  import { onMount } from 'svelte';
  import { Download, Puzzle, QrCode, Smartphone } from 'lucide-svelte';
  import SiteFooter from '#lib/components/Landing/SiteFooter.svelte';
  import SiteHeader from '#lib/components/Landing/SiteHeader.svelte';
  import type { SiteTheme } from '#lib/components/Landing/theme.ts';
  import WalletShot from '#lib/components/Landing/page/WalletShot.svelte';
  import BalanceColours from '#lib/install/BalanceColours.svelte';
  import FirstPayment from '#lib/install/FirstPayment.svelte';
  import GoodToKnow from '#lib/install/GoodToKnow.svelte';
  import InstallOptions from '#lib/install/InstallOptions.svelte';
  import { GITHUB_RELEASES_URL, MORE_CHANNELS } from '#lib/install/platforms.ts';
  import { openWallet } from '#lib/install/open-wallet.ts';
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
      <WalletShot {theme} />
    </section>

    <FirstPayment {testnet} />
    <BalanceColours />
    <GoodToKnow {testnet} />

    <section class="site-wide" aria-labelledby="more-title">
      <h2 id="more-title">Phone, extension and your own servers</h2>
      <div class="more">
        <div class="channels">
          {#each MORE_CHANNELS as channel}
            <article class="site-card" id={channel.id} data-testid={`install-channel-${channel.id}`}>
              {#if channel.id === 'mobile'}<Smartphone size={22} />{:else}<Puzzle size={22} />{/if}
              <h3>
                {channel.title}
                {#if channel.id === 'mobile' && !release.android}<small>soon</small>{/if}
                {#if channel.id === 'extension' && !release.chrome}<small>soon</small>{/if}
              </h3>
              <p>{channel.summary}</p>
              <p>{channel.benefit}</p>
              <p>{channel.tradeoff}</p>
              {#if channel.id === 'extension' && release.chrome}
                <div class="download-box">
                  <a class="site-button" href={release.chrome.url} download data-testid="chrome-download">
                    <Download size={16} /> Download Chrome extension ({Math.round(release.chrome.bytes / 1e6)} MB)
                  </a>
                  <details>
                    <summary>How to load in Chrome or Brave</summary>
                    <ol>
                      <li>Unpack the downloaded zip file.</li>
                      <li>Open <code>chrome://extensions</code> and enable <strong>Developer mode</strong>.</li>
                      <li>Click <strong>Load unpacked</strong> and choose the unpacked folder.</li>
                    </ol>
                    <p>SHA-256 <code class="sum">{release.chrome.sha256}</code></p>
                  </details>
                </div>
              {/if}
              {#if channel.id === 'mobile' && release.android}
                <div class="download-box">
                  <a class="site-button" href={release.android.url} download data-testid="android-download">
                    <Download size={16} /> Download Android APK ({Math.round(release.android.bytes / 1e6)} MB)
                  </a>
                  <details>
                    <summary>Testnet APK checksum and install note</summary>
                    <p>Debug-signed testnet APK for manual Android install. Verify SHA-256 below. Save your backup before replacing an older testnet APK (debug keys differ per build). Store releases come later.</p>
                    <p>SHA-256 <code class="sum">{release.android.sha256}</code></p>
                  </details>
                </div>
              {/if}
              <div class="actions">
                {#if channel.id === 'mobile'}
                  <button type="button" class="site-quiet" onclick={() => { qrModalOpen = true; }}><QrCode size={16} /> Web wallet by QR code</button>
                {/if}
                <a class="site-link" href={GITHUB_RELEASES_URL} target="_blank" rel="noreferrer">All builds on GitHub</a>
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

  .download-box {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 10px;
    padding-top: 4px;
  }

  .download-box details {
    width: 100%;
    font-size: 14px;
    color: var(--ink-2);
  }

  .download-box summary {
    cursor: pointer;
    color: var(--ink);
    font-weight: 550;
  }

  .download-box ol {
    display: grid;
    gap: 6px;
    margin: 8px 0;
    padding-left: 18px;
  }

  .download-box .sum {
    font-size: 12px;
    overflow-wrap: anywhere;
    user-select: all;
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
  }
</style>
