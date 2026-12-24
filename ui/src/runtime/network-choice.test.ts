import { expect, test } from 'bun:test';
import type { ServedEntity } from './entities';
import { networkChoices } from './network-choice';

const served = (entityId: string, jurisdiction: string, isHub = false): ServedEntity =>
  ({ entityId, jurisdiction, isHub, label: `name of ${entityId}`, height: 1, signerId: 'me' });
const published = [
  { name: 'Ethereum testnet', open: true },
  { name: 'Sepolia', open: false },
  { name: 'Tron', open: true },
];
const isCompany = (entityId: string): boolean => entityId.startsWith('company');
const choices = (entities: ServedEntity[], activeEntityId: string, connected: string[] = []) =>
  networkChoices({ connected, published, entities, activeEntityId, isCompany });

test('every running network leads to the wallet there, and an announced one stands last and leads nowhere', () => {
  expect(choices([served('me', 'Ethereum testnet'), served('me2', 'Tron')], 'me', ['Ethereum testnet', 'Tron'])).toEqual([
    { name: 'Ethereum testnet', state: 'wallet', entityId: 'me', label: 'name of me' },
    { name: 'Tron', state: 'wallet', entityId: 'me2', label: 'name of me2' },
    { name: 'Sepolia', state: 'closed' },
  ]);
});

test('a network without a wallet of this person says so, also one that they connected by hand', () => {
  const rows = choices([served('me', 'Ethereum testnet')], 'me', ['My chain', 'Sepolia']);
  expect(rows.map(row => [row.name, row.state])).toEqual([
    ['Ethereum testnet', 'wallet'], ['Sepolia', 'none'], ['Tron', 'none'], ['My chain', 'none'],
  ]);
});

test('the Entity on the screen stays, elsewhere the own wallet comes before a company and a hub', () => {
  const entities = [served('hub', 'Tron', true), served('company', 'Tron'), served('me2', 'Tron'), served('me', 'Ethereum testnet')];
  const tron = (active: string) => choices(entities, active).find(row => row.name === 'Tron')?.entityId;
  expect(tron('me')).toBe('me2');
  expect(tron('company')).toBe('company');
});
