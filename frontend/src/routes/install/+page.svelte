<script lang="ts">
  import { onMount } from 'svelte';
  import SiteFooter from '#lib/components/Landing/SiteFooter.svelte';
  import SiteHeader from '#lib/components/Landing/SiteHeader.svelte';
  import type { SiteTheme } from '#lib/components/Landing/theme.ts';
  import { isMacRelease, type MacRelease } from '#lib/install/macos-release.ts';
  import { openWallet } from '#lib/install/open-wallet.ts';
  import QrInstallModal from '#lib/install/QrInstallModal.svelte';
  import { servesOnlyTestnets } from '#lib/install/site-network.ts';
  import { readTestnetRelease, type TestnetRelease } from '#lib/install/testnet-release.ts';
  import InstallVariantA1 from '#lib/install/variants/InstallVariantA1.svelte';
  import InstallVariantB1Neon from '#lib/install/variants/InstallVariantB1Neon.svelte';
  import InstallVariantC1Neon from '#lib/install/variants/InstallVariantC1Neon.svelte';
  import InstallVariantA2Opus from '#lib/install/variants/InstallVariantA2Opus.svelte';
  import InstallVariantB2Opus from '#lib/install/variants/InstallVariantB2Opus.svelte';
  import InstallVariantC2Opus from '#lib/install/variants/InstallVariantC2Opus.svelte';
  import {
    INSTALL_VARIANTS,
    isInstallVariantId,
    type InstallVariantId,
  } from '#lib/install/variants/model.ts';

  const STORAGE_KEY = 'xln-site-variant:/install';

  let activeVariant = $state<InstallVariantId>('A1');
  let mac = $state<MacRelease | null>(null);
  let macLoaded = $state(false);
  let macBytes = $state(0);
  let release = $state<TestnetRelease>({});
  let qrModalOpen = $state(false);
  let theme = $state<SiteTheme>('light');
  let testnet = $state<boolean | null>(null);

  async function readRecord(path: string): Promise<unknown> {
    try {
      const response = await fetch(path, { cache: 'no-store', redirect: 'error' });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  }

  function selectVariant(id: string): void {
    if (!isInstallVariantId(id)) return;
    activeVariant = id;
    try {
      window.localStorage.setItem(STORAGE_KEY, id);
    } catch {
      // Ignore storage access errors in private contexts.
    }
    const url = new URL(window.location.href);
    if (id === 'A1') url.searchParams.delete('v');
    else url.searchParams.set('v', id);
    window.history.replaceState(window.history.state, '', url.toString());
  }

  onMount(() => {
    const queryVariant = new URLSearchParams(window.location.search).get('v');
    if (isInstallVariantId(queryVariant)) {
      activeVariant = queryVariant;
    } else {
      try {
        const saved = window.localStorage.getItem(STORAGE_KEY);
        if (isInstallVariantId(saved)) activeVariant = saved;
      } catch {
        // Ignore storage read errors.
      }
    }

    void servesOnlyTestnets().then(answer => { testnet = answer; });
    void readRecord('/macos-release.json').then(record => {
      macLoaded = true;
      if (!isMacRelease(record)) return;
      mac = record;
      if (record.channel === 'testnet') {
        void fetch(record.url, { method: 'HEAD' })
          .then(answer => {
            if (!answer.ok) return;
            const size = Number(answer.headers.get('content-length') ?? 0);
            if (Number.isFinite(size) && size > 0) macBytes = size;
          })
          .catch(() => {});
      }
    });
    void readRecord('/testnet-release.json').then(record => {
      release = readTestnetRelease(record);
    });
  });

  const sharedProps = $derived({
    mac,
    macLoaded,
    macBytes,
    release,
    theme,
    testnet,
    onOpenWallet: openWallet,
    onOpenQr: () => { qrModalOpen = true; },
  });
</script>

<svelte:head>
  <title>Join xln</title>
  <meta name="description" content="Install the xln testnet from the console or as a desktop application, or open it in the browser. What each way protects, side by side." />
</svelte:head>

<div class="site install" lang="en">
  <SiteHeader bind:theme />
  <main id="content">
    {#if activeVariant === 'A1'}
      <InstallVariantA1 {...sharedProps} />
    {:else if activeVariant === 'B1'}
      <InstallVariantB1Neon {...sharedProps} />
    {:else if activeVariant === 'C1'}
      <InstallVariantC1Neon {...sharedProps} />
    {:else if activeVariant === 'A2'}
      <InstallVariantA2Opus {...sharedProps} />
    {:else if activeVariant === 'B2'}
      <InstallVariantB2Opus {...sharedProps} />
    {:else}
      <InstallVariantC2Opus {...sharedProps} />
    {/if}
  </main>
  <SiteFooter
    variants={INSTALL_VARIANTS}
    {activeVariant}
    pageKey="/install"
    onSelectVariant={selectVariant}
  />
</div>

<QrInstallModal open={qrModalOpen} onClose={() => { qrModalOpen = false; }} />
