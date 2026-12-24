<script lang="ts">
  import { onMount } from 'svelte';
  import ChevronLeft from 'lucide-svelte/icons/chevron-left';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import Pause from 'lucide-svelte/icons/pause';
  import Play from 'lucide-svelte/icons/play';
  import RotateCcw from 'lucide-svelte/icons/rotate-ccw';
  import Signature from '../account/Signature.svelte';
  import Term from '../account/Term.svelte';
  import HubAccounts from './HubAccounts.svelte';
  import { advance, approach, dollars, LAST, MOMENTS, restAt, sceneAt } from './scene.ts';

  let time = $state(0);
  let playing = $state(false);
  let stage: HTMLDivElement;
  let still = false;
  let touched = false;
  let target: number | null = null;
  let rest = 0;
  let last = 0;
  let request = 0;

  const scene = $derived(sceneAt(time));
  const moment = $derived(Math.min(LAST, Math.ceil(time - 0.03)));
  const hubSays = $derived(scene.refused > 0.5 ? 'Old balance refused' : scene.old > 0 ? 'Sends old No. 402' : scene.silent > 0.5 ? 'No answer' : '');
  const contractSays = $derived(
    scene.recorded > 0.5 ? 'Paid $900, $100 owed' : time > 2.06 ? 'No. 418 stands' : scene.refused > 0.5 ? 'No. 402 refused' : scene.sent > 0.9 ? 'Dispute open' : 'Holds $700 for this Account',
  );

  function frame(now: number): void {
    request = 0;
    const elapsed = Math.min(50, now - (last || now));
    last = now;
    if (target !== null) {
      time = approach(time, target, elapsed);
      if (time === target) target = null;
    } else if (playing) {
      ({ time, rest } = advance(time, rest, elapsed));
      if (time >= LAST) playing = false;
    }
    run();
  }

  function run(): void {
    if (!playing && target === null) last = 0;
    else if (!request) request = requestAnimationFrame(frame);
  }

  function halt(): void {
    touched = true;
    playing = false;
    target = null;
  }

  /** A moment further than one step away, and every moment without motion, is shown at once. */
  function go(to: number): void {
    halt();
    const step = Math.min(LAST, Math.max(0, to));
    if (still || Math.abs(step - time) > 1.01) time = step;
    else target = step;
    run();
  }

  const back = (): void => go(Math.ceil((target ?? time) - 0.001) - 1);
  const forth = (): void => go(Math.floor((target ?? time) + 0.001) + 1);

  function play(): void {
    if (playing) return halt();
    if (still) return go(time >= LAST ? 0 : Math.floor(time) + 1);
    halt();
    if (time >= LAST) time = 0;
    playing = true;
    rest = restAt(time);
    run();
  }

  function scrub(event: Event & { currentTarget: HTMLInputElement }): void {
    halt();
    const value = event.currentTarget.valueAsNumber;
    const near = Math.round(value);
    time = still || Math.abs(value - near) < 0.03 ? near : value;
  }

  function key(event: KeyboardEvent): void {
    const act = { ArrowRight: forth, ArrowUp: forth, ArrowLeft: back, ArrowDown: back, Home: () => go(0), End: () => go(LAST) }[event.key];
    if (!act) return;
    event.preventDefault();
    act();
  }

  onMount(() => {
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const listen = (): void => {
      still = motion.matches;
      if (!still) return;
      playing = false;
      target = null;
      time = Math.round(time);
    };
    listen();
    motion.addEventListener('change', listen);
    // It starts by itself once, when most of the drawing is on the screen.
    const seen = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting) && !touched && !still) play();
    }, { threshold: 0.75 });
    seen.observe(stage);
    return () => {
      motion.removeEventListener('change', listen);
      seen.disconnect();
      cancelAnimationFrame(request);
    };
  });
</script>

