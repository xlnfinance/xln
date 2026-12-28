export interface GlossaryTerm {
  title: string;
  id: string;
  definition: string;
  related: { title: string; id: string }[];
}

/** Doc headings and glossary links share one fragment convention. */
export function slugify(value: string): string {
  return value.toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[\x60*_]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

/** Read plain text from the same file as the downloadable Markdown. Leave tables to the docs renderer. */
export function parseGlossary(source: string) {
  const text = source.replace(/\r\n/g, '\n');
  const start = /^## Terms[ \t]*$/m.exec(text);
  if (!start) throw new Error('Missing glossary terms');
  const afterHeading = text.slice(start.index + start[0].length);
  const end = afterHeading.search(/^## /m);
  if (end < 0) throw new Error('Missing glossary reference');
  const entries = afterHeading.slice(0, end).trim().split(/^### /m);
  if (entries.shift() || !entries.length) throw new Error('Expected glossary entries');

  const ids = new Map<string, string>();
  const terms: GlossaryTerm[] = entries.map(block => {
    const [title = '', definition = '', links = '', ...extra] = block.trim().split(/\n[ \t]*\n+/);
    const id = slugify(title);
    if (!id || id === 'terms' || ids.has(id) || !definition || !links.startsWith('**Related** ') || extra.length) {
      throw new Error('Invalid or duplicate glossary term ' + title);
    }
    ids.set(id, title);
    const related = links.slice('**Related** '.length).split(/\s*·\s*/).map(link => {
      const match = /^\[([^\]]+)\]\(#([^\s)]+)\)$/.exec(link);
      if (!match?.[1] || !match[2]) throw new Error('Invalid glossary link in ' + title);
      return { title: match[1], id: match[2] };
    });
    return { title, id, definition: definition.replace(/\s+/g, ' '), related };
  });
  for (const term of terms) {
    for (const link of term.related) {
      if (ids.get(link.id) !== link.title || link.id === term.id) {
        throw new Error('Invalid link from ' + term.title + ' to ' + link.title);
      }
    }
  }
  return { terms, intro: text.slice(0, start.index), reference: afterHeading.slice(end) };
}

export function glossaryMatches(terms: readonly GlossaryTerm[], query: string) {
  const words = query.toLowerCase().trim().split(/\s+/);
  if (!words[0]) return terms;
  return terms.filter(term => {
    const text = (term.title + ' ' + term.definition).toLowerCase();
    return words.every(word => text.includes(word));
  });
}

export function firstTerms(terms: readonly GlossaryTerm[]) {
  const index = new Map<string, string>();
  for (const { title, id } of terms) {
    const first = title.charAt(0).toUpperCase();
    const initial = /^[A-Z]$/.test(first) ? first : '#';
    if (!index.has(initial)) index.set(initial, id);
  }
  return index;
}
