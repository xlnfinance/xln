<script lang="ts">
  import { onMount } from 'svelte';
  import { settingsOperations } from '#lib/stores/settingsStore.ts';
  import { batchGas } from '#lib/stack/gas-builder.ts';
  import { formatGas, gasOf, sourceUrl, stackData } from '#lib/stack/stack-data.ts';
  import StackBuilder from './StackBuilder.svelte';
  import StackFunctions from './StackFunctions.svelte';
  import StackMap from './StackMap.svelte';
  import './stack.css';

  let unitFilter = $state('all');

  // The hero counts the production stack; the testnet token is listed below but is not part of it.
  const stackUnits = stackData.units.filter(unit => unit.role === 'stack');
  const functionCount = stackUnits.reduce((count, unit) => count + unit.functions.length, 0);
  const measuredCount = stackUnits.reduce((count, unit) => count + unit.functions.filter(fn => gasOf(unit, fn)).length, 0);
  const schedule = stackData.compiler.evmVersion.replace(/^./, first => first.toUpperCase());
  const stackDeployGas = stackUnits.reduce((total, unit) => total + (stackData.measured.deployGas[unit.name] ?? 0), 0);
  const commitUrl = `https://github.com/${stackData.repository}/tree/${stackData.sourceCommit}/jurisdictions/solidity`;
  const { compiler, measured, model } = stackData;

  const predict = (counts: Record<string, number>): number => batchGas(counts, measured.model, model.oneTime);
  const tokenCounts = [1, 2, 4, 8, 16, 32];
  const settlementVsDispute = tokenCounts.map(tokens => {
    const coopExisting = predict({ signers: 1, settlements: 1, settlementExistingDiffs: tokens });
    const coopNew = predict({ signers: 1, settlements: 1, settlementNewDiffs: tokens });
    const disputeStart = predict({ signers: 1, disputeStarts: 1, disputeStartTokens: tokens });
    const disputeFinalize = predict({ signers: 1, disputeFinalizations: 1, disputeFinalizationTokens: tokens });
    const disputeTotal = disputeStart + disputeFinalize;
    return { tokens, coopExisting, coopNew, disputeStart, disputeFinalize, disputeTotal, ratio: disputeTotal / coopExisting };
  });
  const watchtowerFn = stackUnits
    .flatMap(unit => unit.functions.map(fn => ({ unit, fn })))
    .find(({ unit, fn }) => unit.name === 'Depository' && fn.name === 'watchtowerCounterDispute');
  const watchtowerGas = watchtowerFn ? gasOf(watchtowerFn.unit, watchtowerFn.fn) : undefined;
  const singleActionRows = [
    { action: 'Deposit (external → reserve)', gas: predict({ signers: 1, deposits: 1 }), note: '1 tx, instant' },
    { action: 'Reserve → Reserve (new)', gas: predict({ signers: 1, r2rNew: 1 }), note: '1 tx, instant' },
    { action: 'Reserve → Reserve (existing)', gas: predict({ signers: 1, r2rExisting: 1 }), note: '1 tx, instant' },
    { action: 'Reserve → Collateral (new pair)', gas: predict({ signers: 1, r2cEntries: 1, r2cNewPairs: 1 }), note: '1 tx, instant' },
    { action: 'Reserve → Collateral (existing pair)', gas: predict({ signers: 1, r2cEntries: 1, r2cExistingPairs: 1 }), note: '1 tx, instant' },
    { action: 'Collateral → Reserve', gas: predict({ signers: 1, c2r: 1 }), note: '1 tx, instant' },
    { action: 'Withdraw (reserve → external)', gas: predict({ signers: 1, withdrawals: 1 }), note: '1 tx, instant' },
    { action: 'Watchtower counter-dispute (median)', gas: watchtowerGas?.median ?? null, note: 'Measured Forge call frame' },
  ];

  function showFunctions(unit: string): void {
    unitFilter = unit;
    document.getElementById('stack-functions')?.scrollIntoView({ block: 'start' });
  }

  onMount(() => {
    settingsOperations.initialize();
  });
