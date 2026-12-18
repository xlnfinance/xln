<script lang="ts">
  import DeltaVisualizer from '#lib/components/Tools/DeltaVisualizer.svelte';

  let showDelta = $state(false);
  let opener = $state<HTMLButtonElement>();
  function closeDelta() {
    showDelta = false;
    opener?.focus();
  }

  const groups = [
    { id: 'network', title: 'Network', links: [
      ['/status', 'Network status', 'Check hub availability and chain sync.'],
      ['/health', 'Network health', 'Inspect runtime details and operator diagnostics.'],
      ['/market-cap', 'Market cap', 'Explore the network valuation model.'],
    ] },
    { id: 'testing', title: 'Testing & review', links: [
      ['/qa', 'QA recordings', 'Review swap timelines, failures and local test videos.'],
      ['/qa/quorum', 'Review history', 'Read the decisions behind code reviews.'],
      ['/releases', 'Releases', 'Browse changes by version.'],
    ] },
    { id: 'explore', title: 'Explore', links: [
      ['/app', 'Svelte wallet', 'Open the alternative wallet interface.'],
      ['/rcpan', 'RCPAN', 'Explore how bilateral accounts settle.'],
      ['/stack', 'Contract stack', 'Read every contract function and predict its gas.'],
    ] },
  ] as const;
</script>

<svelte:head><title>Tools · XLN</title></svelte:head>
<svelte:window onkeydown={event => { if (showDelta && event.key === 'Escape') closeDelta(); }} />

<div class="tools">
  <div class="directory">
    <header>
      <p>XLN / DIRECTORY</p>
      <h1>Tools</h1>
    </header>
    {#each groups as group}
      <section id={group.id}>
        <h2>{group.title}</h2>
        <div class="links">
          {#each group.links as [url, title, description]}
            <a href={url} data-testid={url === '/app' ? 'topbar-wallet-svelte' : undefined}>
              <span><strong>{title}</strong><small>{description}</small></span>
              <span aria-hidden="true">↗</span>
            </a>
          {/each}
          {#if group.id === 'explore'}
            <button type="button" bind:this={opener} onclick={() => { showDelta = true; }}>
              <span><strong>deriveDelta</strong><small>Calculate available balance and credit from either side.</small></span>
              <span aria-hidden="true">+</span>
            </button>
          {/if}
        </div>
      </section>
    {/each}
  </div>
</div>
{#if showDelta}
  <DeltaVisualizer onClose={closeDelta} />
{/if}

<style>
  .tools { color:#f4f3ef; background:#0d0e11; min-height:calc(100vh - 56px); font:16px/1.45 system-ui,sans-serif; }
  .directory { max-width:1070px; padding:clamp(24px,5vw,64px) 22px 72px; margin:auto; }
  header p { color:#e8be78; font-size:11px; font-weight:650; letter-spacing:.16em; margin:0; }
  h1 { margin:6px 0 32px; font-size:clamp(38px,5vw,62px); line-height:1.1; letter-spacing:-.045em; }
  h2 { font-size:20px; letter-spacing:-.025em; margin:0 0 14px; }
  section { border-top:1px solid #323338; display:grid; grid-template-columns:29% 1fr; padding:20px 0; }
  a, button {
    border:0; border-radius:8px; padding:10px 14px; display:flex; width:100%; box-sizing:border-box;
    align-items:center; justify-content:space-between; gap:16px; color:inherit; text-decoration:none;
    cursor:pointer; font:inherit; background:transparent; text-align:left;
  }
  a:hover, button:hover, a:focus-visible, button:focus-visible { background:#202127; outline-color:#e8be78; }
  strong { font-weight:575; }
  small { display:block; font-size:14px; color:#a9abb5; margin-top:2px; }
  span[aria-hidden] { color:#e8be78; font-size:21px; }
  @media (max-width:680px) {
    section { grid-template-columns:1fr; }
    .links { margin-inline:-10px; }
    a, button { padding-inline:10px; }
  }
</style>
