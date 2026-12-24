import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import { matching, Picker, type Choice } from './Picker';

const choice = (id: string, name: string, more: Partial<Choice<string>> = {}): Choice<string> => ({ id, name, mark: null, ...more });
const names = (choices: readonly Choice<string>[]): string[] => choices.map(entry => entry.name);

test('the search finds a row by its name, its note, an address and an Entity id, the closest name first', () => {
  const rows = [
    choice('0xaa19', 'Shop 6'),
    choice('0x27ab', 'Market', { note: 'Shop on Tron', find: '0xDeadBeef' }),
    choice('0x5b02', 'Big shop 19'),
    choice('0x9c1f', 'Shop 19'),
  ];
  expect(names(matching(rows, ''))).toEqual(names(rows));
  expect(names(matching(rows, ' shop 19 '))).toEqual(['Shop 19', 'Big shop 19', 'Shop 6']);
  expect(names(matching(rows, 'deadbeef'))).toEqual(['Market']);
  expect(names(matching(rows, '0x9C1F'))).toEqual(['Shop 19']);
  expect(matching(rows, 'nobody')).toEqual([]);
});

test('a search keeps each group whole and puts the group of the closest row first', () => {
  const group = (id: string) => ({ group: { id, name: id, mark: null } });
  const rows = [
    choice('1', 'Big shop', group('Ethereum')), choice('2', 'Main', group('Ethereum')),
    choice('3', 'Shop', group('Tron')), choice('4', 'My shop', group('Tron')), choice('5', 'Main', group('Tron')),
  ];
  expect(names(matching(rows, 'shop'))).toEqual(['Shop', 'My shop', 'Big shop']);
  expect(matching(rows, 'main tron').map(row => row.id)).toEqual(['5']);
  expect(matching(rows, 'ethereum').map(row => row.id)).toEqual(['1', '2']);
});

test('one possible value is shown without a list, two always open one', () => {
  const [one, two] = [choice('1', 'H1', { fact: '80.00 USDC' }), choice('2', 'H2')];
  const render = (choices: Choice<string>[], value: string | null): string =>
    renderToStaticMarkup(<Picker label="Hub" testId="lend-hub" choices={choices} value={value} onChange={() => {}} />);
  const single = render([one], '1');
  expect(single).not.toContain('<button');
  expect(single).toContain('80.00 USDC');
  expect(single).toContain('data-testid="lend-hub"');
  expect(single).toContain('data-value="1"');
  // A single row that nobody has chosen yet still has to be chosen.
  expect(render([one], null)).toContain('<button');
  const several = render([one, two], '2');
  expect(several).toContain('aria-haspopup="listbox"');
  expect(several).toContain('aria-label="H2, Hub"');
  // Closed, it draws no rows, however long the list is.
  expect(several).not.toContain('role="option"');
});

test('a list with several choices says what is marked and stays a list even with one row', () => {
  const rows = [choice('a', 'H1'), choice('b', 'H2')];
  const render = (choices: Choice<string>[], values: string[]): string => renderToStaticMarkup(
    <Picker label="Your hubs" testId="hubs" placeholder="No hub" value={null} values={new Set(values)} choices={choices} onChange={() => {}} />);
  const both = render(rows, ['a', 'b']);
  expect(both).toContain('aria-label="H1, H2, Your hubs"');
  expect(both).toContain('data-value="a b"');
  expect(render(rows, [])).toContain('No hub');
  // The only row can still be unmarked, so it opens.
  expect(render([rows[0]!], ['a'])).toContain('<button');
});

test('only the first token of a name carries the known sign, a later one keeps its letters', async () => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const { EntityMark, TokenMark, initials } = await import('./Marks');
  const listed = (tokenId: number, symbol: string) => ({ tokenId: asTokenId(tokenId), symbol, name: symbol, decimals: asTokenDecimals(6) });
  const catalog = [listed(1, 'USDC'), listed(9, 'USDC'), listed(10, 'ACME')];
  const mark = (tokenId: number): string => renderToStaticMarkup(<TokenMark tokenId={tokenId} catalog={catalog} />);
  expect(mark(1)).toContain('<svg');
  expect(mark(9)).not.toContain('<svg');
  expect(mark(9)).toContain('US');
  expect(mark(10)).toContain('AC');
  expect([initials('H1'), initials('Bob Market'), initials('0x9c1f…22')]).toEqual(['H1', 'BM', '9C']);
  // Two hubs may take the same name. Their pictures differ, because their ids do.
  const hub = (id: string): string => renderToStaticMarkup(<EntityMark id={id} hub />);
  expect(hub('0x01')).not.toBe(hub('0x02'));
  expect(hub('0x01')).toBe(hub('0x01'));
});
