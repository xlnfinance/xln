<script lang="ts">
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { browser } from '$app/env';
  import { marked } from 'marked';
  import { sanitizeRenderedHtml } from '#lib/security/safe-markdown.ts';
  import { prepareInstitutionalMarkdown, type DocNavTarget } from '#lib/docs/markdown-prepare.ts';
  import { enhanceMathElements } from '#lib/docs/math-renderer.ts';
  import { enhanceMermaidDiagrams } from '#lib/docs/diagram-renderer.ts';
  import { enhanceInteractiveWidgets } from '#lib/docs/interactive-widgets.ts';
  import { bindMarginNotes, type MarginNote } from '#lib/docs/margin-notes.ts';
  import Glossary from '#lib/docs/Glossary.svelte';
  import { parseGlossary, slugify, type GlossaryTerm } from '#lib/docs/glossary.ts';
  import DocsFloatingGraph from '#lib/docs/DocsFloatingGraph.svelte';
  import '#lib/docs/docs-editorial.css';
  import { SHORT_NAV_LABELS } from '../../../../docs-catalog.js';
  import { ExternalLink, Menu, Search, X } from 'lucide-svelte';
  import { readJsonUnknown, requireBoolean, rejectExtraKeys, requireFiniteNumber, requireString, requireUnknownRecord } from '#lib/utils/boundary/index.ts';

  interface DocEntry {
    id: string;
    path: string;
    title: string;
    summary: string;
    role: string;
    status: string;
    audience: string;
    kind: 'live' | 'archive';
    sectionId: string;
    sectionTitle: string;
    featured: boolean;
    order: number;
    sectionOrder: number;
    url: string;
  }

  interface DocSection {
    id: string;
    title: string;
    description: string;
    kind: 'live' | 'archive';
    order: number;
    items: DocEntry[];
  }

  interface ReadingPath {
    id: string;
    title: string;
    description: string;
    items: DocEntry[];
  }

  interface DocsManifest {
    generatedAt: string;
    counts: {
      total: number;
      live: number;
      archive: number;
    };
    featured: DocEntry[];
    readingPaths: ReadingPath[];
    sections: DocSection[];
    items: DocEntry[];
  }

  interface TocHeading {
    level: number;
    title: string;
    id: string;
  }

  const decodeDocEntry = (value: unknown): DocEntry => {
    const record = requireUnknownRecord(value, 'DOCS_ENTRY_INVALID');
    rejectExtraKeys(record, ['id', 'path', 'title', 'summary', 'role', 'status', 'audience', 'kind', 'sectionId', 'sectionTitle', 'featured', 'order', 'sectionOrder', 'url'], 'DOCS_ENTRY_EXTRA_FIELD');
    if (record['kind'] !== 'live' && record['kind'] !== 'archive') throw new Error('DOCS_ENTRY_KIND_INVALID');
    const kind = record['kind'];
    return {
      id: requireString(record['id'], 'DOCS_ENTRY_ID_INVALID'),
      path: requireString(record['path'], 'DOCS_ENTRY_PATH_INVALID'),
      title: requireString(record['title'], 'DOCS_ENTRY_TITLE_INVALID'),
      summary: requireString(record['summary'], 'DOCS_ENTRY_SUMMARY_INVALID'),
      role: requireString(record['role'], 'DOCS_ENTRY_ROLE_INVALID'),
      status: requireString(record['status'], 'DOCS_ENTRY_STATUS_INVALID'),
      audience: requireString(record['audience'], 'DOCS_ENTRY_AUDIENCE_INVALID'),
      kind,
      sectionId: requireString(record['sectionId'], 'DOCS_ENTRY_SECTION_ID_INVALID'),
      sectionTitle: requireString(record['sectionTitle'], 'DOCS_ENTRY_SECTION_TITLE_INVALID'),
      featured: requireBoolean(record['featured'], 'DOCS_ENTRY_FEATURED_INVALID'),
      order: requireFiniteNumber(record['order'], 'DOCS_ENTRY_ORDER_INVALID'),
      sectionOrder: requireFiniteNumber(record['sectionOrder'], 'DOCS_ENTRY_SECTION_ORDER_INVALID'),
      url: requireString(record['url'], 'DOCS_ENTRY_URL_INVALID'),
    };
  };

  const decodeDocsManifest = (value: unknown): DocsManifest => {
    const record = requireUnknownRecord(value, 'DOCS_MANIFEST_INVALID');
    rejectExtraKeys(record, ['generatedAt', 'counts', 'featured', 'readingPaths', 'sections', 'items'], 'DOCS_MANIFEST_EXTRA_FIELD');
    const counts = requireUnknownRecord(record['counts'], 'DOCS_MANIFEST_COUNTS_INVALID');
    rejectExtraKeys(counts, ['total', 'live', 'archive'], 'DOCS_MANIFEST_COUNTS_EXTRA_FIELD');
    const generatedAt = requireString(record['generatedAt'], 'DOCS_MANIFEST_GENERATED_AT_INVALID');
    const total = requireFiniteNumber(counts['total'], 'DOCS_MANIFEST_TOTAL_INVALID');
    const live = requireFiniteNumber(counts['live'], 'DOCS_MANIFEST_LIVE_INVALID');
    const archive = requireFiniteNumber(counts['archive'], 'DOCS_MANIFEST_ARCHIVE_INVALID');
    if (!Array.isArray(record['featured']) || !Array.isArray(record['readingPaths']) || !Array.isArray(record['sections']) || !Array.isArray(record['items'])) throw new Error('DOCS_MANIFEST_FIELD_INVALID');
    const sections: DocSection[] = record['sections'].map((value): DocSection => {
      const section = requireUnknownRecord(value, 'DOCS_SECTION_INVALID');
      rejectExtraKeys(section, ['id', 'title', 'description', 'kind', 'order', 'items'], 'DOCS_SECTION_EXTRA_FIELD');
      if (section['kind'] !== 'live' && section['kind'] !== 'archive') throw new Error('DOCS_SECTION_KIND_INVALID');
      if (!Array.isArray(section['items'])) throw new Error('DOCS_SECTION_ITEMS_INVALID');
      const kind: DocSection['kind'] = section['kind'] === 'live' ? 'live' : 'archive';
      return { id: requireString(section['id'], 'DOCS_SECTION_ID_INVALID'), title: requireString(section['title'], 'DOCS_SECTION_TITLE_INVALID'), description: requireString(section['description'], 'DOCS_SECTION_DESCRIPTION_INVALID'), kind, order: requireFiniteNumber(section['order'], 'DOCS_SECTION_ORDER_INVALID'), items: section['items'].map(decodeDocEntry) };
    });
    const readingPaths = record['readingPaths'].map((value) => {
      const path = requireUnknownRecord(value, 'DOCS_READING_PATH_INVALID');
      rejectExtraKeys(path, ['id', 'title', 'description', 'items'], 'DOCS_READING_PATH_EXTRA_FIELD');
      if (!Array.isArray(path['items'])) throw new Error('DOCS_READING_PATH_ITEMS_INVALID');
      return { id: requireString(path['id'], 'DOCS_READING_PATH_ID_INVALID'), title: requireString(path['title'], 'DOCS_READING_PATH_TITLE_INVALID'), description: requireString(path['description'], 'DOCS_READING_PATH_DESCRIPTION_INVALID'), items: path['items'].map(decodeDocEntry) };
    });
    return { generatedAt, counts: { total, live, archive }, featured: record['featured'].map(decodeDocEntry), readingPaths, sections, items: record['items'].map(decodeDocEntry) };
  };

  let manifest = $state<DocsManifest | null>(null);
  let searchQuery = $state('');
  let isLoadingManifest = $state(true);
  let isLoadingDoc = $state(false);
  let currentDoc = $state<DocEntry | null>(null);
  let currentDocId = $state('');
  let renderedHtml = $state('');
  let glossaryIntro = $state('');
  let terms = $state.raw<readonly GlossaryTerm[]>([]);
  let headings = $state<TocHeading[]>([]);
  let prevNav = $state<{ label: string; docId: string } | null>(null);
  let nextNav = $state<{ label: string; docId: string } | null>(null);
  let loadError = $state('');
  let articleElement = $state<HTMLElement | null>(null);
  let isNavOpen = $state(false);
  let activeMarginNote = $state<MarginNote | null>(null);

  const requestedDocId = $derived(normalizeDocId(page.url.searchParams.get('doc') || 'readme'));

  function normalizeDocId(value: string): string {
    return String(value || '')
      .trim()
      .replace(/^\/+/, '')
      .replace(/^docs\//, '')
      .replace(/\.md$/i, '') || 'readme';
  }

  function stripMarkdown(value: string): string {
    return String(value || '')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/<[^>]+>/g, '')
      .trim();
  }

  const NAV_LABELS: Readonly<Record<string, string>> = SHORT_NAV_LABELS;

  function sidebarLabel(doc: DocEntry): string {
    const mapped = NAV_LABELS[doc.id];
    if (mapped) return mapped;
    return doc.title;
  }

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error || 'Unknown error');
  }

  function getDocById(docId: string): DocEntry | null {
    if (!manifest) return null;
    return manifest.items.find((item) => item.id === docId && item.kind === 'live') || null;
  }

  function resolveDocLink(currentPath: string, href: string) {
    const rawHref = String(href || '').trim();
    if (!rawHref) return { type: 'external', href: '#' } as const;
    if (rawHref.startsWith('#')) return { type: 'anchor', href: rawHref } as const;
    if (/^https?:\/\//i.test(rawHref) || /^mailto:/i.test(rawHref)) {
      return { type: 'external', href: rawHref } as const;
    }
    if (rawHref.startsWith('/Users/')) {
      return { type: 'local-path', href: rawHref } as const;
    }

    const [hrefWithoutHashRaw = '', hashPart = ''] = rawHref.split('#');
    const hrefWithoutHash = hrefWithoutHashRaw || '';
    const hash = hashPart ? `#${hashPart}` : '';

    let resolvedDocId = '';
    if (hrefWithoutHash.endsWith('.md')) {
      if (hrefWithoutHash.startsWith('/docs-catalog/')) {
        resolvedDocId = normalizeDocId(hrefWithoutHash.slice('/docs-catalog/'.length));
      } else if (hrefWithoutHash.startsWith('/docs/')) {
        resolvedDocId = normalizeDocId(hrefWithoutHash.slice('/docs/'.length));
      } else if (hrefWithoutHash.startsWith('/')) {
        resolvedDocId = normalizeDocId(hrefWithoutHash);
      } else {
        const resolvedUrl = new URL(hrefWithoutHash, `https://xln.local/${currentPath}`);
        resolvedDocId = normalizeDocId(resolvedUrl.pathname);
      }
    }

    if (resolvedDocId && getDocById(resolvedDocId)) {
      return {
        type: 'internal-doc',
        href: `/docs?doc=${encodeURIComponent(resolvedDocId)}${hash}`,
        docId: resolvedDocId,
      } as const;
    }

    if (rawHref.startsWith('/')) {
      return { type: 'site-route', href: rawHref } as const;
    }

    return { type: 'external', href: rawHref } as const;
  }

  function resolveImageSrc(currentPath: string, href: string): string {
    const rawHref = String(href || '').trim();
    if (!rawHref || rawHref.startsWith('/Users/')) return '';
    if (/^https?:\/\//i.test(rawHref) || rawHref.startsWith('/')) {
      return rawHref.includes('/frontend/static/')
        ? rawHref.slice(rawHref.indexOf('/frontend/static/') + '/frontend/static'.length)
        : rawHref;
    }

    const resolvedUrl = new URL(rawHref, `https://xln.local/${currentPath}`);
    if (resolvedUrl.pathname.includes('/frontend/static/')) {
      return resolvedUrl.pathname.slice(resolvedUrl.pathname.indexOf('/frontend/static/') + '/frontend/static'.length);
    }
    return `/docs-catalog/${resolvedUrl.pathname.replace(/^\/+/, '')}`;
  }

  function extractHeadings(markdown: string): TocHeading[] {
    const found: TocHeading[] = [];
    let inFence = false;
    for (const line of markdown.split(/\r?\n/)) {
      if (line.trim().startsWith('```')) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const match = line.match(/^(#{2,4})\s+(.+)$/);
      if (!match) continue;
      const level = match[1]?.length || 2;
      const title = stripMarkdown(match[2] || '');
      found.push({ level, title, id: slugify(title) });
    }
    return found;
  }

  function resolvePagerTarget(currentPath: string, nav: DocNavTarget | null): { label: string; docId: string } | null {
    if (!nav) return null;
    const resolved = resolveDocLink(currentPath, nav.href);
    return resolved.type === 'internal-doc' ? { label: nav.label, docId: resolved.docId } : null;
  }

  async function renderMarkdown(doc: DocEntry, markdown: string): Promise<string> {
    const preparedMarkdown = markdown.replace(
      /((?:\.\.\/)+)frontend\/static\//g,
      '/',
    );
    const lines = preparedMarkdown.split(/\r?\n/);
    const firstContentIndex = lines.findIndex((line) => line.trim().length > 0);
    const firstHeading = firstContentIndex >= 0 ? lines[firstContentIndex]?.match(/^#\s+(.+)$/) : null;
    if (firstHeading && stripMarkdown(firstHeading[1] || '').toLocaleLowerCase() === doc.title.toLocaleLowerCase()) {
      lines.splice(firstContentIndex, 1);
    }
    const articleMarkdown = lines.join('\n');

    const renderer = new marked.Renderer();

    renderer.heading = function (token) {
      const textHtml = this.parser.parseInline(token.tokens);
      const id = slugify(stripMarkdown(token.text));
      return `<h${token.depth} id="${id}">${textHtml}</h${token.depth}>`;
    };

    renderer.link = function (token) {
      const textHtml = this.parser.parseInline(token.tokens);
      const resolved = resolveDocLink(doc.path, token.href || '');
      if (resolved.type === 'internal-doc') {
        return `<a href="${resolved.href}" data-doc-link="1">${textHtml}</a>`;
      }
      if (resolved.type === 'site-route') {
        return `<a href="${resolved.href}">${textHtml}</a>`;
      }
      if (resolved.type === 'anchor') {
        return `<a href="${resolved.href}">${textHtml}</a>`;
      }
      if (resolved.type === 'local-path') {
        return `<code>${textHtml}</code>`;
      }
      return `<a href="${resolved.href}" target="_blank" rel="noreferrer">${textHtml}</a>`;
    };

    renderer.image = function (token) {
      const src = resolveImageSrc(doc.path, token.href || '');
      if (!src) return `<span class="docs-image-missing">${stripMarkdown(token.text || 'image')}</span>`;
      const alt = stripMarkdown(token.text || '');
      const title = token.title ? ` title="${token.title}"` : '';
      return `<img src="${src}" alt="${alt}" loading="lazy"${title}>`;
    };

    return sanitizeRenderedHtml(marked.parse(articleMarkdown, {
      renderer,
      gfm: true,
      breaks: false,
    }) as string);
  }

  async function loadManifest() {
    isLoadingManifest = true;
    loadError = '';
    try {
      const response = await fetch('/docs-catalog/manifest.json', { cache: 'no-store' });
      if (!response.ok) throw new Error(`manifest request failed: ${response.status}`);
      manifest = decodeDocsManifest(await readJsonUnknown(response));
    } catch (error) {
      loadError = `Failed to load docs catalog: ${errorMessage(error)}`;
    } finally {
      isLoadingManifest = false;
    }
  }

  async function loadDoc(docId: string) {
    if (!manifest) return;
    const doc = getDocById(docId);
    if (!doc) {
      loadError = `Unknown document: ${docId}`;
      return;
    }

    isLoadingDoc = true;
    loadError = '';

    try {
      const response = await fetch(`/docs-catalog/${doc.path}`, { cache: 'no-store' });
      if (!response.ok) throw new Error(`document request failed: ${response.status}`);
      const rawMarkdown = await response.text();
      const firstFilteredLines = rawMarkdown.split(/\r?\n/);
      const h1Idx = firstFilteredLines.findIndex((line) => line.trim().length > 0);
      const h1Match = h1Idx >= 0 ? firstFilteredLines[h1Idx]?.match(/^#\s+(.+)$/) : null;
      if (h1Match && stripMarkdown(h1Match[1] || '').toLocaleLowerCase() === doc.title.toLocaleLowerCase()) {
        firstFilteredLines.splice(h1Idx, 1);
      }
      currentDoc = doc;
      currentDocId = doc.id;
      const source = firstFilteredLines.join('\n');
      const glossary = doc.id === 'glossary' ? parseGlossary(source) : null;
      const prepared = prepareInstitutionalMarkdown(glossary?.intro ?? source);
      const content = glossary ? prepareInstitutionalMarkdown(glossary.reference).markdown : prepared.markdown;
      // The document header and chapter links have their own controls. Render only the author’s introduction here.
      glossaryIntro = glossary ? await renderMarkdown(doc, prepared.markdown) : '';
      terms = glossary?.terms ?? [];
      prevNav = resolvePagerTarget(doc.path, prepared.prevLink);
      nextNav = resolvePagerTarget(doc.path, prepared.nextLink);
      headings = extractHeadings(content);
      renderedHtml = await renderMarkdown(doc, content);
    } catch (error) {
      loadError = `Failed to load document: ${errorMessage(error)}`;
      renderedHtml = '';
      glossaryIntro = '';
      headings = [];
      terms = [];
    } finally {
      isLoadingDoc = false;
    }
  }

  async function openDoc(docId: string, replaceState = false) {
    isNavOpen = false;
    await goto(`/docs?doc=${encodeURIComponent(docId)}`, {
      replaceState,
      reset: false,
    });
  }

  async function handleArticleClick(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const anchor = target.closest('a[data-doc-link="1"]');
    if (!(anchor instanceof HTMLAnchorElement)) return;
    event.preventDefault();
    const href = anchor.getAttribute('href');
    if (!href) return;
    await goto(href, {
      reset: false,
    });
  }

  const visibleSections = $derived.by(() => {
    if (!manifest) return [] as DocSection[];
    const baseSections = manifest.sections.filter((section) => section.kind === 'live');

    if (!searchQuery.trim()) return baseSections;

    const query = searchQuery.trim().toLowerCase();
    return baseSections
      .map((section) => ({
        ...section,
        items: section.items.filter((item) =>
          [
            sidebarLabel(item),
            item.title,
            item.summary,
            item.path,
            item.sectionTitle,
            item.role,
            item.status,
          ].join(' ').toLowerCase().includes(query),
        ),
      }))
      .filter((section) => section.items.length > 0);
  });

  const currentSection = $derived.by<DocSection | null>(() => {
    if (!manifest || !currentDoc) return null;
    const activeDoc = currentDoc;
    return manifest.sections.find((section) => section.id === activeDoc.sectionId) || null;
  });

  onMount(async () => {
    await loadManifest();
    if (!browser || !manifest) return;

    const initialDocId = getDocById(requestedDocId) ? requestedDocId : 'readme';
    if (!page.url.searchParams.get('doc')) {
      await openDoc(initialDocId, true);
      return;
    }
    await loadDoc(initialDocId);
  });

  $effect(() => {
    if (!manifest || !browser) return;
    const nextDocId = getDocById(requestedDocId) ? requestedDocId : 'readme';
    if (nextDocId !== currentDocId && !isLoadingDoc) {
      void loadDoc(nextDocId);
    }
  });

  $effect(() => {
    if (!articleElement) return;
    const node = articleElement;
    node.addEventListener('click', handleArticleClick);
    return () => {
      node.removeEventListener('click', handleArticleClick);
    };
  });

  $effect(() => {
    if (!articleElement || !renderedHtml) return;
    activeMarginNote = null;
    enhanceMathElements(articleElement);
    enhanceMermaidDiagrams(articleElement);
    enhanceInteractiveWidgets(articleElement);
    return bindMarginNotes(articleElement, (note) => {
      activeMarginNote = note;
    });
  });
</script>

{#snippet docHeader(doc: DocEntry)}
  <header class="doc-header">
    <div class="doc-meta-row">
      {#if doc.id === 'glossary'}
        <span class="glossary-mark">Glossary</span>
      {:else if currentSection}
        <span class="doc-section">{currentSection.title}</span>
      {/if}
      <a href={`/docs-catalog/${doc.path}`} target="_blank" rel="noreferrer" class="raw-link">
        <ExternalLink size={12} />
        <span>Markdown</span>
      </a>
    </div>
    <h1 class="doc-title">{doc.title}</h1>
  </header>
{/snippet}

<div class="docs-shell" class:glossary-doc={requestedDocId === 'glossary'} data-testid="docs-shell">
  <button
    type="button"
    class:open={isNavOpen}
    class="docs-backdrop"
    aria-label="Close docs navigation"
    onclick={() => (isNavOpen = false)}
  ></button>

  <aside class:open={isNavOpen} class="docs-sidebar">
    <div class="sidebar-top">
      <label class="search-field" aria-label="Search docs">
        <Search size={14} />
        <input
          data-testid="docs-search"
          type="search"
          bind:value={searchQuery}
          placeholder="Search documentation..."
        />
      </label>
      <button class="mobile-close" type="button" aria-label="Close docs navigation" onclick={() => (isNavOpen = false)}>
        <X size={16} />
      </button>
    </div>

    {#if manifest}
      <nav class="sidebar-nav">
        {#each visibleSections as section}
          <section class="sidebar-section" data-testid={`section-${section.id}`}>
            <div class="section-label">{section.title}</div>
            <div class="doc-list">
              {#each section.items as doc}
                <button
                  data-testid={`doc-link-${doc.id.replaceAll('/', '-')}`}
                  class="doc-link"
                  class:active={currentDocId === doc.id}
                  onclick={() => openDoc(doc.id)}
                >
                  <span class="doc-link-title">{sidebarLabel(doc)}</span>
                </button>
              {/each}
            </div>
          </section>
        {/each}
      </nav>
    {/if}
  </aside>

  <main class="docs-main">
    <div class="mobile-toolbar">
      <button class="catalog-button" type="button" data-testid="docs-nav-toggle" onclick={() => (isNavOpen = true)}>
        <Menu size={16} />
        <span>Browse docs</span>
      </button>
      {#if currentDoc}
        <span class="mobile-current-doc">{currentDoc.title}</span>
      {/if}
    </div>

    {#if loadError}
      <div class="state-box error" data-testid="docs-error">{loadError}</div>
    {:else if isLoadingManifest || isLoadingDoc || !currentDoc}
      <div class="state-box loading" data-testid="docs-loading">Loading docs...</div>
    {:else}
      <div class="docs-layout">
        {#if terms.length}
          <div class="glossary-intro">
            {@render docHeader(currentDoc)}
            {#if glossaryIntro}
              <div class="glossary-lead">{@html glossaryIntro}</div>
            {/if}
            <Glossary {terms} referenceId={headings[0]?.id ?? 'terms'} />
          </div>
        {/if}
        <article class="docs-article-wrap">
          {#if !terms.length}
            {@render docHeader(currentDoc)}
          {/if}

          <div
            bind:this={articleElement}
            class="markdown-body"
            data-testid="docs-article"
          >
            {@html renderedHtml}
          </div>

          {#if prevNav || nextNav}
            <nav class="docs-chapter-pager" aria-label="Chapter pagination">
              {#if prevNav}
                <button type="button" class="docs-pager-card is-prev" onclick={() => prevNav && openDoc(prevNav.docId)}>
                  <span class="docs-pager-dir">← Previous</span>
                  <span class="docs-pager-label">{prevNav.label}</span>
                </button>
              {/if}
              {#if nextNav}
                <button type="button" class="docs-pager-card is-next" onclick={() => nextNav && openDoc(nextNav.docId)}>
                  <span class="docs-pager-dir">Next →</span>
                  <span class="docs-pager-label">{nextNav.label}</span>
                </button>
              {/if}
            </nav>
          {/if}
        </article>

        <aside class="toc-rail">
          {#if activeMarginNote}
            <div class="margin-note-card" aria-live="polite">
              <div class="margin-note-head">
                <span class="margin-note-tag">{activeMarginNote.tag}</span>
                <button
                  type="button"
                  class="margin-note-close"
                  aria-label="Dismiss margin note"
                  onclick={() => (activeMarginNote = null)}
                >
                  ×
                </button>
              </div>
              <div class="margin-note-title">{activeMarginNote.title}</div>
              <p class="margin-note-body">{activeMarginNote.body}</p>
            </div>
          {/if}

          {#if headings.length > 0}
            <div class="toc-card">
              <div class="toc-heading">On this page</div>
              <nav class="toc-list">
                {#each headings as heading}
                  <a class={`toc-link level-${heading.level}`} href={`#${heading.id}`}>
                    {heading.title}
                  </a>
                {/each}
              </nav>
            </div>
          {/if}
        </aside>
      </div>
    {/if}
  </main>

  {#if requestedDocId !== 'glossary'}
    <DocsFloatingGraph docId={currentDocId || requestedDocId} />
  {/if}
</div>

<style>
  .docs-shell {
    display: grid;
    grid-template-columns: 268px minmax(0, 1fr);
    min-height: calc(100dvh - 64px);
    background: #ffffff;
    color: #000000;
    font-family: 'Geist', 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
    -webkit-font-smoothing: antialiased;
  }

  .docs-sidebar {
    position: sticky;
    top: 64px;
    align-self: start;
    height: calc(100dvh - 64px);
    box-sizing: border-box;
    overflow-y: auto;
    border-right: 1px solid #eaeaea;
    background: #fafafa;
    padding: 20px 16px 36px;
  }

  .sidebar-top {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 18px;
  }

  .mobile-close {
    display: none;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border: 1px solid #e5e5e5;
    border-radius: 6px;
    background: #ffffff;
    color: #000000;
  }

  .search-field {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 10px;
    border-radius: 6px;
    border: 1px solid #e5e5e5;
    background: #ffffff;
    color: #737373;
  }

  .search-field input {
    width: 100%;
    border: none;
    outline: none;
    background: transparent;
    color: #000000;
    font-size: 0.8125rem;
  }

  .search-field input::placeholder {
    color: #a3a3a3;
  }

  .sidebar-nav,
  .doc-list {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .sidebar-section + .sidebar-section {
    margin-top: 20px;
  }

  .section-label {
    font-size: 0.8125rem;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: #000000;
    margin-bottom: 6px;
    padding: 0 10px;
  }

  .doc-link {
    width: 100%;
    padding: 6px 10px;
    border: 0;
    background: transparent;
    color: #525252;
    border-radius: 6px;
    text-align: left;
    cursor: pointer;
    transition: background 100ms ease, color 100ms ease;
  }

  .doc-link:hover {
    background: #f2f2f2;
    color: #000000;
  }

  .doc-link.active {
    background: #ececec;
    color: #000000;
    font-weight: 500;
  }

  .doc-link-title {
    display: block;
    font-size: 0.84375rem;
    line-height: 1.35;
  }

  .docs-main {
    min-width: 0;
    padding: 48px 56px 96px;
  }

  .mobile-toolbar {
    display: none;
  }

  .catalog-button {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    border: 1px solid #e5e5e5;
    background: #ffffff;
    color: #000000;
    border-radius: 6px;
    padding: 7px 11px;
    font: inherit;
    font-size: 0.8125rem;
    font-weight: 500;
  }

  .mobile-current-doc {
    min-width: 0;
    color: #737373;
    font-size: 0.8125rem;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .state-box {
    padding: 14px 16px;
    border: 1px solid #eaeaea;
    background: #fafafa;
    color: #525252;
    font-size: 0.875rem;
  }

  .state-box.error {
    color: #000000;
    border-color: #000000;
  }

  .docs-layout {
    display: grid;
    grid-template-columns: minmax(0, 720px) 216px;
    justify-content: center;
    gap: 64px;
    align-items: start;
  }

  .docs-article-wrap {
    min-width: 0;
  }

  .doc-header {
    margin-bottom: 32px;
    padding-bottom: 24px;
    border-bottom: 1px solid #eaeaea;
  }

  .doc-meta-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 12px;
  }

  .doc-section {
    font-size: 0.78rem;
    font-weight: 500;
    color: #737373;
  }

  .doc-title {
    margin: 0;
    color: #000000;
    font-size: clamp(1.9rem, 2.8vw, 2.45rem);
    font-weight: 600;
    letter-spacing: -0.04em;
    line-height: 1.1;
    text-wrap: balance;
  }

  .raw-link {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: #737373;
    font-size: 0.75rem;
    text-decoration: none;
  }

  .raw-link:hover {
    color: #000000;
  }

  .toc-rail {
    position: sticky;
    top: 96px;
  }

  .toc-card {
    padding-left: 16px;
    border-left: 1px solid #eaeaea;
  }

  .toc-heading {
    font-size: 0.78rem;
    font-weight: 600;
    color: #000000;
    margin-bottom: 10px;
  }

  .toc-list {
    display: flex;
    flex-direction: column;
    gap: 7px;
  }

  .toc-link {
    color: #737373;
    text-decoration: none;
    font-size: 0.78rem;
    line-height: 1.38;
  }

  .toc-link.level-3 {
    padding-left: 10px;
  }

  .toc-link.level-4 {
    padding-left: 20px;
  }

  .toc-link:hover {
    color: #000000;
  }

  .margin-note-card {
    margin-bottom: 20px;
    padding: 12px 14px;
    background: #fafafa;
    border: 1px solid #e5e5e5;
    border-left: 2px solid #000000;
  }

  .margin-note-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 4px;
  }

  .margin-note-tag {
    font: 600 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    letter-spacing: 0.06em;
    color: #737373;
  }

  .margin-note-close {
    border: 0;
    background: transparent;
    color: #737373;
    font-size: 13px;
    line-height: 1;
    padding: 0;
    cursor: pointer;
  }

  .margin-note-title {
    font-size: 0.8rem;
    font-weight: 600;
    color: #000000;
    margin-bottom: 4px;
  }

  .margin-note-body {
    margin: 0;
    font-size: 0.76rem;
    line-height: 1.48;
    color: #404040;
  }

  .markdown-body {
    max-width: 720px;
    color: #171717;
  }

  .markdown-body :global(h1) {
    font-size: 2rem;
    font-weight: 600;
    letter-spacing: -0.04em;
    line-height: 1.12;
    margin: 0 0 1rem;
    color: #000000;
  }

  .markdown-body :global(h2) {
    font-size: 1.5rem;
    font-weight: 600;
    letter-spacing: -0.03em;
    line-height: 1.25;
    margin: 3rem 0 1rem;
    padding-top: 1.75rem;
    border-top: 1px solid #eaeaea;
    color: #000000;
  }

  .markdown-body > :global(h2:first-child) {
    margin-top: 0;
    padding-top: 0;
    border-top: 0;
  }

  .markdown-body :global(h1 code),
  .markdown-body :global(h2 code),
  .markdown-body :global(h3 code),
  .markdown-body :global(h4 code) {
    padding: 0;
    background: transparent;
    font-family: inherit;
    font-size: inherit;
    font-weight: inherit;
    letter-spacing: inherit;
  }

  .markdown-body :global(h3) {
    font-size: 1.125rem;
    font-weight: 600;
    letter-spacing: -0.02em;
    line-height: 1.32;
    margin: 2rem 0 0.65rem;
    color: #000000;
  }

  .markdown-body :global(h4) {
    font-size: 0.96rem;
    font-weight: 600;
    line-height: 1.35;
    margin: 1.4rem 0 0.5rem;
    color: #000000;
  }

  .markdown-body :global(p),
  .markdown-body :global(li) {
    color: #171717;
    line-height: 1.68;
    font-size: 1rem;
  }

  .markdown-body :global(li + li) {
    margin-top: 0.35rem;
  }

  .markdown-body :global(strong) {
    color: #000000;
    font-weight: 600;
  }

  .markdown-body :global(a) {
    color: #000000;
    font-weight: 450;
    text-decoration: underline;
    text-decoration-color: #a3a3a3;
    text-underline-offset: 3px;
  }

  .markdown-body :global(a:hover) {
    text-decoration-color: #000000;
  }

  .markdown-body :global(ul),
  .markdown-body :global(ol) {
    padding-left: 1.35rem;
  }

  .markdown-body :global(code) {
    padding: 0.14rem 0.36rem;
    border-radius: 4px;
    background: #f3f3f3;
    color: #000000;
    font-size: 0.85em;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }

  .markdown-body :global(pre) {
    margin: 1.5rem 0;
    padding: 16px 18px;
    border-radius: 6px;
    overflow-x: auto;
    border: 1px solid #eaeaea;
    background: #fafafa;
  }

  .markdown-body :global(pre code) {
    padding: 0;
    background: transparent;
    color: #171717;
    font-size: 0.78rem;
    line-height: 1.6;
  }

  .markdown-body :global(blockquote) {
    margin: 1.75rem 0;
    padding: 2px 0 2px 20px;
    border-left: 2px solid #000000;
    background: transparent;
    color: #404040;
  }

  .markdown-body :global(blockquote p) {
    margin: 0;
    font-size: 0.96rem;
    line-height: 1.65;
  }

  .markdown-body :global(table) {
    display: block;
    width: 100%;
    max-width: 100%;
    overflow-x: auto;
    overscroll-behavior-inline: contain;
    border-collapse: collapse;
    margin: 1.85rem 0;
    font-size: 0.875rem;
    line-height: 1.48;
  }

  .markdown-body :global(th) {
    padding: 10px 14px 10px 0;
    border-bottom: 1px solid #000000;
    text-align: left;
    font-size: 0.8rem;
    font-weight: 600;
    color: #000000;
    background: transparent;
  }

  .markdown-body :global(td) {
    padding: 11px 14px 11px 0;
    border-bottom: 1px solid #eaeaea;
    text-align: left;
    vertical-align: top;
    color: #262626;
  }

  .markdown-body :global(td:first-child) {
    color: #000000;
    font-weight: 500;
  }

  .markdown-body :global(th:last-child),
  .markdown-body :global(td:last-child) {
    padding-right: 0;
  }

  .markdown-body :global(img) {
    max-width: 100%;
    height: auto;
    margin: 1.4rem 0;
  }

  .markdown-body :global(hr) {
    display: none;
  }

  .docs-image-missing {
    display: inline-block;
    margin: 0.5rem 0;
    color: #71717a;
    font-size: 0.84rem;
  }

  .docs-backdrop {
    display: none;
    border: 0;
    padding: 0;
    cursor: default;
  }

  @media (max-width: 1180px) {
    .docs-layout {
      grid-template-columns: minmax(0, 1fr);
    }

    .toc-rail {
      display: none;
    }
  }

  @media (max-width: 980px) {
    .docs-shell {
      grid-template-columns: 1fr;
    }

    .docs-sidebar {
      position: fixed;
      top: 64px;
      left: 0;
      z-index: 40;
      width: min(320px, 86vw);
      height: calc(100dvh - 64px);
      max-height: calc(100dvh - 64px);
      overscroll-behavior: contain;
      border-right: 1px solid #e5e7eb;
      background: #fafafa;
      transform: translateX(-105%);
      visibility: hidden;
      pointer-events: none;
      transition: transform 180ms ease, visibility 180ms ease;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.12);
    }

    .docs-sidebar.open {
      transform: translateX(0);
      visibility: visible;
      pointer-events: auto;
    }

    .mobile-close {
      display: inline-flex;
    }

    .docs-backdrop {
      position: fixed;
      top: 64px;
      right: 0;
      left: 0;
      height: calc(100dvh - 64px);
      z-index: 30;
      background: rgba(0, 0, 0, 0.25);
    }

    .docs-backdrop.open {
      display: block;
    }

    .docs-main {
      padding: 24px 20px 48px;
    }

    .mobile-toolbar {
      display: flex;
      align-items: center;
      gap: 12px;
      margin-bottom: 18px;
    }

    :global(html:has(.docs-sidebar.open)) {
      overflow: hidden;
    }

    :global(html:has(.docs-sidebar.open) .docs-floating-stage) {
      display: none;
    }
  }

  @media (max-width: 760px) {
    .markdown-body :global(table) {
      display: block;
      overflow-x: auto;
    }
  }

  @media (max-width: 640px) {
    .doc-title {
      font-size: 1.75rem;
    }
  }

  .glossary-intro {
    grid-column: 1 / -1;
    min-width: 0;
  }

  .glossary-intro .doc-header {
    border: none;
    padding-bottom: 0;
    margin-bottom: 28px;
  }

  .glossary-intro .doc-meta-row { margin-bottom: 32px; }
  .glossary-lead {
    max-width: 70ch;
    margin-bottom: 24px;
    line-height: 1.6;
    color: #4a4953;
  }
  .glossary-lead :global(p) { margin: 0; }
  .glossary-lead :global(a) { color: #6b16c9; text-underline-offset: 3px; }
  .glossary-intro .doc-title {
    font-size: clamp(2.35rem, 4vw, 3.15rem);
    font-weight: 500;
    letter-spacing: -.045em;
  }

  .glossary-mark {
    background: linear-gradient(135deg, #791bfc 6px, #2f0c59 6px calc(100% - 6px), #791bfc calc(100% - 6px));
    color: #fff;
    border-radius: 3px;
    padding: 10px 15px;
    text-transform: uppercase;
    font: 500 .875rem/1.1 ui-monospace, SFMono-Regular, Menlo, monospace;
  }

  .glossary-doc .markdown-body :global(:is(h2, h3, h4)) { scroll-margin-top: 86px; }

  @media (prefers-color-scheme: dark) {
    .glossary-doc {
      color-scheme: dark;
      background: #08070d;
      color: #f9f9fb;
    }
    .glossary-doc :is(.docs-sidebar, .state-box, .margin-note-card) {
      background: #0f0e16;
      border-color: #282631;
    }
    .glossary-doc .margin-note-card { border-left-color: #bd96ff; }
    .glossary-doc :is(.margin-note-tag, .margin-note-close) { color: #b4b2bf; }
    .glossary-doc .margin-note-title { color: #f9f9fb; }
    .glossary-doc :is(.margin-note-body, .glossary-lead) { color: #c1bfcb; }
    .glossary-doc :is(.search-field, .catalog-button, .mobile-close) {
      background: #15141d;
      border-color: #34323d;
      color: #ecebf2;
    }
    .glossary-doc :is(.mobile-current-doc, .state-box, .raw-link, .toc-link, .doc-link, .docs-pager-dir) {
      color: #b4b2bf;
    }
    .glossary-doc :is(.section-label, .doc-title, .toc-heading, .docs-pager-label, .search-field input, .raw-link:hover, .toc-link:hover) {
      color: #f9f9fb;
    }
    .glossary-doc :is(.doc-link.active, .doc-link:hover) {
      background: #24212f;
      color: #fff;
    }
    .glossary-doc :is(.toc-card, .docs-chapter-pager),
    .glossary-doc .markdown-body :global(:is(h2, td, th)) { border-color: #34323d; }
    .glossary-doc .markdown-body,
    .glossary-doc .markdown-body :global(:is(p, li, td)) { color: #c1bfcb; }
    .glossary-doc .markdown-body :global(:is(h2, h3, h4, th, strong, td:first-child)) { color: #f9f9fb; }
    .glossary-doc :is(.markdown-body, .glossary-lead) :global(a) { color: #caa8ff; }
    .glossary-doc .markdown-body :global(a:hover) { text-decoration-color: currentColor; }
    .glossary-doc .markdown-body :global(code) { color: #e8e4ef; background: #211e2c; }
    .glossary-doc .markdown-body :global(.docs-math-inline-rendered),
    .glossary-doc .markdown-body :global(.docs-math-inline-rendered *) { color: #e8e4ef; }
  }
</style>
