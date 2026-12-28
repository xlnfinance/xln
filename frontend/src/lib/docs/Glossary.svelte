<script lang="ts">
  import { tick } from 'svelte';
  import { page } from '$app/state';
  import {
    ArrowDown, ArrowLeftRight, BadgeCheck, BookOpen, Clock, Coins, Database, FileText,
    Hash, KeyRound, Landmark, Layers, Link, Lock, Network, Receipt, Route, Scale,
    Search, Server, ShieldCheck, User, Users, Wallet, X,
  } from 'lucide-svelte';
  import { firstTerms, glossaryMatches, type GlossaryTerm } from './glossary.ts';

  let { terms, referenceId, introHtml }: {
    terms: readonly GlossaryTerm[];
    referenceId: string;
    introHtml: string;
  } = $props();
  const alphabet = '#ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const initials = $derived(firstTerms(terms));
  let query = $state('');
  const matches = $derived(glossaryMatches(terms, query));
  let input: HTMLInputElement;

  function iconFor(id: string) {
    if (id === 'jea' || id === 'rjea') return Layers;
    if (/operator|signer|counterparty|borrower|^entity$/.test(id)) return User;
    if (/board|committee|quorum|authority|membership|consensus/.test(id)) return Users;
    if (/custod|lending|savings|loan|deposit|reserve|foundation|jurisdiction/.test(id)) return Landmark;
    if (/attestation|proof|approval|^ack|finalized|signature|hanko/.test(id)) return BadgeCheck;
    if (/enclave|^hold$|lock|htlc|escrow/.test(id)) return Lock;
    if (/shield|collateral|secured|watchtower|permission|allowance|recovery/.test(id)) return ShieldCheck;
    if (/key|vault|passphrase/.test(id)) return KeyRound;
    if (/invoice|receipt|payment|repayment|withdrawal/.test(id)) return Receipt;
    if (/route|^hop$|workflow/.test(id)) return Route;
    if (/swap|move|transfer|trade|settlement|bid|ask|fill/.test(id)) return ArrowLeftRight;
    if (/limit|capacity|dispute|debt|credit|interest/.test(id)) return Scale;
    if (/token|asset|fee|principal|unit|gas|balance|money/.test(id)) return Coins;
    if (/account|wallet|address|sender/.test(id)) return Wallet;
    if (/mempool|journal|storage|replica|replay|^wal$|state/.test(id)) return Database;
    if (/node|runtime|server|worker|rpc/.test(id)) return Server;
    if (/hash|nonce|height|identifier/.test(id)) return Hash;
    if (/link|chain|^evm$|^tron$/.test(id)) return Link;
    if (/time|window|expiry|period|clock|crontab/.test(id)) return Clock;
    if (/book|order|market/.test(id)) return BookOpen;
    if (/clause|contract|proposal|request|intent/.test(id)) return FileText;
    if (/hub|network|peer|relay|protocol/.test(id)) return Network;
    return Layers;
  }

  // The catalog loads after the browser's first attempt to scroll. A filter can
  // also hide a link target. Restore the complete list before resolving the hash.
  async function reveal(hash: string) {
    if (!hash) return;
    query = '';
    await tick();
    if (location.hash !== hash || !input?.isConnected) return;
    let id: string;
    try { id = decodeURIComponent(hash.slice(1)); } catch { return; }
    const target = document.getElementById(id);
    if (!target) return;
    target.scrollIntoView({ block: 'start' });
    if (id === 'terms') input.focus({ preventScroll: true });
    else if (target.matches('h2, h3, h4')) {
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
    } else target.querySelector<HTMLElement>('.term-name')?.focus({ preventScroll: true });
  }

  $effect(() => { void reveal(page.url.hash); });

  // Repeating a fragment from the introduction or the reference tables fires no hashchange.
  function followLinks(section: HTMLElement) {
    function follow(event: MouseEvent) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.button !== 0) return;
      const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
      if (!(link instanceof HTMLAnchorElement)) return;
      query = '';
      if (link.hash === location.hash) void reveal(location.hash);
    }
    const layout = section.closest<HTMLElement>('.docs-layout') ?? section;
    layout.addEventListener('click', follow);
    return { destroy: () => layout.removeEventListener('click', follow) };
  }

  function clear() {
    query = '';
    input.focus();
  }
