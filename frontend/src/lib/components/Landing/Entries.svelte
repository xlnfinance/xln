<script lang="ts">
  import { ENTRIES } from './economy.ts';
</script>

<!-- All money of three large economies on one ruler: entries in accounts, and cash. -->
<figure>
  <figcaption>More than nine tenths of money exists only as an entry in an account</figcaption>
  <div class="bar" role="img" aria-label="{ENTRIES.percent} percent entries in accounts, {100 - ENTRIES.percent} percent cash"><i style:width="{ENTRIES.percent}%"></i></div>
  <div class="ends"><span>Entries in accounts, {ENTRIES.percent}%</span><span>Cash</span></div>
  <small>The US, the euro area and China taken together. Our calculation from {#each ENTRIES.sources as source, index}{index ? (index === ENTRIES.sources.length - 1 ? ' and ' : ', ') : ''}<a href={source.url} target="_blank" rel="noopener noreferrer">{source.name}</a>{/each}.</small>
</figure>

<style>
  figure {
    margin: 0;
  }

  figcaption {
    margin-bottom: 18px;
    color: var(--display);
    font-size: 24px;
    font-weight: 600;
    letter-spacing: -0.025em;
    line-height: 1.2;
    text-wrap: balance;
  }

  .bar {
    position: relative;
    height: 64px;
    overflow: hidden;
    border-radius: 7px;
    background: var(--room);
  }

  .bar i {
    display: block;
    height: 100%;
    background: var(--owe);
  }

  .bar::after {
    content: '';
    position: absolute;
    inset: 0;
    background:
      repeating-linear-gradient(90deg, transparent 0 calc(10% - 2px), var(--tick) calc(10% - 2px) 10%) bottom / 100% 28px no-repeat,
      repeating-linear-gradient(90deg, transparent 0 calc(1% - 1px), var(--tick) calc(1% - 1px) 1%) bottom / 100% 12px no-repeat;
  }

  .ends {
    display: flex;
    justify-content: space-between;
    margin: 10px 0 12px;
    font-size: 15px;
    font-weight: 550;
  }

  small {
    display: block;
    color: var(--ink-3);
    font-size: 13px;
  }

  small a {
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  @media (max-width: 640px) {
    .bar::after {
      background: repeating-linear-gradient(90deg, transparent 0 calc(10% - 1px), var(--tick) calc(10% - 1px) 10%) bottom / 100% 24px no-repeat;
    }
  }
</style>