{#snippet balance(number: string, amount: string, cut = 0)}
  <div class="line"><b>{number}</b><span>{amount}<i style:transform="scaleX({cut})"></i></span></div>
  <div class="hands"><Signature of="you" /><Signature of="hub" /></div>
{/snippet}

<section class="block site-wide dispute" aria-labelledby="dispute-title">
  <div class="head">
    <h2 id="dispute-title">You do not need their consent to leave</h2>
    <p>This is what happens to an Account of $1,000 when the hub stops answering. A hub is the bank, broker or exchange on the other side.</p>
  </div>

  <div class="captions">
    {#each MOMENTS as item, index}
      <div class:shown={index === moment}><h3>{item.title}</h3><p>{item.text}</p></div>
    {/each}
  </div>
  <p class="said" aria-live="polite">{playing ? '' : MOMENTS[moment]!.title}</p>

  <div class="stage" bind:this={stage} aria-hidden="true" data-testid="dispute-stage" data-time={time}>
    <div class="field"></div>

    <div class="you"><b>You</b></div>
    <div class="link">
      <i style:opacity={1 - 0.7 * scene.silent}></i>
      {#each scene.calls as call}{#if call > 0 && call < 1}<em style:left="{call * 100}%" style:opacity={Math.min(1, (1 - call) * 4)}></em>{/if}{/each}
    </div>
    <div class="hub"><HubAccounts silent={scene.silent} /><div><b>Hub</b><span>{hubSays}</span></div></div>
    <div class="slip held">{@render balance('No. 418', '$1,000')}</div>

    <div class="total account"><span>Your Account</span><b>{dollars(scene.account)}</b></div>
    <div class="ruler" style:--c={scene.collateral} style:--r={scene.reserve} style:--d={scene.debt}>
      <span class="label green" style:opacity={scene.collateralLabel}>Collateralized <b>$700</b></span>
      <span class="label violet" style:opacity={scene.unsecuredLabel}>Unsecured <b>{dollars(scene.unsecured)}</b></span>
      <i class="track top"></i>
      <i class="trace own"></i>
      <i class="trace promise"></i>
      <i class="track low" style:opacity={scene.reserves}></i>
      <i class="body unsecured"></i>
      <i class="body owed" style:opacity={scene.recorded}></i>
      <i class="body collateral"></i>
      <i class="slot" style:opacity={scene.reserves}></i>
      <i class="body reserve" style:opacity={scene.reserves}></i>
      <span class="from" style:opacity={during(scene.collateral)}>From collateral <b>$700</b></span>
      <span class="from second" style:opacity={during(scene.reserve)}>From the hub’s Reserve <b>$200</b></span>
      <span class="from third" style:opacity={scene.recorded}>The hub owes you <b>$100</b></span>
      <div class="clock" style:opacity={scene.clock}>
        <span>The hub can show a newer balance</span><b>Hour {Math.floor(scene.hours + 0.001)} of 48</b>
        <div><i style:transform="scaleX({scene.hours / 48})"></i></div>
      </div>
    </div>

    <div class="contract"><b>The contract</b><span>{contractSays}</span></div>
    <div class="total yours" style:opacity={scene.reserves}><span>Your Reserve</span><b>{dollars(scene.yours)}</b></div>
    <div class="hubs" style:opacity={scene.reserves}>Hub’s Reserve <b>{dollars(scene.hubs)}</b></div>
    <div class="total owes" style:opacity={scene.recorded}><span>The hub owes you</span><b>$100</b></div>
    <div class="slip copy" style:--f={scene.sent} style:opacity={scene.slips}>{@render balance('No. 418', '$1,000')}</div>
    <div class="slip old" style:--f={scene.old} style:opacity={scene.old * scene.slips * (1 - 0.5 * scene.refused)}>{@render balance('No. 402', '$640', scene.refused)}</div>
  </div>

  <!-- svelte-ignore a11y_no_noninteractive_element_interactions: the arrow keys work on every control inside -->
  <div class="controls" role="group" aria-label="Dispute controls" onkeydown={key}>
    <div class="buttons">
      <button type="button" class="site-icon" aria-label="Previous step" disabled={time <= 0} onclick={back}><ChevronLeft size={20} /></button>
      <button type="button" class="site-icon play" aria-label={playing ? 'Pause' : time >= LAST ? 'Play again' : 'Play'} onclick={play}>
        {#if playing}<Pause size={18} />{:else if time >= LAST}<RotateCcw size={18} />{:else}<Play size={18} />{/if}
      </button>
      <button type="button" class="site-icon" aria-label="Next step" disabled={time >= LAST} onclick={forth}><ChevronRight size={20} /></button>
    </div>
    <div class="rail">
      <i class="way"></i><i class="gone" style:transform="scaleX({time / LAST})"></i>
      <input type="range" min="0" max={LAST} step="0.01" value={time} aria-label="Moment of the dispute" aria-valuetext={MOMENTS[moment]!.title} oninput={scrub} />
      {#each MOMENTS as item, index}
        <button type="button" style:left="{index * 20}%" aria-current={index === moment ? 'step' : undefined} onclick={() => go(index)}>{item.name}</button>
      {/each}
    </div>
  </div>

  <div class="foot">
    <div><Term of="collateralized" /><Term of="unsecured" /></div>
    <p>An example, compressed. The wait of 48 hours is the default. It is longer if a payment or a cross-chain swap is still open in the Account, or if the hub shows a newer balance. A dispute costs a network fee. The part above the collateral depends on what the hub has.</p>
  </div>
</section>

<script lang="ts" module>
  /** A label appears when its money has arrived. */
  const during = (arrived: number): number => Math.max(0, (arrived - 0.9) * 10);
</script>

<style>
  .head {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 20px 72px;
  }

  .head p,
  .captions p {
    color: var(--ink-2);
    font-size: 18px;
  }

  /* All captions stand in one cell, so the longest one sets the height and nothing below it moves. */
  .captions {
    display: grid;
    margin-top: clamp(40px, 5vw, 64px);
  }

  .captions > div {
    grid-area: 1 / 1;
    visibility: hidden;
    opacity: 0;
    transition: opacity 0.25s;
  }

  .captions > .shown {
    visibility: visible;
    opacity: 1;
  }

  .captions h3 {
    color: var(--display);
    font-size: clamp(23px, 2.2vw, 30px);
    font-weight: 650;
    letter-spacing: -0.03em;
    line-height: 1.15;
    text-wrap: balance;
  }

  .captions p {
    max-width: 800px;
    margin-top: 10px;
    text-wrap: pretty;
  }

  .said {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }

  .stage {
    --side: 188px;
    --gap: 40px;
    --bar: 16px;
    --slip: 188px;
    --bar-y: 192px;
    --field-y: 232px;
    --slip-y: 270px;
    --low-y: 330px;
    --hub-y: 330px;
    --hub-x: calc(100% + var(--gap));
    position: relative;
    height: 390px;
    margin-top: 36px;
    font-size: 14px;
    line-height: 20px;
    color: var(--ink-2);
  }

  .stage > * {
    position: absolute;
  }

  .stage b {
    color: var(--ink);
    font-weight: 600;
  }

  .field {
    top: var(--field-y);
    bottom: 0;
    left: 50%;
    width: 100vw;
    margin-left: -50vw;
    border-block: 1px solid var(--line);
    background: var(--card);
  }

  .you {
    top: 26px;
    left: 0;
  }

  .you b,
  .hub b {
    font-size: 17px;
  }

  .link {
    top: 36px;
    left: calc(var(--side) + var(--gap));
    right: var(--side);
  }

  .link i {
    position: absolute;
    inset: -0.75px 0 auto;
    height: 1.5px;
    background: var(--display);
  }

  .link::before,
  .link em {
    content: '';
    position: absolute;
    top: -4px;
    left: 0;
    width: 8px;
    height: 8px;
    margin-left: -4px;
    border-radius: 50%;
    background: var(--display);
  }

  .hub {
    top: 0;
    right: 0;
    display: flex;
    align-items: center;
    gap: 14px;
    width: var(--side);
  }

  .hub > :global(svg) {
    flex: none;
    width: 72px;
  }

  .hub div {
    position: relative;
  }

  .hub span {
    position: absolute;
    top: 100%;
    left: 0;
    width: 100px;
    line-height: 17px;
  }

  .slip {
    box-sizing: border-box;
    width: var(--slip);
    padding: 9px 13px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--card);
    box-shadow: 0 12px 24px -16px rgb(0 0 0 / 0.35);
  }

  .line {
    display: flex;
    justify-content: space-between;
  }

  .line span {
    position: relative;
  }

  .line i {
    position: absolute;
    inset: 9px -2px auto;
    height: 1.5px;
    background: var(--ink);
    transform-origin: 0 0;
  }

  .hands {
    display: grid;
    grid-template-columns: 62px 62px;
    gap: 14px;
    margin-top: 6px;
    color: var(--display);
  }

  .held {
    top: 56px;
    left: calc(50% - var(--slip) / 2);
  }

  .copy {
    top: calc(56px + (var(--slip-y) - 56px) * var(--f));
    left: calc((50% - var(--slip) / 2) * (1 - var(--f)));
  }

  .old {
    top: calc(56px + (var(--slip-y) - 56px) * var(--f));
    right: 0;
  }

  .total span {
    display: block;
  }

  .total b {
    display: block;
    color: var(--display);
    font-size: 28px;
    letter-spacing: -0.035em;
    line-height: 32px;
  }

  .account {
    top: calc(var(--bar-y) - 28px);
    left: 0;
  }

  .yours {
    top: calc(var(--low-y) - 28px);
    left: 0;
  }

  .owes {
    display: none;
  }

  .contract {
    top: calc(var(--field-y) + 12px);
    right: 0;
    left: 0;
    display: flex;
    justify-content: space-between;
  }

  .hubs {
    top: calc(var(--hub-y) - 26px);
    left: calc(100% - var(--side));
  }

  /* 0 to $1,000 across the whole width, above in the Account and below in your Reserve. */
  .ruler {
    inset: 0 calc(var(--side) + var(--gap));
  }

  .ruler > * {
    position: absolute;
  }

  .label {
    top: calc(var(--bar-y) - 27px);
    white-space: nowrap;
  }

  .label.violet {
    left: 70%;
  }

  .label::before {
    content: '';
    display: inline-block;
    width: 9px;
    height: 9px;
    margin-right: 7px;
    border-radius: 3px;
    background: var(--own);
  }

  .label.violet::before {
    background: var(--promise);
  }

  .track {
    right: 0;
    left: 0;
    height: var(--bar);
    border-radius: 5px;
    background: var(--press);
  }

  .track.top,
  .body {
    top: var(--bar-y);
  }

  .track.low {
    top: var(--low-y);
  }

  .body {
    height: var(--bar);
  }

  .collateral {
    top: calc(var(--bar-y) + (var(--low-y) - var(--bar-y)) * var(--c));
    left: 0;
    width: calc(70% - 1px);
    border-radius: 5px 1px 1px 5px;
    background: color-mix(in srgb, var(--display) calc(clamp(0, (var(--c) - 0.55) * 2.3, 1) * 100%), var(--own));
  }

  .unsecured {
    top: calc(var(--bar-y) + (var(--low-y) - var(--bar-y)) * var(--d));
    right: 0;
    left: calc(70% + 1px + 20% * var(--r));
    border-radius: 1px 5px 5px 1px;
    background: var(--promise);
  }

  /* Recorded debt is the same piece without the money in it. */
  .owed {
    top: var(--low-y);
    right: 0;
    left: calc(90% + 1px);
    border-radius: 1px 5px 5px 1px;
    background: var(--card);
    box-shadow: inset 0 0 0 1.5px var(--promise);
  }

  .reserve,
  .slot {
    width: calc(20% - 1px);
    border-radius: 2px;
  }

  .reserve {
    top: calc(var(--hub-y) + (var(--low-y) - var(--hub-y)) * var(--r));
    left: calc(var(--hub-x) * (1 - var(--r)) + 70% * var(--r));
    background: var(--display);
  }

  .slot {
    top: var(--hub-y);
    left: var(--hub-x);
    height: var(--bar);
    background: var(--press);
  }

  .trace {
    top: calc(var(--bar-y) + var(--bar));
  }

  .trace.own {
    left: 0;
    width: calc(70% - 1px);
    height: calc(var(--field-y) - var(--bar-y) - var(--bar) + (var(--low-y) - var(--field-y)) * var(--c));
    background: color-mix(in srgb, var(--own) 14%, transparent);
  }

  .trace.promise {
    right: 0;
    left: calc(90% + 1px);
    height: calc((var(--low-y) - var(--bar-y) - var(--bar)) * var(--d));
    background: color-mix(in srgb, var(--promise) 14%, transparent);
  }

  .from {
    top: calc(var(--low-y) + var(--bar) + 8px);
    white-space: nowrap;
  }

  .from.second {
    left: 70%;
  }

  .from.third {
    left: calc(100% + var(--gap));
  }

  .clock {
    top: calc(var(--slip-y) + 12px);
    right: 0;
    left: 0;
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
  }

  .clock div {
    width: 100%;
    height: 4px;
    margin-top: 10px;
    overflow: hidden;
    border-radius: 2px;
    background: var(--press);
  }

  .clock i {
    display: block;
    height: 100%;
    background: var(--display);
    transform-origin: 0 0;
  }

  .controls {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 40px;
    margin-top: 24px;
  }

  .buttons {
    display: flex;
    gap: 4px;
  }

  .buttons button {
    width: 44px;
    height: 44px;
    border-radius: 50%;
  }

  .buttons .play {
    background: var(--button);
    color: var(--button-ink);
  }

  .buttons button:disabled {
    background: none;
    color: var(--room);
    cursor: default;
  }

  .rail {
    position: relative;
    height: 54px;
    margin-top: 10px;
  }

  .rail i {
    position: absolute;
    inset: 11px 0 auto;
    height: 2px;
    background: var(--room);
    transform-origin: 0 0;
  }

  .rail .gone {
    background: var(--display);
  }

  .rail input {
    position: absolute;
    top: 0;
    left: -8px;
    width: calc(100% + 16px);
    max-width: none;
    height: 24px;
    margin: 0;
    background: none;
    appearance: none;
    cursor: pointer;
  }

  .rail input::-webkit-slider-runnable-track {
    background: none;
  }

  .rail input::-webkit-slider-thumb {
    width: 16px;
    height: 16px;
    border: 0;
    border-radius: 50%;
    background: var(--display);
    appearance: none;
  }

  .rail input::-moz-range-track {
    background: none;
  }

  .rail input::-moz-range-thumb {
    width: 16px;
    height: 16px;
    border: 0;
    border-radius: 50%;
    background: var(--display);
  }

  .rail input:focus-visible {
    outline: 2px solid var(--promise);
    outline-offset: 2px;
  }

  .rail button {
    position: absolute;
    top: 26px;
    padding: 4px 0;
    border: 0;
    background: none;
    color: var(--ink-2);
    font: inherit;
    font-size: 14px;
    line-height: 20px;
    white-space: nowrap;
    transform: translateX(-50%);
    cursor: pointer;
  }

  .rail button:first-of-type {
    transform: none;
  }

  .rail button:last-of-type {
    transform: translateX(-100%);
  }

  .rail button[aria-current] {
    color: var(--display);
    font-weight: 600;
  }

  .foot {
    display: flex;
    justify-content: space-between;
    gap: 12px 48px;
    margin-top: 18px;
    color: var(--ink-2);
    font-size: 14px;
  }

  .foot p {
    max-width: 680px;
  }

  .foot div {
    display: flex;
    flex: none;
    gap: 22px;
  }

  @media (max-width: 1100px) {
    .stage {
      --side: 150px;
      --slip: 150px;
      --gap: 24px;
    }

    .hands {
      grid-template-columns: 1fr 1fr;
    }

    .hub {
      top: 6px;
      gap: 8px;
    }

    .hub > :global(svg) {
      width: 60px;
    }
  }

  /* The captions say it already, and here the words would not fit side by side. */
  @media (max-width: 1000px) {
    .from:not(.third) {
      display: none;
    }
  }

  @media (max-width: 900px) {
    .head {
      grid-template-columns: minmax(0, 1fr);
    }

    .foot {
      flex-direction: column;
    }
  }

  /* On a phone the ruler takes the whole width, and the names stand below the drawing instead of beside it. */
  @media (max-width: 760px) {
    .stage {
      --side: 0px;
      --gap: 0px;
      --bar: 14px;
      --slip: min(158px, 46%);
      --bar-y: 164px;
      --field-y: 196px;
      --slip-y: 232px;
      --hub-y: 256px;
      --hub-x: 80%;
      --low-y: 288px;
      height: 346px;
      margin-top: 24px;
      font-size: 13px;
      line-height: 18px;
    }

    .you {
      top: 42px;
    }

    .link {
      top: 30px;
      left: 4px;
      right: 60px;
    }

    .hub {
      top: 0;
      display: block;
      width: auto;
      text-align: right;
    }

    .hub > :global(svg) {
      width: 60px;
      margin-left: auto;
    }

    .hub span {
      right: 0;
      left: auto;
      width: 80px;
    }

    .slip {
      padding: 7px 10px;
    }

    .hands {
      gap: 8px;
      margin-top: 4px;
    }

    .held {
      top: 42px;
      width: 132px;
      left: calc(50% - 66px);
    }

    .label.violet {
      right: 0;
      left: auto;
    }

    .contract {
      top: calc(var(--field-y) + 10px);
    }

    .total {
      display: flex;
      align-items: baseline;
      gap: 7px;
    }

    .total b {
      font-size: 20px;
      line-height: 26px;
    }

    .account,
    .from.third {
      display: none;
    }

    .yours,
    .owes {
      top: calc(var(--low-y) + var(--bar) + 8px);
    }

    .owes {
      right: 0;
    }

    .hubs {
      top: calc(var(--hub-y) - 23px);
      right: 0;
      left: auto;
    }

    .clock {
      top: calc(var(--slip-y) + 72px);
    }

    .clock div {
      margin-top: 5px;
    }

    .controls {
      grid-template-columns: minmax(0, 1fr);
      gap: 0;
      margin-top: 16px;
    }

    .rail {
      order: -1;
      margin-top: 0;
    }

    .rail button {
      font-size: 12px;
    }

    .buttons {
      justify-content: center;
    }

    .foot {
      margin-top: 12px;
    }
  }

  /* One word under the other, so the explanation of the second opens inside the screen. */
  @media (max-width: 380px) {
    .foot div {
      flex-direction: column;
      gap: 0;
    }
  }
</style>
