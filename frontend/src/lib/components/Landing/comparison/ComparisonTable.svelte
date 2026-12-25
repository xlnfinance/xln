<script lang="ts">
  import { COSTS, darkGreen, GROUPS, ROW_COUNT, SOURCES, SOURCES_READ, SYSTEMS, type SystemId } from './comparison.ts';

  /** `split` shows one of the two worlds at a time, with wider cells. Otherwise all systems stand side by side. */
  /** What was measured stands beside what xln asks in return. */
  let { split = false, measured = [] }: { split?: boolean; measured?: ReadonlyArray<{ title: string; text: string }> } = $props();
  let world = $state<'traditional' | 'defi'>('traditional');
  // A phone has room for xln and one other system.
  let pick = $state<SystemId>('bank');

  const order = $derived(split ? [...SYSTEMS].sort((a, b) => Number(b.id === 'xln') - Number(a.id === 'xln')) : SYSTEMS);
  const width = $derived(split ? SYSTEMS.filter(system => system.world === world).length + 2 : SYSTEMS.length + 1);
  const others = SYSTEMS.filter(system => system.id !== 'xln');

  // On a phone the later groups start closed. Their line still shows the colours of xln and of the picked system.
  let folded = $state<Record<string, boolean>>(Object.fromEntries(GROUPS.slice(3).map(group => [group.name, true])));
  const nameOf = (id: SystemId): string => SYSTEMS.find(system => system.id === id)?.name ?? id;

  function show(next: 'traditional' | 'defi'): void {
    world = next;
    pick = next === 'traditional' ? 'bank' : 'l1';
  }
</script>

