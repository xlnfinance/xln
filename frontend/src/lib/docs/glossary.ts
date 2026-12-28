export interface GlossaryTerm {
  title: string;
  id: string;
  definition: string;
  examples: string[];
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
    const [title = '', definition = '', ...details] = block.trim().split(/\n[ \t]*\n+/);
    const examples = details[0]?.startsWith('**Examples** ')
      ? details.shift()?.slice('**Examples** '.length).split(' · ') ?? []
      : [];
    const [links = '', ...extra] = details;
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
    return { title, id, examples, definition: definition.replace(/\s+/g, ' '), related };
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

const searchable = (text: string) => text.toLowerCase().replace(/[‐‑–—]/g, '-').trim().replace(/\s+/g, ' ');

export function glossaryMatches(terms: readonly GlossaryTerm[], query: string) {
  const phrase = searchable(query);
  if (!phrase) return terms;
  const words = phrase.split(' ');
  const roles: GlossaryTerm[] = [];
  const other: GlossaryTerm[] = [];
  for (const term of terms) {
    const title = searchable(term.title);
    // A reader looking up a familiar role should land on its XLN name before incidental mentions.
    const named = term.examples.some(example => {
      const name = searchable(example);
      const plural = /[^aeiou]y$/.test(name) ? name.slice(0, -1) + 'ies' : name + 's';
      return [name, plural].some(value => value === phrase || value.endsWith(' ' + phrase));
    });
    if (title === phrase || named) roles.push(term);
    else {
      const text = searchable([title, term.definition, ...term.examples].join(' '));
      if (words.every(word => text.includes(word))) other.push(term);
    }
  }
  return roles.concat(other);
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
