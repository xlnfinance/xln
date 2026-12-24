<script lang="ts">
  import './landing-page.css';
  import AccountBar from './AccountBar.svelte';
  import AccountField from './AccountField.svelte';
  import ComparisonTable from './ComparisonTable.svelte';
  import { AGE, ECONOMY, UNPROTECTED } from './economy.ts';
  import Entries from './Entries.svelte';
  import Formulas from './Formulas.svelte';
  import SiteFooter from './SiteFooter.svelte';
  import SiteHeader from './SiteHeader.svelte';
  import Term from './Term.svelte';
  import type { SiteTheme } from './theme.ts';
  import WalletShot from './WalletShot.svelte';
  import { DOORS, LOAD, STEPS } from './story.ts';

  let theme = $state<SiteTheme>('light');
</script>

<div class="site front" lang="en">
  <SiteHeader bind:theme />

  <main id="content">
    <section class="hero" aria-labelledby="title">
      <div class="site-wide">
        <h1 id="title">A financial operating system for civilization</h1>
        <div class="lead">
          <p>Money already lives in accounts between two parties, and xln is an open protocol in which both of them sign the balance. Payments run in parallel, Account by Account, so there is no global limit. The exit is guaranteed by a contract, up to the collateral it holds.</p>
          <div class="actions">
            <a class="site-button" href="/install">Join xln</a>
            <a class="site-quiet" href="/docs">Read the protocol</a>
          </div>
        </div>
      </div>
      <figure>
        <AccountField />
        <figcaption class="site-wide">Every bar is an Account, and none waits for another. <Term of="collateralized" /> <Term of="unsecured" /> <span><b class="owe"></b>Owed</span></figcaption>
      </figure>
      <div class="site-wide wallet"><WalletShot {theme} /></div>
      <dl class="facts site-wide">
        <div><dt>No global limit</dt><dd>Accounts work in parallel. A chain is needed only to fund them, to rebalance and to settle a dispute. Each hub has a limit of its own.</dd></div>
        <div><dt>{LOAD.rate}</dt><dd>{LOAD.conditions}</dd></div>
        <div><dt>Exit without consent</dt><dd>Your last signed state is enough. The contract pays out what the collateral covers and records the rest as a debt.</dd></div>
      </dl>
    </section>

    <section class="block site-wide world" aria-labelledby="world-title">
      <div>
        <h2 id="world-title">The world already runs on accounts</h2>
        <p>Banks, brokers and exchanges are networks of accounts. Inside each of them a change needs two parties and nobody else, which keeps it fast. People have kept written accounts for <a href={AGE.url} target="_blank" rel="noopener noreferrer">about 5,000 years</a>.</p>
        <p>One thing is missing. Your balance is usually only your provider’s record. You hold a statement and a legal claim, and enforcing it takes a regulator or a court.</p>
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

    <section class="block site-wide" aria-labelledby="steps-title">
      <h2 id="steps-title">Keep the account. Add three things.</h2>
      <ol class="steps">
        {#each STEPS as step}
          <li>
            <AccountBar {...step.bar} label={step.label} />
            <small>{step.caption}</small>
            <h3>{step.name}</h3>
            <p>{step.text}</p>
          </li>
        {/each}
      </ol>
      <div class="notes">
        <p>Blockchains stay underneath and do what they are best at. They hold the collateral and act as the court. Everyday changes stay between the two sides.</p>
        <p>Why clauses matter: {UNPROTECTED.text} <a href={UNPROTECTED.url} target="_blank" rel="noopener noreferrer">{UNPROTECTED.source}</a></p>
      </div>
      <Formulas />
    </section>

    <section class="block site-wide" id="compare" aria-labelledby="compare-title">
      <h2 id="compare-title">The reach of a bank, the exit of a blockchain</h2>
      <p class="lede">The same questions, put to each design. Ethereum, TRON and other chains also work for xln: they are the jurisdictions that hold its collateral.</p>
      <ComparisonTable />
    </section>

    <section class="block site-wide" aria-labelledby="doors-title">
      <h2 id="doors-title">Start here</h2>
      <nav class="doors" aria-label="Start here">
        {#each DOORS as door}<a href={door.href}><strong>{door.name}</strong><span>{door.text}</span></a>{/each}
      </nav>
    </section>
  </main>

  <SiteFooter />
</div>
