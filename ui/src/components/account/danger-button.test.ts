import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = join(import.meta.dir, '../..');
const read = (path: string): string => readFileSync(join(src, path), 'utf8');
/** The styles of the wallet in the order in which it loads them. */
const css = [...read('bootstrap.tsx').matchAll(/import '\.\/(styles\/[^']+\.css)'/g)].map(match => read(match[1]!)).join('\n')
  .replace(/\/\*.*?\*\//gs, '');

/** What the browser takes for an enabled button under the pointer: the stronger selector, then the later one. */
function hovered(classes: string[], property: string): string {
  let best = { weight: 0, value: '' };
  for (const [, selectors = '', body = ''] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const value = new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+)`).exec(body)?.[1];
    if (!value) continue;
    // `:is(.danger, …)` also matches by its first class. Its commas do not separate selectors.
    for (const selector of selectors.replace(/:is\((\.[\w-]+),[^)]*\)/g, '$1').split(',').map(part => part.trim())) {
      const names = /^((?:\.[\w-]+)+)$/.exec(selector.replace(/:hover|:not\(:disabled\)/g, ''))?.[1]?.slice(1).split('.');
      const weight = selector.match(/\.|:hover|:disabled/g)?.length ?? 0;
      if (names?.every(name => classes.includes(name)) && weight >= best.weight) best = { weight, value };
    }
  }
  return best.value;
}

test('a danger button never takes the fill of the money button, plain or under the pointer', () => {
  const unreadable: string[] = [];
  let checked = 0;
  for (const path of new Bun.Glob('**/*.tsx').scanSync(src)) {
    for (const [, list = ''] of read(path).matchAll(/className="(btn[^"]*\bdanger\b[^"]*)"/g)) {
      checked++;
      const classes = list.split(' ');
      // The press that confirms is white on red, every other one has plain letters.
      expect(hovered(classes, 'color')).toBe(classes.includes('primary') ? '#fff' : 'var(--ink)');
      if (hovered(classes, 'background') === 'var(--accent-fill)') unreadable.push(`${path}: ${list}`);
    }
  }
  expect(checked).toBeGreaterThan(5);
  expect(unreadable.sort()).toEqual([]);
});