</script>

<svelte:window onhashchange={() => void reveal(location.hash)} />

<section id="terms" aria-label="Glossary terms" data-testid="glossary" use:followLinks>
  {#if introHtml}
    <div class="glossary-lead">{@html introHtml}</div>
  {/if}
  <div class="tools">
    <div class="filter">
      <Search size={17} aria-hidden="true" />
      <input type="search" aria-label="Search terms and definitions" placeholder="Search terms and definitions"
        bind:this={input} bind:value={query} data-testid="glossary-search" />
      {#if query}
        <button type="button" aria-label="Clear search" onclick={clear}><X size={17} /></button>
      {/if}
    </div>
    <span role="status" aria-live="polite">
      {matches.length}{query.trim() ? ' of ' + terms.length : ''} {matches.length === 1 && !query.trim() ? 'term' : 'terms'}
    </span>
    <a href={'#' + referenceId} class="reference">Reference tables <ArrowDown size={15} aria-hidden="true" /></a>
  </div>

  <nav class="alphabet" aria-label="Jump to a letter" data-testid="glossary-index">
    {#each alphabet.split('') as letter}
      {@const target = initials.get(letter)}
      {#if target}
        <a href={'#' + target} aria-label={letter === '#' ? 'Numbers and symbols' : letter}>{letter}</a>
      {:else}
        <span aria-hidden="true">{letter}</span>
      {/if}
    {/each}
  </nav>

  <dl>
    {#each matches as term (term.id)}
      {@const Icon = iconFor(term.id)}
      <div class="entry" id={term.id} data-testid="glossary-entry">
        <dt>
          <Icon size={36} strokeWidth={1.5} aria-hidden="true" />
          <a href={'#' + term.id} class="term-name">{term.title}</a>
        </dt>
        <dd>
          <p>{term.definition}</p>
          {#if term.examples.length}
            <p class="examples">Examples · {term.examples.join(' · ')}</p>
          {/if}
          <div class="related">
            <span>Related</span>
            {#each term.related as link}
              <a href={'#' + link.id}>{link.title}</a>
            {/each}
          </div>
        </dd>
      </div>
    {/each}
  </dl>
  {#if matches.length === 0}
    <div class="empty">No matching terms. <button type="button" onclick={clear}>Clear search</button></div>
  {/if}
</section>

<style>
  section {
    --body: #4a4953;
    --muted: #666372;
    --accent: #6b16c9;
    --icon: #7015df;
    --line: #e8e6ed;
    --paper: #fff;
    container-type: inline-size;
    scroll-margin-top: 86px;
  }
  @media (prefers-color-scheme: dark) {
    section {
      --body: #aeaeb8;
      --muted: #a19fac;
      --accent: #bd96ff;
      --icon: #974bff;
      --line: #25242c;
      --paper: #08070d;
    }
  }
  .glossary-lead {
    max-width: 84ch;
    margin-bottom: 24px;
    color: var(--body);
    line-height: 1.6;
  }
  .glossary-lead :global(p) { margin: 0; }
  .glossary-lead :global(ul) {
    display: flex;
    flex-wrap: wrap;
    column-gap: 32px;
    list-style: none;
    margin: 12px 0 0;
    padding: 0;
  }
  .glossary-lead :global(li) { padding: 5px 0; white-space: nowrap; }
  .glossary-lead :global(a) { color: var(--accent); text-underline-offset: 3px; }
  a, button { color: inherit; font: inherit; text-decoration: none; }
  button { background: none; border: 0; padding: 0; cursor: pointer; }
  :is(a, button):focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; border-radius: 2px; }
  :is(a, button):hover { color: var(--accent); text-decoration: underline; text-underline-offset: 4px; }
  .tools, .filter, .reference, button { display: flex; align-items: center; }
  .tools { gap: 16px; flex-wrap: wrap; color: var(--muted); font-size: .875rem; }
  .tools span { font-variant-numeric: tabular-nums; }
  .reference { gap: 6px; min-height: 38px; margin-left: auto; color: var(--accent); }
  .filter {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    flex: 1 1 250px;
    max-width: 410px;
    border: 1px solid var(--line);
    border-radius: 8px;
    padding-inline: 13px 4px;
    gap: 10px;
  }
  .filter:focus-within { border-color: var(--accent); outline: 1px solid var(--accent); }
  input {
    min-width: 0;
    height: 44px;
    padding: 0;
    border: 0;
    background: transparent;
    outline: none;
    color: var(--body);
    font: inherit;
    font-size: 1rem;
  }
  input::placeholder { color: var(--muted); }
  input::-webkit-search-cancel-button { display: none; }
  .filter button { justify-content: center; width: 36px; height: 36px; }
  .alphabet {
    display: grid;
    grid-template-columns: repeat(27, minmax(0, 1fr));
    padding: 12px 0;
    background: var(--paper);
    font-size: .875rem;
    font-weight: 550;
  }
  .alphabet > * { display: grid; place-items: center; min-height: 38px; }
  .alphabet span { color: var(--muted); opacity: .42; }
  .alphabet a:hover { background: color-mix(in srgb, var(--accent) 9%, transparent); border-radius: 5px; }
  dl, dt, dd, p { margin: 0; }
  .entry {
    display: grid;
    grid-template-columns: 30% minmax(0, 1fr);
    align-items: center;
    padding: 24px 0;
    border-top: 1px solid var(--line);
    scroll-margin-top: 82px;
    overflow-wrap: anywhere;
  }
  .entry:target { border-color: var(--accent); }
  .entry:target .term-name { color: var(--accent); }
  dt {
    display: grid;
    grid-template-columns: 36px minmax(0, 1fr);
    gap: clamp(14px, 2.5cqi, 30px);
    align-items: center;
    padding-right: 22px;
    font-size: clamp(1.125rem, 2.1cqi, 1.375rem);
    font-weight: 500;
    letter-spacing: -.025em;
    line-height: 1.35;
  }
  dt :global(svg) { color: var(--icon); }
  .term-name { justify-self: start; }
  p { color: var(--body); font-size: clamp(1rem, 1.65cqi, 1.125rem); line-height: 1.55; letter-spacing: -.012em; }
  dd .examples { margin-top: 10px; font-size: .875rem; color: var(--muted); }
  .related { display: flex; align-items: baseline; gap: 0 16px; flex-wrap: wrap; margin-top: 6px; font-size: .875rem; }
  .related span { color: var(--muted); }
  .related a { color: var(--accent); padding: 4px 0; line-height: 1.4; }
  .empty { padding: 32px 0; border-top: 1px solid var(--line); color: var(--body); }
  .empty button { display: inline; padding: 10px 4px; color: var(--accent); }
  @container (max-width: 870px) {
    .alphabet { grid-template-columns: repeat(14, minmax(0, 1fr)); }
    .entry { grid-template-columns: 35% minmax(0, 1fr); }
  }
  @container (max-width: 680px) {
    .glossary-lead :global(ul) { display: block; }
    .glossary-lead :global(li a) { display: inline-block; padding: 3px 0; }
    .filter { flex-basis: 100%; max-width: none; }
    .tools { gap: 6px; }
    .alphabet { grid-template-columns: repeat(9, minmax(0, 1fr)); padding-top: 0; }
    .entry { grid-template-columns: minmax(0, 1fr); gap: 10px; padding: 20px 0; }
    dt { padding: 0; grid-template-columns: 30px minmax(0, 1fr); gap: 12px; font-size: 1.25rem; }
    dt :global(svg) { width: 30px; height: 30px; }
    .related { gap: 0 12px; }
    .related a { padding-block: 8px; }
  }
</style>
