import { describe, expect, test } from 'bun:test';
import { connectAgent } from './agent';

const PAYER = `0x${'11'.repeat(32)}`;
const MERCHANT = `0x${'22'.repeat(32)}`;

describe('connectAgent concurrent session budget enforcement', () => {
  test('blocks concurrent payments that collectively exceed sessionBudget', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    let payCalls = 0;

    const agent = connectAgent({
      entityId: PAYER,
      tokenId: 1,
      maxPerCall: '1.00',
      sessionBudget: '1.00',
      pay: async () => {
        payCalls += 1;
        await firstGate;
        return `rcpt:concurrent-${payCalls}`;
      },
    });

    const p1 = agent.pay({ recipientEntityId: MERCHANT, tokenId: 1, amount: '0.75' }, 'call-1');
    const p2 = agent.pay({ recipientEntityId: MERCHANT, tokenId: 1, amount: '0.50' }, 'call-2');

    // While p1 is in-flight, remaining budget must already reflect the $0.75 reservation.
    expect(agent.remainingBudgetMinor()).toBe(250_000n);

    await expect(p2).rejects.toThrow('XLN_AGENT_SESSION_BUDGET_EXCEEDED');

    releaseFirst();
    const receipt = await p1;
    expect(receipt).toBe('rcpt:concurrent-1');
    expect(payCalls).toBe(1);
    expect(agent.spentMinor()).toBe(750_000n);
    expect(agent.remainingBudgetMinor()).toBe(250_000n);
  });

  test('releases reserved budget when config.pay rejects so subsequent calls succeed', async () => {
    let attempt = 0;
    const agent = connectAgent({
      entityId: PAYER,
      tokenId: 1,
      maxPerCall: '1.00',
      sessionBudget: '1.00',
      pay: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('NETWORK_TIMEOUT');
        return 'rcpt:retry-success-1';
      },
    });

    await expect(
      agent.pay({ recipientEntityId: MERCHANT, tokenId: 1, amount: '0.80' }, 'call-fail'),
    ).rejects.toThrow('NETWORK_TIMEOUT');

    expect(agent.spentMinor()).toBe(0n);
    expect(agent.remainingBudgetMinor()).toBe(1_000_000n);

    const receipt = await agent.pay(
      { recipientEntityId: MERCHANT, tokenId: 1, amount: '0.80' },
      'call-ok',
    );
    expect(receipt).toBe('rcpt:retry-success-1');
    expect(agent.spentMinor()).toBe(800_000n);
    expect(agent.remainingBudgetMinor()).toBe(200_000n);
  });
});
