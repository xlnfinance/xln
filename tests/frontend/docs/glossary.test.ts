import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { firstTerms, glossaryMatches, parseGlossary, slugify } from '../../../frontend/src/lib/docs/glossary';

const markdown = readFileSync(new URL('../../../docs/glossary.md', import.meta.url), 'utf8');
const { terms, reference } = parseGlossary(markdown);

test('every published term has a unique anchor and its related links reach the named entries', () => {
  const entries = new Map(terms.map(term => [term.id, term.title]));
  expect(entries.size).toBe(terms.length);
  expect(entries.get('account')).toBe('Account');
  expect(entries.get('credit-limit')).toBe('Credit limit');
  for (const term of terms) {
    expect(term.definition.trim().length).toBeGreaterThan(0);
    expect(term.related.length).toBeGreaterThan(0);
    expect(new Set(term.related.map(link => link.id)).size).toBe(term.related.length);
    for (const link of term.related) {
      expect(entries.get(link.id)).toBe(link.title);
      expect(link.id).not.toBe(term.id);
    }
  }
  expect(reference).toMatch(/^## Part I\b/);
  expect(reference).toContain('## Part II');
  for (const match of reference.matchAll(/^#{2,4} (.+)$/gm)) {
    expect(entries.has(slugify(match[1] ?? ''))).toBe(false);
  }
});

test('the glossary index points to the first entry in each group, including numeric terms', () => {
  const index = firstTerms(terms);
  expect(index.get('A')).toBe(terms.find(term => /^a/i.test(term.title))?.id);
  expect(index.get('#')).toBe(terms.find(term => !/^[a-z]/i.test(term.title))?.id);
  expect(slugify('1/1 operator')).toBe('11-operator');
});

test('search finds terms and definitions independent of case and whitespace', () => {
  expect(glossaryMatches(terms, '  CREDIT   limit ').some(term => term.id === 'credit-limit')).toBe(true);
  const account = terms.find(term => term.id === 'account');
  if (!account) throw new Error('Missing Account');
  expect(glossaryMatches(terms, account.definition.toUpperCase())).toContain(account);
  expect(glossaryMatches(terms, '   ')).toEqual(terms);
  expect(glossaryMatches(terms, 'xyz-no-such-term')).toEqual([]);
});

test('familiar financial terms lead to the broader JEA role without introducing separate primitives', () => {
  const examples = [
    ['blockchain', 'Jurisdiction'], ['blockchains', 'Jurisdiction'], ['Rollup', 'Jurisdiction'],
    ['companies', 'Entity'], ['signing policies', 'Board'], ['reserve-credit bound', 'Reserve–credit bound'],
    ['DAO', 'Entity'], ['DAOs', 'Entity'], ['clearinghouse', 'Entity'],
    ['channel', 'Account'], ['channels', 'Account'], [' payment  channel ', 'Account'],
    ['state channels', 'Account'], ['overdraft', 'Credit limit'], ['escrow', 'Collateral'],
  ] as const;
  for (const [query, expected] of examples) {
    expect(glossaryMatches(terms, query)[0]?.title).toBe(expected);
  }
  expect(terms.find(term => term.id === 'jea')?.related.map(link => link.id)).toEqual(['jurisdiction', 'entity', 'account', 'rjea']);
});
