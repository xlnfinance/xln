import { expect, spyOn, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProtectionReceipt } from '../runtime/protection';

const id = (digits: string): string => `0x${digits.repeat(32)}`;
const TOWER = 'https://tower.example';
const ETHEREUM = { entityId: id('a1'), counterparty: id('b1') };
const TRON = { entityId: id('a2'), counterparty: id('b2') };

const taken = (pair: typeof ETHEREUM, change: Partial<ProtectionReceipt> = {}): ProtectionReceipt => ({
  ...pair,
  url: TOWER,
  proofHash: id('cc'),
  proofNonce: 2,
  windowSeconds: 60,
  authority: id('dd'),
  automaticResponseEnabled: true,
  proposerIsLeft: true,
  ended: false,
  receipt: { lookupKey: `${pair.counterparty}${change.url ?? TOWER}`, bundleHash: id('ee'), height: 9, expiresAt: 1 } as ProtectionReceipt['receipt'],
  ...change,
});

/** What each closed row says, and the sentence above the rows. */
async function shown(receipts: ProtectionReceipt[]): Promise<{ rows: string[]; count: string }> {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const names = new Map([[ETHEREUM.counterparty, 'H1'], [TRON.counterparty, 'H1']]);
  const replica = (entityId: string, name: string) =>
    [`${entityId}:signer`, { entityId, state: { accounts: new Map(), config: { jurisdiction: { name } } } }] as const;
  const env = {
    state: { eReplicas: new Map([replica(ETHEREUM.entityId, 'Ethereum testnet'), replica(TRON.entityId, 'TRON testnet')]) },
    gossip: { getProfile: (entityId: string) => (names.has(entityId) ? { name: names.get(entityId) } : undefined) },
  };
  const session = await import('../runtime/protection-session');
  const spies = [
    spyOn(await import('../runtime/adapter'), 'getEmbeddedEnv').mockReturnValue(env as never),
    spyOn(session, 'useProtection').mockReturnValue({ receipts, busy: false, errors: [] } as never),
  ];
  try {
    const { DisputeProtection } = await import('./DisputeProtection');
    const html = renderToStaticMarkup(<DisputeProtection towers={[TOWER]} seed="seed" />);
    const text = (part: string): string => part.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return {
      rows: [...html.matchAll(/data-testid="protection-receipt"><summary>.*?(<b>.*?)<\/summary>/gs)].map(([, summary = '']) => text(summary)),
      count: text(html.match(/data-testid="protection-state">(.*?)<\/p>/s)?.[1] ?? ''),
    };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

test('two Accounts with hubs of one name are told apart by the network, before a row is opened', async () => {
  const { rows, count } = await shown([taken(ETHEREUM), taken(TRON)]);
  expect(count).toStartWith('Accounts that a tower protects: 2.');
  expect(rows).toEqual([
    'H1 Ethereum testnet tower.example can answer a dispute for you',
    'H1 TRON testnet tower.example can answer a dispute for you',
  ]);
});

test('an Account at two towers counts once, a stopped tower counts for nothing, and a stranger has an ID', async () => {
  const other = 'https://second.example';
  const twice = await shown([taken(ETHEREUM), taken(ETHEREUM, { url: other, automaticResponseEnabled: false })]);
  expect(twice.count).toStartWith('Accounts that a tower protects: 1.');
  expect(twice.rows[1]).toBe('H1 Ethereum testnet second.example holds the proof but does not answer by itself');
  const stranger = await shown([taken({ ...TRON, counterparty: id('b3') }, { ended: true })]);
  expect(stranger.count).toStartWith('No tower protects an account yet.');
  expect(stranger.rows[0]).toMatch(/^0xb3b3\S*b3 TRON testnet tower\.example has stopped: press Update the protection$/);
});
