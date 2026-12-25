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
  import { AGE, ECONOMY, UNPROTECTED } from '../account/economy.ts';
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
        <h1 id="title">A financial operating system for civilization</h1>
        <div>
          <p>xln makes accounts provable. The world already keeps its value in accounts at banks, brokers, exchanges and companies. In xln both sides sign every balance, collateral can stand behind it, and a contract enforces it.</p>
          <div class="hero-actions">
            <a class="site-button" href="/install">Join xln</a>
            <button type="button" class="site-quiet" data-testid="landing-open-react" aria-describedby={testnet ? 'testnet-start first-steps' : 'first-steps'} onclick={openWallet}>{testnet ? 'Open test wallet' : 'Open wallet'}</button>
          </div>
          {#if testnet !== false}<p class="hero-note" class:unknown={testnet === null} id="testnet-start">Testnet. Test funds have no real value.</p>{/if}
        </div>
      </div>
      <WalletShot {theme} />
    </section>

    <section class="block site-wide world" aria-labelledby="world-title">
      <div>
        <h2 id="world-title">The world already runs on accounts.<br />Now they can be proven.</h2>
        <p>Banks, brokers and exchanges are networks of accounts. A balance changes when two parties agree, and nobody else has to. That is why it is fast, and why it has lasted <a href={AGE.url} target="_blank" rel="noopener noreferrer">about 5,000 years</a>.</p>
        <p>What is missing is proof. The balance is usually the provider’s record alone. You hold a statement and a legal claim.</p>
        <p class="close">xln does not replace this. <span>It signs it.</span></p>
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
        <p>Jurisdictions stay underneath and do what they are best at. They hold the collateral and act as the court. Everyday changes stay between the two sides.</p>
        <p>Why clauses matter: {UNPROTECTED.text} <a href={UNPROTECTED.url} target="_blank" rel="noopener noreferrer">{UNPROTECTED.source}</a></p>
      </div>
    </section>

    <DisputeScene />

    <BalanceColours />

    <dl class="block site-wide facts">
      <div><dt>No global limit</dt><dd>Accounts work in parallel. A chain is needed only to fund them, to rebalance and to settle a dispute. Each hub has a limit of its own.</dd></div>
      <div><dt>Exit without consent</dt><dd>Your last signed state is enough. The contract pays out the collateral, then what the hub has free, and records the rest as a debt.</dd></div>
    </dl>

    <section class="block site-wide" id="compare" aria-labelledby="compare-title">
      <h2 id="compare-title">The reach of a bank, the exit of a jurisdiction</h2>
      <p class="lede">The same questions, put to each design. Ethereum, TRON and other chains also work for xln: they are the jurisdictions that hold its collateral.</p>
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
