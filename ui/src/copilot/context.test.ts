import { expect, test } from 'bun:test';
import { assertContextSafe, buildCopilotLiveContext, serializeCopilotContext, type CopilotLiveContext } from './context';
import type { WalletView } from '../runtime/views';

test('assertContextSafe blocks forbidden secret keys and mnemonic runs', () => {
  expect(() => assertContextSafe('{"privateKey":"0xabc"}')).toThrow('COPILOT_SECRET_LEAK_BLOCKED');
  expect(() => assertContextSafe('{"sessionSeeds":{}}')).toThrow('COPILOT_SECRET_LEAK_BLOCKED');
  expect(() => assertContextSafe('{"mnemonic":"foo"}')).toThrow('COPILOT_SECRET_LEAK_BLOCKED');
  expect(() =>
    assertContextSafe('alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima'),
  ).toThrow('COPILOT_SECRET_LEAK_BLOCKED');
  expect(() => assertContextSafe('{"entity":"Hub1","usd":{"net":125.5}}')).not.toThrow();
});

test('serializeCopilotContext trims oversized context safely within 2200 chars', () => {
  const huge: CopilotLiveContext = {
    screen: {
      pathname: '/pay',
      title: 'Pay',
      visibleTargets: Array.from({ length: 30 }, (_, i) => ({
        id: `target-${i}`,
        label: `Very descriptive control label ${i}`,
      })),
    },
    entity: {
      label: 'Test Entity',
      entityIdShort: '0x1234…abcd',
      jurisdiction: 'sepolia',
      chainId: 11155111,
      isHub: false,
      frameHeight: 42,
      boardSeats: 1,
    },
    treasury: {
      usd: {
        net: 500,
        onchain: 100,
        reserve: 200,
        secured: 150,
        risk: 50,
        owed: 0,
        sendCapacity: 400,
        receiveCapacity: 300,
      },
      tokens: Array.from({ length: 8 }, (_, i) => ({
        symbol: `TOK${i}`,
        net: '100.00',
        reserve: '50.00',
        onchain: '50.00',
      })),
      accounts: Array.from({ length: 12 }, (_, i) => ({
        label: `Hub Counterparty ${i}`,
        counterpartyId: `0x${String(i).padStart(64, '0')}`,
        isHub: true,
        dispute: 'none',
        settlement: 'none',
        netUsd: 100 + i,
        unsecuredRiskUsd: 10,
      })),
    },
    alerts: { pendingJBatch: false, activeDisputeCount: 0, votesWanted: 0 },
  };
  const serialized = serializeCopilotContext(huge);
  expect(serialized.length).toBeLessThanOrEqual(2_200);
  expect(() => assertContextSafe(serialized)).not.toThrow();
  const parsed: unknown = JSON.parse(serialized);
  expect(typeof parsed).toBe('object');
  expect(parsed).not.toBeNull();
});

test('buildCopilotLiveContext uses canonical summary.votesWanted instead of raw proposals.size', () => {
  const entityId = '0x1111111111111111111111111111111111111111111111111111111111111111';
  const makeWallet = (votesWanted: number): WalletView => ({
    entityId,
    name: 'Board',
    jurisdiction: 'sepolia',
    accounts: [],
    totals: [],
    hubs: new Set<string>(),
    usd: { net: 0, onchain: 0, reserve: 0, secured: 0, risk: 0, owed: 0, sendCapacity: 0, receiveCapacity: 0 },
    summaries: [{ entityId, votesWanted }],
    frame: { activeEntity: { core: { height: 1, proposals: new Map([['p1', {}], ['p2', {}]]) } } },
  } as unknown as WalletView);

  expect(buildCopilotLiveContext({ pathname: '/', wallet: makeWallet(0), visibleTargets: [] }).alerts.votesWanted).toBe(0);
  expect(buildCopilotLiveContext({ pathname: '/', wallet: makeWallet(1), visibleTargets: [] }).alerts.votesWanted).toBe(1);
});
