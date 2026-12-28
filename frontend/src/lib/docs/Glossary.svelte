<script lang="ts">
  import { tick } from 'svelte';
  import { page } from '$app/state';
  import { Search, X } from 'lucide-svelte';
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
    <a href={'#' + referenceId} class="reference">Reference tables</a>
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

  <dl aria-label="Definitions">
    {#each matches as term (term.id)}
      <div class="entry" id={term.id} data-testid="glossary-entry">
        <dt>
          <a href={'#' + term.id} class="term-name">{term.title}</a>
        </dt>
        <dd>
          <p>{term.definition}</p>
          {#if term.examples.length}
            <p class="examples">Examples · {term.examples.join(' · ')}</p>
          {/if}
          <div class="related">
            <span>See also</span>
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
    container-type: inline-size;
    scroll-margin-top: 86px;
    margin-bottom: 3rem;
  }
  .glossary-lead :global(p) { margin: 0; }
  #terms .glossary-lead :global(ul) {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 24px;
    list-style: none;
    padding: 0;
    margin: 12px 0 24px;
  }
  #terms .glossary-lead :global(ul li) { margin: 0; white-space: nowrap; }
  .tools, .filter, button { display: flex; align-items: center; }
  .tools {
    gap: 12px 16px;
    flex-wrap: wrap;
    font-size: .84rem;
    color: #525252;
    font-variant-numeric: tabular-nums;
  }
  .filter {
    flex: 1 1 250px;
    gap: 8px;
    min-width: 0;
    padding-inline: 12px 4px;
    border: 1px solid #dedede;
    border-radius: 6px;
    background: white;
  }
  .filter:focus-within { border-color: black; outline: 1px solid black; }
  input {
    flex: 1;
    min-width: 0;
    height: 42px;
    border: 0;
    padding: 0;
    outline: none;
    color: #171717;
    background: transparent;
    font: inherit;
    font-size: 1rem;
  }
  input::placeholder { color: #666; }
  input::-webkit-search-cancel-button { display: none; }
  button { justify-content: center; cursor: pointer; background: none; border: 0; color: inherit; font: inherit; }
  .filter button { width: 38px; height: 38px; }
  .reference { margin-left: auto; }
  .alphabet {
    display: grid;
    grid-template-columns: repeat(27, minmax(0, 1fr));
    padding: 10px 0;
    font-size: .875rem;
    border-bottom: 1px solid #eaeaea;
  }
  .alphabet > * { display: grid; place-items: center; min-height: 36px; }
  #terms .alphabet a, #terms .term-name { text-decoration: none; font-weight: 600; }
  #terms .alphabet a:hover, #terms .term-name:hover { text-decoration: underline; }
  .alphabet span { color: #bdbdbd; }
  dl, dt, dd, p { margin: 0; }
  .entry { margin-top: 2rem; scroll-margin-top: 90px; overflow-wrap: anywhere; }
  #terms .entry:target .term-name { text-decoration: underline; text-underline-offset: 4px; }
  dt { font-size: 1.125rem; letter-spacing: -.02em; line-height: 1.32; margin-bottom: .5rem; }
  #terms .examples, .related, .empty { color: #525252; font-size: .875rem; }
  #terms .examples { margin-top: .4rem; }
  .related { display: flex; align-items: baseline; gap: 0 14px; flex-wrap: wrap; margin-top: 6px; }
  .related a { padding: 4px 0; }
  .empty { margin-top: 24px; }
  .empty button { display: inline; text-decoration: underline; }
  @container (max-width: 650px) {
    .alphabet { grid-template-columns: repeat(14, minmax(0, 1fr)); }
  }
  @container (max-width: 520px) {
    #terms .glossary-lead :global(ul) { display: grid; }
    .filter { flex-basis: 100%; }
    .alphabet { grid-template-columns: repeat(9, minmax(0, 1fr)); }
    .alphabet > * { min-height: 40px; }
    .related a { padding: 7px 0; }
  }
</style>