</script>

<div class="stack-page">
  <header class="stack-hero">
    <p class="eyebrow">xln / contract stack</p>
    <h1>Every contract, every function, what it costs.</h1>
    <p class="lede">
      The on-chain half of xln is {stackUnits.length} deployed units. This page lists their {functionCount} external functions
      with gas measured by the repository's own Foundry suite, and predicts the gas of a batch before you sign it.
    </p>
    <dl class="hero-facts">
      <div><dt>Deployed units</dt><dd>{stackUnits.length}</dd></div>
      <div><dt>External functions</dt><dd>{functionCount}</dd></div>
      <div><dt>With measured gas</dt><dd>{measuredCount}</dd></div>
      <div><dt>Gas to deploy the stack</dt><dd>{stackDeployGas.toLocaleString('en-US')}</dd></div>
    </dl>
    <p class="provenance" data-testid="stack-provenance">
      All gas figures are Ethereum measurements on the {schedule} schedule ({measured.chain}; solc {compiler.solc},
      optimizer runs {compiler.optimizerRuns}, via-IR; forge {measured.toolchain.forge}). They are receipt gas: the 21,000 base,
      calldata, cold storage and refunds included. Generated from commit
      <a href={commitUrl} target="_blank" rel="noreferrer"><code>{stackData.sourceCommit.slice(0, 9)}</code></a>.
    </p>
  </header>

  <section class="stack-section" aria-labelledby="stack-map-title">
    <div class="section-head">
      <p class="eyebrow">Map</p>
      <h2 id="stack-map-title">The stack, in deployment order</h2>
      <p>Libraries are deployed first and linked into the contract that calls them; their code runs at that contract's address.</p>
    </div>
    <StackMap onShowFunctions={showFunctions} />
    <details class="sources">
      <summary>All {stackData.sources.length} Solidity sources behind these units</summary>
      <ul>
        {#each stackData.sources as source (source.path)}
          <li>
            <a href={sourceUrl(source.path, 1)} target="_blank" rel="noreferrer">{source.path.replace('jurisdictions/solidity/', '')}</a>
            <span>{source.lines.toLocaleString('en-US')} lines</span>
            <span class="declarations">
              {#each source.declarations as declaration (declaration.name)}
                <span class="tag quiet">{declaration.kind} {declaration.name}</span>
              {:else}
                <span class="tag quiet">types only</span>
              {/each}
            </span>
          </li>
        {/each}
      </ul>
      <p>Plus {stackData.externalSourceCount} OpenZeppelin files they import.</p>
    </details>
  </section>

  <section class="stack-section" id="stack-functions" aria-labelledby="stack-functions-title">
    <div class="section-head">
      <p class="eyebrow">Interfaces</p>
      <h2 id="stack-functions-title">Functions and measured gas</h2>
      <p>
        Gas is the minimum, median and maximum over every call the Foundry suite makes to the function, reverting calls included
        (<code>{measured.gasReport.command}</code>). A function no test calls directly says <em>not measured</em>: linked libraries
        run inside their caller's transaction and are never measured on their own. The authority column is read from the source:
        a <code>msg.sender</code> comparison or a Hanko signature check reachable from the function. A dash means neither was found.
      </p>
    </div>
    <StackFunctions bind:unitFilter />
  </section>

  <section class="stack-section" id="stack-comparison" aria-labelledby="stack-comparison-title">
    <div class="section-head">
      <p class="eyebrow">Cost comparison</p>
      <h2 id="stack-comparison-title">Cooperative settlement vs unilateral dispute</h2>
      <p>
        All values are computed live from the measured Foundry gas model above (1 EOA signer, no external clauses).
        Cooperative settlement closes in 1 instant transaction. Unilateral exit requires 2 transactions plus dispute timeout <em>T</em>.
        At 16–32 tokens per account, dispute finalization crosses below cooperative settlement because cooperative diffs update
        three storage slots per token (left reserve, right reserve, collateral) rather than one net side.
      </p>
    </div>
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Tokens</th>
            <th scope="col" class="num">Settlement (existing)</th>
            <th scope="col" class="num">Settlement (new)</th>
            <th scope="col" class="num">Dispute start</th>
            <th scope="col" class="num">Dispute finalize</th>
            <th scope="col" class="num">Dispute total</th>
            <th scope="col" class="num">Dispute / Settlement</th>
          </tr>
        </thead>
        <tbody>
          {#each settlementVsDispute as row (row.tokens)}
            <tr>
              <th scope="row">{row.tokens}</th>
              <td class="num strong">{formatGas(row.coopExisting)}</td>
              <td class="num">{formatGas(row.coopNew)}</td>
              <td class="num">{formatGas(row.disputeStart)}</td>
              <td class="num">{formatGas(row.disputeFinalize)}</td>
              <td class="num strong">{formatGas(row.disputeTotal)}</td>
              <td class="num">{row.ratio.toFixed(2)}×</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Single action (1 EOA signer)</th>
            <th scope="col" class="num">Gas</th>
            <th scope="col">Notes</th>
          </tr>
        </thead>
        <tbody>
          {#each singleActionRows as row (row.action)}
            <tr>
              <th scope="row">{row.action}</th>
              <td class="num strong">{row.gas === null ? '—' : formatGas(row.gas)}</td>
              <td>{row.note}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </section>

  <section class="stack-section" id="stack-builder" aria-labelledby="stack-builder-title">
    <div class="section-head">
      <p class="eyebrow">Builder</p>
      <h2 id="stack-builder-title">Predict the gas of a transaction</h2>
      <p>
        <code>{model.unit}.{model.functionName}</code> is the one entry point for deposits, transfers between reserves, settlements and disputes. Everyday payments stay off the chain. Its cost
        depends on what the batch holds. The prediction is a base plus a measured cost per item; other functions use their measured median.
      </p>
    </div>
    <StackBuilder />
    <details class="sources">
      <summary>What the batch model assumes, and its coefficients</summary>
      <ul class="plain">
        {#each model.assumptions as assumption (assumption)}<li>{assumption}</li>{/each}
        <li>Not modelled: {model.notModelled.join('; ')}.</li>
      </ul>
      <div class="table-scroll">
        <table>
          <thead><tr><th scope="col">Term</th><th scope="col" class="num">Gas</th><th scope="col" class="num">Measured counts</th></tr></thead>
          <tbody>
            <tr><th scope="row">Base: an empty batch before its signers</th><td class="num">{measured.model.base.toLocaleString('en-US')}</td><td class="num">—</td></tr>
            {#each model.params as param (param.key)}
              {@const range = measured.model.measuredRange[param.key]}
              <tr>
                <th scope="row">{param.label}, each</th>
                <td class="num">{(measured.model.perItem[param.key] ?? 0).toLocaleString('en-US')}</td>
                <td class="num">{range ? `${range.min}–${range.max}` : '—'}</td>
              </tr>
            {/each}
            {#each model.oneTime as group (group.key)}
              <tr>
                <th scope="row">{group.label}, once per batch</th>
                <td class="num">{(measured.model.oneTime[group.key] ?? 0).toLocaleString('en-US')}</td>
                <td class="num">—</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </details>
    <details class="sources">
      <summary>Chain caps used above</summary>
      <ul>
        {#each stackData.chains as chain (chain.key)}
          <li>
            <span>{chain.name}</span>
            <span>
              {#if chain.gasCap}{chain.gasCap.toLocaleString('en-US')} gas per {chain.capKind}{:else}no gas cap listed{/if}
              {#if !chain.ethereumSchedule} · not measured on this chain{/if}
            </span>
            {#if chain.sourceUrl}<a href={chain.sourceUrl} target="_blank" rel="noreferrer">source ↗</a>{/if}
          </li>
        {/each}
      </ul>
    </details>
  </section>
</div>
