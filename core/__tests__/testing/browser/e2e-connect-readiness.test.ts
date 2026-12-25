import { describe, expect, test } from 'bun:test';
import { hubsOnNetwork, isHubAccountReady } from '../../../../tests/utils/e2e-connect';

const committed = {
  success: true,
  hasAccount: true,
  ready: true,
  tokens: [{ tokenId: 1, hasDelta: true, hubOutCapacity: '0' }],
};

describe('hub connect commitment before credit', () => {
  test('zero-credit committed Account permits extendCredit, but is not funded', () => {
    expect(isHubAccountReady(committed, [1], 'committed')).toBe(true);
    expect(isHubAccountReady(committed, [1], 'funded')).toBe(false);
    expect(isHubAccountReady({ ...committed, ready: false }, [1], 'committed')).toBe(false);
  });

  test('both stages require successful commitment and each requested delta', () => {
    for (const stage of ['committed', 'funded'] as const) {
      expect(isHubAccountReady({ ...committed, success: false }, [1], stage)).toBe(false);
      expect(isHubAccountReady({ ...committed, hasAccount: false }, [1], stage)).toBe(false);
      expect(isHubAccountReady({ ...committed, tokens: [] }, [1], stage)).toBe(false);
      expect(isHubAccountReady(committed, [2], stage)).toBe(false);
    }
  });

  test('funded stage retains positive capacity for every requested token', () => {
    const funded = { ...committed, tokens: [{ tokenId: 1, hasDelta: true, hubOutCapacity: '1' }] };
    expect(isHubAccountReady(funded, [1], 'funded')).toBe(true);
    expect(isHubAccountReady(funded, [1, 2], 'funded')).toBe(false);
    expect(isHubAccountReady({ ...funded, ready: false }, [1], 'funded')).toBe(false);
    expect(
      isHubAccountReady({ ...funded, tokens: [{ tokenId: 1, hasDelta: false, hubOutCapacity: '1' }] }, [1], 'funded'),
    ).toBe(false);
  });
});

describe('the hub that a browser test chooses for a wallet', () => {
  const ethereum = { chainId: 31_337, depositoryAddress: `0x${'01'.repeat(20)}` };
  const tron = { chainId: 31_338, depositoryAddress: ethereum.depositoryAddress };
  const hub = (name: string, digit: string, jurisdiction: object) =>
    ({ entityId: `0x${digit.repeat(64)}`, name, isHub: true, online: true, metadata: { jurisdiction } });

  test('is on the network of the wallet, whatever comes first in the directory', () => {
    const directory = [hub('H3', 'a', tron), hub('H1', 'b', tron), hub('H3', 'c', ethereum), hub('H1', 'd', ethereum)];
    const own = { h1: `0x${'d'.repeat(64)}`, h3: `0x${'c'.repeat(64)}` };
    expect(hubsOnNetwork(directory, ethereum)).toEqual(own);
    expect(hubsOnNetwork(directory.toReversed(), ethereum)).toEqual(own);
    expect(hubsOnNetwork(directory, { ...ethereum, depositoryAddress: `0x${'02'.repeat(20)}` })).toEqual({});
    expect(() => hubsOnNetwork([...directory, hub('H1', 'e', ethereum)], ethereum)).toThrow('HUB_NAME_TAKEN_TWICE');
  });
});
