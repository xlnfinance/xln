<script lang="ts">
  import { formatGas, gasOf, isWrite, sourceUrl, stackData, type StackFunction, type StackUnit } from '#lib/stack/stack-data.ts';

  interface Props {
    unitFilter: string;
  }
  let { unitFilter = $bindable() }: Props = $props();

  type Mutability = 'all' | 'write' | 'view' | 'pure';
  let mutability = $state<Mutability>('all');
  let query = $state('');
  let measuredOnly = $state(false);

  const matchesMutability = (fn: StackFunction, wanted: Mutability): boolean =>
    wanted === 'all' || (wanted === 'write' ? isWrite(fn) : fn.mutability === wanted);

  const matchesQuery = (fn: StackFunction, needle: string): boolean =>
    needle === '' ||
    [fn.signature, fn.abiSignature, fn.selector, fn.notice ?? '', ...(fn.events ?? []), ...(fn.authority ?? [])]
      .some(text => text.toLowerCase().includes(needle));

  const visible = $derived.by(() => {
    const needle = query.trim().toLowerCase();
    return stackData.units
      .filter(unit => unitFilter === 'all' || unit.name === unitFilter)
      .map(unit => ({
        unit,
        functions: unit.functions.filter(fn =>
          matchesMutability(fn, mutability) && matchesQuery(fn, needle) && (!measuredOnly || gasOf(unit, fn) !== undefined)),
      }))
      .filter(group => group.functions.length > 0);
  });
  const total = $derived(visible.reduce((count, group) => count + group.functions.length, 0));
  const rowId = (unit: StackUnit, fn: StackFunction): string => `${unit.name}.${fn.abiSignature}`;
</script>

<div class="filters" role="search">
  <label>
    <span>Search</span>
    <input type="search" bind:value={query} placeholder="name, selector, event…" data-testid="stack-search" />
  </label>
  <label>
    <span>Contract</span>
    <select bind:value={unitFilter} data-testid="stack-filter-contract">
      <option value="all">All contracts</option>
      {#each stackData.units as unit (unit.name)}<option value={unit.name}>{unit.name}</option>{/each}
    </select>
  </label>
  <label>
    <span>Mutability</span>
    <select bind:value={mutability} data-testid="stack-filter-mutability">
      <option value="all">Any</option>
      <option value="write">State-changing</option>
      <option value="view">view</option>
      <option value="pure">pure</option>
    </select>
  </label>
  <label class="check">
    <input type="checkbox" bind:checked={measuredOnly} />
    <span>Measured only</span>
  </label>
  <p class="filter-count" aria-live="polite" data-testid="stack-function-count">{total} functions</p>
</div>

{#each visible as group (group.unit.name)}
  <section class="function-group" aria-labelledby="functions-{group.unit.name}">
    <h3 id="functions-{group.unit.name}">
      {group.unit.name} <span>{group.unit.kind} · {group.functions.length} shown</span>
    </h3>
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Function</th>
            <th scope="col">Authority check</th>
            <th scope="col" class="num">Min</th>
            <th scope="col" class="num">Median</th>
            <th scope="col" class="num">Max</th>
            <th scope="col" class="num">Calls</th>
          </tr>
        </thead>
        <tbody>
          {#each group.functions as fn (fn.selector)}
            {@const gas = gasOf(group.unit, fn)}
            {@const link = sourceUrl(fn.sourcePath, fn.line)}
            <tr data-testid="stack-function" data-function={rowId(group.unit, fn)}>
              <th scope="row">
                {#if link}
                  <a class="signature" href={link} target="_blank" rel="noreferrer">{fn.signature}</a>
                {:else}
                  <span class="signature">{fn.signature}</span>
                {/if}
                <span class="meta">
                  <code>{fn.selector}</code>
                  <span class="tag" class:write={isWrite(fn)}>{fn.mutability}</span>
                  {#if !link}<span class="tag quiet">inherited · {fn.sourcePath.split('/').pop()}</span>{/if}
                </span>
                {#if fn.notice}<span class="notice">{fn.notice}</span>{/if}
                {#if fn.events}<span class="events">emits {fn.events.join(', ')}</span>{/if}
              </th>
              <td data-label="Authority check">
                {#if fn.authority}
                  {#each fn.authority as label (label)}<span class="tag authority">{label}</span>{/each}
                {:else}
                  <span class="none">—</span>
                {/if}
              </td>
              {#if gas}
                <td class="num" data-label="Min">{formatGas(gas.min)}</td>
                <td class="num strong" data-label="Median" data-testid="stack-function-median">{formatGas(gas.median)}</td>
                <td class="num" data-label="Max">{formatGas(gas.max)}</td>
                <td class="num" data-label="Calls">{formatGas(gas.calls)}</td>
              {:else}
                <td class="num none" colspan="4" data-label="Gas">not measured</td>
              {/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </section>
{:else}
  <p class="empty">No function matches these filters.</p>
{/each}