{#if split}
  <div class="worlds" role="group" aria-label="Compare xln with">
    <button type="button" aria-pressed={world === 'traditional'} onclick={() => show('traditional')}>Traditional world</button>
    <button type="button" aria-pressed={world === 'defi'} onclick={() => show('defi')}>DeFi and scaling</button>
  </div>
{/if}
<div class="picks" role="group" aria-label="Compare xln with">
  {#each others as system}
    {#if !split || system.world === world}
      <button type="button" aria-pressed={pick === system.id} onclick={() => { pick = system.id; }}>{system.name}</button>
    {/if}
  {/each}
</div>

<table class:split data-testid="comparison">
  <caption class="hidden">How xln, traditional finance and other jurisdictions answer the same {ROW_COUNT} questions</caption>
  <thead>
    {#if !split}
      <tr class="over"><td></td><th colspan="3" scope="colgroup">Traditional world</th><td class="mine"></td><th colspan="4" scope="colgroup">DeFi and scaling</th></tr>
    {/if}
    <tr>
      <td class="corner"></td>
      {#each order as system}
        <th scope="col" class:mine={system.id === 'xln'} class:unpicked={system.id !== 'xln' && system.id !== pick} class:away={split && system.id !== 'xln' && system.world !== world}>
          {system.name}<small>{system.example}</small>
        </th>
      {/each}
    </tr>
  </thead>
  {#each GROUPS as group}
    <tbody class:folded={folded[group.name]}>
      <tr class="group"><th colspan={width} scope="rowgroup">
        <span>{group.name}</span>
        <button type="button" aria-expanded={!folded[group.name]} onclick={() => { folded[group.name] = !folded[group.name]; }}>
          {group.name}
          {#each ['xln', pick] as const as id}
            <span class="glance"><small>{nameOf(id)}</small>{#each group.rows as row}<i class="g{row.cells[id][0]}"></i>{/each}</span>
          {/each}
        </button>
      </th></tr>
      {#each group.rows as row}
        <tr>
          <th scope="row">{row.name}</th>
          {#each order as system}
            {@const [grade, text, source] = row.cells[system.id]}
            <td class="g{grade}" class:mine={system.id === 'xln'} class:unpicked={system.id !== 'xln' && system.id !== pick} class:away={split && system.id !== 'xln' && system.world !== world}>
              {text}{#each source ? [source].flat() : [] as number}<a href={SOURCES[number - 1]?.url} target="_blank" rel="noopener noreferrer" aria-label="Source {number}">{number}</a>{/each}
            </td>
          {/each}
        </tr>
      {/each}
    </tbody>
  {/each}
  <tfoot>
    <tr>
      <th scope="row">Dark green answers of {ROW_COUNT}</th>
      {#each order as system}
        <td class:mine={system.id === 'xln'} class:unpicked={system.id !== 'xln' && system.id !== pick} class:away={split && system.id !== 'xln' && system.world !== world}>{darkGreen(system.id)}</td>
      {/each}
    </tr>
  </tfoot>
</table>

<div class="legend" aria-hidden="true"><span>Worse for the account holder</span><i></i><span>Better</span></div>

<div class="costs" data-testid="comparison-costs">
  <h3>What xln asks in return</h3>
  <dl>
    {#each [...COSTS, ...measured] as cost}<div><dt>{cost.title}</dt><dd>{cost.text}</dd></div>{/each}
  </dl>
</div>

<details class="sources">
  <summary>Sources, and how we graded</summary>
  <p>We chose the questions and gave the grades, from the view of the person who holds the account. Each column stands for the design named under it, and others of its kind may differ. Tell us on <a href="https://github.com/xlnfinance/xln/issues" target="_blank" rel="noopener noreferrer">GitHub</a> if a cell is unfair. The sources were read on {SOURCES_READ}. A cell without a number rests on the general source of its column: {#each others as { name, general }, index}{#if general}{index ? ', ' : ''}{name} <a href={SOURCES[general - 1]?.url} target="_blank" rel="noopener noreferrer">{general}</a>{/if}{/each}.</p>
  <ol>
    {#each SOURCES as source}<li><a href={source.url} target="_blank" rel="noopener noreferrer">{source.text}</a></li>{/each}
  </ol>
</details>

<style>
  .hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }

  table {
    --g4: linear-gradient(135deg, #0e8557, #086441);
    --g3: linear-gradient(135deg, #c3ead7, #9fd9bd);
    --g2: linear-gradient(135deg, #fbefc4, #f4dd92);
    --g1: linear-gradient(135deg, #fbd2b5, #f4ae84);
    --g0: linear-gradient(135deg, #cf3a32, #a71d19);
    --soft-ink: #1b1b1d;
    width: 100%;
    table-layout: fixed;
    border-collapse: separate;
    border-spacing: 3px;
    font-size: 13px;
    line-height: 1.35;
  }

  :global(html[data-site='dark']) table {
    --g4: linear-gradient(135deg, #12805a, #0b6243);
    --g3: linear-gradient(135deg, #1f4f3c, #193f30);
    --g2: linear-gradient(135deg, #57491d, #463a16);
    --g1: linear-gradient(135deg, #6f3b1d, #582d15);
    --g0: linear-gradient(135deg, #a92c26, #861a17);
    --soft-ink: #f2f2f2;
  }

  thead th {
    padding: 10px 10px 12px;
    color: var(--ink);
    font-size: 15px;
    font-weight: 600;
    line-height: 1.25;
    text-align: left;
    vertical-align: bottom;
  }

  thead tr:last-child > * {
    position: sticky;
    top: 68px;
    z-index: 2;
    background: var(--bg);
  }

  thead small {
    display: block;
    margin-top: 3px;
    color: var(--ink-3);
    font-size: 13px;
    font-weight: 400;
  }

  /* The full table is wider than the column of text, by the same amount on both sides. */
  @media (min-width: 1161px) {
    table:not(.split) {
      --wide: min(1400px, 100vw - 48px);
      width: var(--wide);
      margin-inline: calc((100% - var(--wide)) / 2);
    }
  }

  .group button {
    display: none;
  }

  .over th {
    padding: 0 10px 6px;
    border-bottom: 1px solid var(--room);
    color: var(--ink-2);
    font-size: 14px;
    font-weight: 500;
  }

  thead th.mine {
    border-radius: 12px 12px 0 0;
    background: var(--display) !important;
    color: var(--bg);
    font-size: 20px;
  }

  thead th.mine small {
    color: var(--bg);
    opacity: 0.8;
  }

  .group th {
    padding: 22px 0 6px;
    color: var(--display);
    font-size: 17px;
    font-weight: 600;
    text-align: left;
  }

  tbody th[scope='row'],
  tfoot th {
    padding: 8px 12px 8px 0;
    color: var(--ink);
    font-size: 14px;
    font-weight: 500;
    text-align: left;
  }

  td[class*='g'] {
    height: 40px;
    padding: 8px 10px;
    border-radius: 7px;
    color: var(--soft-ink);
    overflow-wrap: break-word;
  }

  .g4 { background: var(--g4); }
  .g3 { background: var(--g3); }
  .g2 { background: var(--g2); }
  .g1 { background: var(--g1); }
  .g0 { background: var(--g0); }

  td.g4,
  td.g0 {
    color: #fff;
  }

  tbody td.mine {
    box-shadow: 0 0 0 2px var(--display);
    font-weight: 600;
  }

  td a {
    margin-left: 4px;
    font-size: 11px;
    vertical-align: super;
    line-height: 0;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  tfoot td {
    padding: 12px 10px;
    font-size: 22px;
    font-weight: 600;
    letter-spacing: -0.02em;
  }

  tfoot > tr > * {
    padding-top: 22px;
  }

  .away {
    display: none;
  }

  .split {
    font-size: 15px;
  }

  .split td[class*='g'] {
    height: 48px;
    padding: 10px 14px;
  }

  .split tbody th[scope='row'] {
    font-size: 16px;
  }

  .worlds,
  .picks {
    display: flex;
    gap: 4px;
    width: max-content;
    max-width: 100%;
    margin-bottom: 20px;
    padding: 4px;
    border-radius: 12px;
    background: var(--press);
  }

  .picks {
    display: none;
  }

  .worlds button,
  .picks button {
    min-height: 40px;
    padding: 0 18px;
    border: 0;
    border-radius: 9px;
    background: transparent;
    color: var(--ink-2);
    font: inherit;
    font-size: 15px;
    font-weight: 550;
    white-space: nowrap;
    cursor: pointer;
  }

  .worlds button[aria-pressed='true'],
  .picks button[aria-pressed='true'] {
    background: var(--card);
    box-shadow: 0 1px 3px rgb(0 0 0 / 0.16);
    color: var(--ink);
  }

  .legend {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 12px;
    margin-top: 12px;
    color: var(--ink-3);
    font-size: 13px;
  }

  .legend i {
    width: 160px;
    height: 8px;
    border-radius: 4px;
    background: linear-gradient(90deg, #b3201c, #f4ae84, #f4dd92, #9fd9bd, #0a7049);
  }

  .costs {
    margin-top: clamp(40px, 5vw, 64px);
  }

  .costs h3 {
    font-size: 24px;
    letter-spacing: -0.02em;
  }

  dl {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 28px;
    margin: 20px 0 0;
  }

  dl > div {
    padding-top: 16px;
    border-top: 2px solid var(--owe);
  }

  dt {
    font-weight: 600;
  }

  dd {
    margin: 6px 0 0;
    color: var(--ink-2);
    font-size: 15px;
  }

  .sources {
    margin-top: 40px;
    color: var(--ink-2);
    font-size: 14px;
  }

  .sources summary {
    width: max-content;
    color: var(--ink);
    font-size: 15px;
    font-weight: 550;
    cursor: pointer;
  }

  .sources p {
    max-width: 80ch;
    margin: 12px 0;
  }

  .sources ol {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px 40px;
    padding-left: 22px;
  }

  .sources a:hover {
    text-decoration: underline;
  }

  @media (max-width: 1160px) {
    dl {
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    }

    .picks {
      display: flex;
      overflow-x: auto;
      scrollbar-width: none;
    }

    .unpicked,
    .over,
    .corner {
      display: none;
    }

    table,
    .split {
      display: block;
      font-size: 15px;
    }

    thead,
    tbody,
    tfoot {
      display: block;
    }

    /* In both layouts xln stands on the left, beside the one system that was picked. */
    tr {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 4px;
      margin-bottom: 14px;
    }

    thead tr {
      position: sticky;
      top: 68px;
      z-index: 2;
      margin-bottom: 0;
      background: var(--bg);
    }

    thead {
      display: contents;
    }

    .mine {
      order: -1;
    }

    tr > th[scope='row'],
    .group th {
      grid-column: 1 / -1;
      order: -2;
      padding: 4px 0 2px;
      font-size: 15px;
    }

    .group {
      margin: 20px 0 8px;
    }

    .group th > span {
      display: none;
    }

    .group button {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto auto 16px;
      align-items: center;
      gap: 14px;
      width: 100%;
      min-height: 52px;
      padding: 0;
      border: 0;
      border-top: 1px solid var(--line);
      background: none;
      color: var(--display);
      font: inherit;
      font-size: 18px;
      text-align: left;
      cursor: pointer;
    }

    .group button::after {
      content: '−';
      color: var(--ink-3);
      font-size: 22px;
      font-weight: 300;
      text-align: right;
    }

    .folded .group button::after {
      content: '+';
    }

    .folded .group {
      margin: 0;
    }

    .folded tr:not(.group) {
      display: none;
    }

    .glance {
      display: flex;
      flex-wrap: wrap;
      gap: 3px;
      width: 64px;
    }

    .glance small {
      flex-basis: 100%;
      overflow: hidden;
      color: var(--ink-3);
      font-size: 12px;
      font-weight: 400;
      line-height: 1.3;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .glance i {
      width: 18px;
      height: 14px;
      border-radius: 3px;
    }

    td[class*='g'],
    .split td[class*='g'] {
      height: auto;
      padding: 12px;
    }

    .legend {
      justify-content: flex-start;
    }

    .sources ol {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
