<script lang="ts">
  import { onMount } from 'svelte';
  import './landing-page.css';
  import BalanceColours from '#lib/install/BalanceColours.svelte';
  import FirstPayment from '#lib/install/FirstPayment.svelte';
  import GoodToKnow from '#lib/install/GoodToKnow.svelte';
  import { openWallet } from '#lib/install/open-wallet.ts';
  import { servesOnlyTestnets } from '#lib/install/site-network.ts';
  import AccountBar from '../account/AccountBar.svelte';
  import ComparisonTable from '../comparison/ComparisonTable.svelte';
  import { FORCED_EXIT_GAS } from '../comparison/comparison.ts';
  import { ECONOMY, UNPROTECTED } from '../account/economy.ts';
  import Entries from '../account/Entries.svelte';
  import StepDrawing from '../account/StepDrawing.svelte';
  import DisputeScene from '../dispute/DisputeScene.svelte';
  import Formulas from './Formulas.svelte';
  import Machines from './Machines.svelte';
  import SiteFooter from '../SiteFooter.svelte';
  import SiteHeader from '../SiteHeader.svelte';
  import type { SiteTheme } from '../theme.ts';
  import WalletShot from './WalletShot.svelte';
  import { DOORS, LOAD, STEPS } from './story.ts';

  let theme = $state<SiteTheme>('light');
  /** Null until the server has named its networks. */
  let testnet = $state<boolean | null>(null);

  onMount(() => {
    void servesOnlyTestnets().then(answer => { testnet = answer; });
  });
</script>

<div class="site front landing" lang="en">
  <SiteHeader bind:theme />

  <main id="content">
    <section class="hero site-wide" aria-labelledby="title">
      <div class="hero-words">
        <h1 id="title">Co-signed accounts with locked collateral and unilateral exit</h1>
        <div>
          <p>Run payments, swaps, and credit lines off-chain with a hub. Both sides sign every balance update, smart-contract collateral on Ethereum or TRON pays out even if the hub disappears, and any unsecured credit above collateral stays explicit.</p>
          <div class="hero-actions">
            <a class="site-button" href="/install">Join xln</a>
            <button type="button" class="site-quiet" data-testid="landing-open-react" aria-describedby={testnet ? 'testnet-start first-steps' : 'first-steps'} onclick={openWallet}>{testnet ? 'Open test wallet' : 'Open wallet'}</button>
          </div>
          {#if testnet !== false}<p class="hero-note" class:unknown={testnet === null} id="testnet-start">Public testnet preview. Test funds have no real value.</p>{/if}
        </div>
      </div>
      <WalletShot {theme} />
    </section>

    <section class="block site-wide world" aria-labelledby="world-title">
      <div>
        <h2 id="world-title">Every balance is signed.<br />Locked collateral backs the rest.</h2>
        <p>Banks, brokers, and exchanges settle internally between accounts, which makes payments fast—but the balance lives only in their database. You hold a statement and a legal claim.</p>
        <p>xln uses the same bilateral account model with cryptographic proofs. When a hub locks collateral in a smart contract for your account, you can withdraw up to that amount without permission. Anything above it is an explicit credit line you choose to allow (or cap at zero).</p>
        <p class="close">Proof for every balance. <span>No silent lending.</span></p>
      </div>
      <div class="proof">
        <Entries />
        <ul>
          {#each ECONOMY as entry}
            <li><b>{entry.kind}</b><strong>${entry.trillions} trillion</strong><span>{entry.text}</span><small>{entry.note} <a href={entry.url} target="_blank" rel="noopener noreferrer">{entry.source}</a></small></li>
          {/each}
        </ul>
      </div>
    </section>

    <Machines />

    <section class="block site-wide" aria-labelledby="steps-title">
      <h2 id="steps-title">What makes an account provable</h2>
      <ol class="steps">
        {#each STEPS as step}
          <li>
            <AccountBar {...step.bar} label={step.label} />
            <StepDrawing step={step.name} own={'own' in step.bar ? step.bar.own : 0} />
            <small>{step.caption}</small>
            <h3>{step.name}</h3>
            <p>{step.text}</p>
          </li>
        {/each}
      </ol>
      <div class="notes">
        <p>Settlement chains (Ethereum, TRON, and other EVM or TRON-compatible networks) stay underneath to hold locked collateral and settle disputes. Everyday payments stay strictly between you and your counterparties.</p>
        <p>Why signed conditions matter: {UNPROTECTED.text} <a href={UNPROTECTED.url} target="_blank" rel="noopener noreferrer">{UNPROTECTED.source}</a></p>
      </div>
    </section>

    <DisputeScene />

    <BalanceColours />

    <dl class="block site-wide facts">
      <div><dt>Parallel payment capacity</dt><dd>Payments update only the accounts on the route, with no global block ceiling. Deposits, rebalances, and forced exits ({FORCED_EXIT_GAS}) still settle on-chain.</dd></div>
      <div><dt>48-hour challenge exit up to collateral</dt><dd>State updates are ordered by nonce. If a hub goes silent or posts an older state, you (or a watchtower) have 48 hours to submit your newer co-signed state on-chain. Your account's locked collateral pays out first, then any unallocated hub reserves in the contract (first-to-settle); any shortfall stays an uncollateralized claim.</dd></div>
    </dl>

    <section class="block site-wide" id="compare" aria-labelledby="compare-title">
      <h2 id="compare-title">How it compares on speed, custody, and failure</h2>
      <p class="lede">The same engineering questions put to each design. Ethereum, TRON, and other settlement chains hold xln collateral and enforce disputes; xln runs on testnets today.</p>
      <ComparisonTable measured={[{ title: LOAD.rate, text: LOAD.conditions }]} />
    </section>

    <FirstPayment {testnet} />
    <GoodToKnow {testnet}><Formulas /></GoodToKnow>

    <section class="block site-wide" aria-labelledby="doors-title">
      <h2 id="doors-title">Start here</h2>
      <nav class="doors" aria-label="Start here">
        {#each DOORS as door}<a href={door.href}><strong>{door.name}</strong><span>{door.text}</span></a>{/each}
      </nav>
    </section>
  </main>

  <SiteFooter />
</div>
