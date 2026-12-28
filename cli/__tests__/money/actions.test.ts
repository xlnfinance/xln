import { describe, expect, test } from 'bun:test';
import { buildReceiveInvoice, ensureCliPaymentProfiles, resolveSimpleRoute } from '../../lib/actions/pay';
import { buildPaymentRuntimeInput } from '../../../core/node/api/payments/command';
import { buildMoveInput } from '../../lib/actions/move';
import { normalizeNativeDeepLinkPath } from '../../../frontend/src/lib/native/deeplink';
import { parseXlnInvoice } from '../../../frontend/src/lib/utils/xlnInvoice';
import { buildOpenHubAccountInput, requireCliHub } from '../../lib/hub-account';

describe('cli action builders', () => {
  test('the same two Accounts support both Direct and Trusted payments', () => {
    const entityId = '0x' + '11'.repeat(32);
    const to = '0x' + '22'.repeat(32);
    const hub = '0x' + 'ab'.repeat(32);
    const accounts = [to, hub];
    for (const mode of ['direct', 'trusted', 'instant', 'async'] as const) {
      const path = resolveSimpleRoute(entityId, accounts, { to, mode, hub: hub.toUpperCase() });
      expect(path).toEqual(mode === 'trusted' ? [entityId, hub, to] : [entityId, to]);
      const input = buildPaymentRuntimeInput({
        entityId, signerId: 'signer', targetEntityId: to, tokenId: 1, deliveryMode: mode,
        route: { path, recipientAmount: 5n, senderAmount: 5n, totalFee: 0n }, description: '',
      });
      expect(input.entityInputs[0]?.entityTxs?.[0]?.data).toMatchObject({
        deliveryMode: mode, route: path, ...(mode === 'trusted' ? { trustedGatewayEntityId: hub } : {}),
      });
    }
    expect(resolveSimpleRoute(entityId, accounts, { to, mode: 'trusted' })).toEqual([entityId, hub, to]);
    expect(() => resolveSimpleRoute(entityId, [hub], { to, mode: 'direct' })).toThrow('Direct delivery');
    expect(() => resolveSimpleRoute(entityId, [to], { to, mode: 'trusted', hub })).toThrow('No account with hub');
    expect(() => resolveSimpleRoute(entityId, accounts, { to, mode: 'trusted', hub: to })).toThrow('must differ');
  });

  test('a hub is a committed one, a verified gossip one or an authorized public one', () => {
    const hubEntityId = `0x${'22'.repeat(32)}`;
    const check = (options: { committed?: boolean | undefined; gossip?: boolean | undefined; public?: 'operator-config' | 'verified-gossip-profile' | 'none' | undefined }) => () =>
      requireCliHub({
        entityId: `0x${'11'.repeat(32)}`,
        env: {
          state: {
            eReplicas: new Map(options.committed === undefined
              ? []
              : [['hub', { state: { entityId: hubEntityId, profile: { isHub: options.committed } } }]]),
          },
          gossip: { getProfiles: () => (options.gossip === undefined ? [] : [{ entityId: hubEntityId, metadata: { isHub: options.gossip } }]) },
        },
      } as never, hubEntityId, options.public && {
        entityId: hubEntityId,
        runtimeId: null,
        metadata: { isHub: true },
        ...(options.public === 'none' ? {} : { roleSource: options.public }),
      });
    for (const accepted of [
      { committed: true }, { gossip: true }, { public: 'operator-config' }, { public: 'verified-gossip-profile' },
    ] as const) expect(check(accepted)).not.toThrow();
    for (const refused of [
      {}, { gossip: false }, { public: 'none' }, { committed: false, gossip: true, public: 'operator-config' },
    ] as const) expect(check(refused)).toThrow('CLI_ACCOUNT_PARTY_ROLE_UNAVAILABLE');
  });

  test('openAccount runtime input shape', () => {
    const input = buildOpenHubAccountInput({
      sourceEntityId: '0xaaa',
      signerId: '0xsigner',
      hubEntityId: '0xhub',
      creditAmount: 100n,
      tokenId: 1,
    });
    expect(input.entityInputs[0]?.entityTxs?.[0]?.type).toBe('openAccount');
    expect(input.entityInputs[0]?.entityTxs?.[0]?.data).toMatchObject({
      targetEntityId: '0xhub',
      tokenId: 1,
      disputeConfig: { leftResponseSeconds: 86400, rightResponseSeconds: 86400 },
    });
  });

  test('direct payment vs htlc payment', () => {
    const direct = buildPaymentRuntimeInput({
      entityId: '0xa',
      signerId: '0xs',
      targetEntityId: '0xb',
      tokenId: 1,
      route: { path: ['0xa', '0xb'], recipientAmount: 5n, senderAmount: 5n, totalFee: 0n },
      deliveryMode: 'direct',
      description: '',
    });
    expect(direct.entityInputs[0]?.entityTxs?.[0]?.type).toBe('directPayment');

    const htlc = buildPaymentRuntimeInput({
      entityId: '0xa',
      signerId: '0xs',
      targetEntityId: '0xc',
      tokenId: 1,
      route: { path: ['0xa', '0xb', '0xc'], recipientAmount: 5n, senderAmount: 5n, totalFee: 0n },
      deliveryMode: 'instant',
      description: '',
    });
    expect(htlc.entityInputs[0]?.entityTxs?.[0]?.type).toBe('htlcPayment');
  });

  test('payment prewarms every remote route profile before submit', async () => {
    const requested: string[][] = [];
    await ensureCliPaymentProfiles({
      env: {
        infrastructure: {
          p2p: { ensureProfiles: async (ids: string[]) => (requested.push(ids), true) },
        },
      },
    } as never, ['0xself', '0xhub', '0xtarget']);
    expect(requested).toEqual([['0xhub', '0xtarget']]);
  });

  test('move builders', () => {
    const r2c = buildMoveInput({
      entityId: '0xa',
      signerId: '0xs',
      kind: 'r2c',
      tokenId: 1,
      amount: 9n,
      counterpartyId: '0xb',
    });
    expect(r2c.entityInputs[0]?.entityTxs?.[0]?.type).toBe('r2c');
  });
});

test('CLI receive links round-trip through canonical frontend parsers', () => {
  const entityId = `0x${'ab'.repeat(32)}`;
  const invoice = buildReceiveInvoice({
    entityId,
    settings: { apiBase: 'https://xln.finance' },
  } as never);
  const [, nativeLink, webLink] = invoice.split('\n');

  expect(normalizeNativeDeepLinkPath(nativeLink!)).toBe(`/app#pay/${encodeURIComponent(entityId)}`);
  expect(parseXlnInvoice(nativeLink!).targetEntityId).toBe(entityId);
  expect(parseXlnInvoice(webLink!).targetEntityId).toBe(entityId);
});
