<script lang="ts">
  import { formatGas, gasOf, sourceUrl, stackData, type StackUnit } from '#lib/stack/stack-data.ts';

  interface Props {
    onShowFunctions: (unit: string) => void;
  }
  let { onShowFunctions }: Props = $props();

  const limit = stackData.bytecodeLimitBytes;
  const measuredCount = (unit: StackUnit): number => unit.functions.filter(fn => gasOf(unit, fn)).length;
</script>

<ol class="unit-grid">
  {#each stackData.units as unit (unit.name)}
    {@const deployGas = stackData.measured.deployGas[unit.name]}
    <li class="unit-card" data-testid="stack-unit-{unit.name}">
      <header>
        <span class="unit-order" title="Position in the deployment sequence">{unit.deployOrder + 1}</span>
        <h3>{unit.name}</h3>
        <span class="tag">{unit.kind}</span>
        {#if unit.role === 'test-token'}<span class="tag quiet">testnet only</span>{/if}
      </header>
      <p class="unit-summary" class:missing={!unit.summary}>
        {unit.summary ?? 'The source has no NatSpec notice for this contract.'}
      </p>
      <div class="size">
        <div class="size-line">
          <span>Runtime bytecode</span>
          <b>{unit.bytecodeBytes.toLocaleString('en-US')} bytes</b>
        </div>
        <div
          class="size-bar"
          class:tight={unit.bytecodeLimitPercent >= 95}
          role="img"
          aria-label="{unit.bytecodeLimitPercent}% of the {limit.toLocaleString('en-US')}-byte limit"
        >
          <span style:width="{Math.min(unit.bytecodeLimitPercent, 100)}%"></span>
        </div>
        <small>{unit.bytecodeLimitPercent}% of the {limit.toLocaleString('en-US')}-byte limit</small>
      </div>
      <dl>
        <div><dt>Deploy gas</dt><dd>{deployGas === undefined ? 'not measured' : formatGas(deployGas)}</dd></div>
        <div><dt>External functions</dt><dd>{unit.functions.length} · {measuredCount(unit)} measured</dd></div>
        {#if unit.linkedLibraries.length}
          <div><dt>Links</dt><dd>{unit.linkedLibraries.join(', ')}</dd></div>
        {/if}
      </dl>
      <footer>
        <a href={sourceUrl(unit.sourcePath, unit.line)} target="_blank" rel="noreferrer">Source ↗</a>
        <button type="button" onclick={() => onShowFunctions(unit.name)}>Functions</button>
      </footer>
    </li>
  {/each}
</ol>
