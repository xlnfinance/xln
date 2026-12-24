import { expect, test } from 'bun:test';
import { toEntityId } from '@xln/core/protocol/identity';
import type { ServedEntity } from './entities';
import { boardRule, entityRows } from './entity-rows';

const id = (digit: string) => toEntityId(`0x${digit.repeat(64)}`);
const entity = (digit: string, label: string, jurisdiction: string, signerId: string, isHub = false): ServedEntity =>
  ({ entityId: id(digit), label, jurisdiction, signerId, isHub, height: 1 });
const numbered = new Set([id('1'), id('2'), id('3')]);
const rows = (list: ServedEntity[], active: string | null) => entityRows(list, active, entityId => numbered.has(id(entityId[2]!)));

const all = [
  entity('9', 'Hub One', 'Ethereum testnet', 's9', true),
  entity('1', 'Acme', 'Ethereum testnet', 'eth'),
  entity('a', 'Main Ethereum testnet', 'Ethereum testnet', 'eth'),
  entity('b', 'Main Tron Nile', 'Tron Nile', 'tron'),
  entity('2', 'Foundation', 'Tron Nile', 'somebody'),
];

test('the network of the active Entity comes first and no Entity is lost', () => {
  const seen = rows(all, id('b'));
  expect(seen.map(row => row.entity.jurisdiction)).toEqual(['Tron Nile', 'Tron Nile', 'Ethereum testnet', 'Ethereum testnet', 'Ethereum testnet']);
  expect(new Set(seen.map(row => row.entity.entityId))).toEqual(new Set(all.map(row => row.entityId)));
  expect(rows(all, null)[0]!.entity.jurisdiction).toBe('Ethereum testnet');
});

test('a company stands under the personal Entity with the same signer, any other company stands alone', () => {
  const seen = rows(all, id('a')).map(({ name, kind, nested }) => [name, kind, nested]);
  expect(seen).toEqual([
    ['Hub One', 'Hub', false], ['Main', 'Personal', false], ['Acme', 'Company', true],
    ['Main', 'Personal', false], ['Foundation', 'Company', false],
  ]);
});

test('the same wallet names its other networks, a name without its network claims nothing', () => {
  const seen = rows([...all, entity('c', 'Main', 'Tempo testnet', 'tempo')], id('a'));
  expect(seen.filter(row => row.name === 'Main').map(row => row.also)).toEqual([['Tron Nile'], [], ['Ethereum testnet']]);
});

test('a board is counted only when every seat weighs the same', () => {
  const board = (threshold: bigint, ...weights: bigint[]) =>
    ({ threshold, validators: weights.map((_, seat) => `v${seat}`), shares: Object.fromEntries(weights.map((weight, seat) => [`v${seat}`, weight])) });
  expect(boardRule(board(2n, 1n, 1n, 1n))).toBe('2 of 3 must sign');
  expect(boardRule(board(51n, 50n, 50n))).toBe('2 of 2 must sign');
  expect(boardRule(board(1n, 1n))).toBeNull();
  expect(boardRule(board(3n, 2n, 1n, 1n))).toBeNull();
});
