import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The only sizes the wallet may use, in pixels. A new screen picks the nearest step; a new step is a design decision. */
const TEXT = [11, 12, 13, 14, 16, 20, 24, 32, 40];
const SPACE = [0, 1, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40];
const RADIUS = [0, 2, 4, 8, 12, 16, 24, 999];
/** Above the last step a number is room left for something, such as a tab bar, not a distance between two things. */
const LAST_SPACE = Math.max(...SPACE);

const SOURCE = join(import.meta.dir, '..');
const CSS_RULE = /(?<![\w-])((?:row-|column-)?gap|padding[\w-]*|margin[\w-]*|border[\w-]*radius|font-size|font)\s*:\s*([^;}]+)/g;
const INLINE_RULE = /\b(rowGap|columnGap|gap|padding[A-Za-z]*|margin[A-Za-z]*|border[A-Za-z]*Radius|fontSize)\s*:\s*('[^']*'|"[^"]*"|-?[\d.]+)/g;

const pixels = (value: string): number[] => [...value.matchAll(/(?<![\w.])-?(\d*\.?\d+)px/g)].map(match => Number(match[1]));

function offScale(property: string, value: string): number[] {
  const sizes = pixels(value);
  if (/^font/.test(property)) {
    // `font: 600 14px/20px` names the text size first. A fluid size starts on the scale and grows with the screen.
    return sizes.slice(0, 1).filter(size => !TEXT.includes(size));
  }
  if (/radius/i.test(property)) return sizes.filter(size => !RADIUS.includes(size));
  return sizes.filter(size => size <= LAST_SPACE && !SPACE.includes(size));
}

const lineOf = (text: string, index: number): number => text.slice(0, index).split('\n').length;

function strayCss(text: string): string[] {
  const source = text.replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ' '));
  return [...source.matchAll(CSS_RULE)].flatMap(match => {
    const [rule, property = '', value = ''] = match;
    return offScale(property, value).length ? [`${lineOf(source, match.index)}: ${rule.trim()}`] : [];
  });
}

function strayInline(text: string): string[] {
  return [...text.matchAll(INLINE_RULE)].flatMap(match => {
    const [rule, property = '', value = ''] = match;
    return offScale(property, /^['"]/.test(value) ? value : `${value}px`).length ? [`${lineOf(text, match.index)}: ${rule}`] : [];
  });
}

const strayIn = (pattern: string, find: (text: string) => string[]): string[] =>
  [...new Bun.Glob(pattern).scanSync(SOURCE)]
    .filter(file => !file.includes('.test.'))
    .sort()
    .flatMap(file => find(readFileSync(join(SOURCE, file), 'utf8')).map(found => `${file}:${found}`));

describe('one scale of sizes', () => {
  test('every style sheet keeps to the scale', () => {
    expect(strayIn('**/*.css', strayCss)).toEqual([]);
  });

  test('every inline style keeps to the scale', () => {
    expect(strayIn('**/*.tsx', strayInline)).toEqual([]);
  });

  test('a size beside the scale is found', () => {
    expect(strayCss('.a { padding: 8px 10px; }\n.b { font: 600 15px/20px serif; border-radius: 9px }')).toEqual([
      '1: padding: 8px 10px',
      '2: font: 600 15px/20px serif',
      '2: border-radius: 9px',
    ]);
    expect(strayCss('.a { margin: -8px 0; padding: calc(var(--page) + 16px) 88px; font: 600 14px/19px serif; } /* gap: 7px */')).toEqual([]);
    expect(strayInline("<p style={{ marginTop: 10, padding: '6px 9px', gap: 8 }} />")).toEqual(['1: marginTop: 10', "1: padding: '6px 9px'"]);
  });
});
