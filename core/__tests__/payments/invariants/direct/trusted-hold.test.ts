/**
 * A Trusted payment to a person whose wallet is closed. The payer is done at once, the hub holds the money, and the
 * person gets it on return, also when the hub was restarted in between.
 */
import { describe, expect, test } from 'bun:test';

import {
  accountOf, balance, deliver, expectActive, local, openNet, resend, restart, settle, START, type Net, type Sent,
} from '../../../helpers/consensus/entity-net';

const trusted = ({ env, hub, user, payer }: Net, amount: bigint, timestamp: number): Promise<Sent[]> => local(env, payer, [{
  type: 'directPayment',
  data: {
    targetEntityId: user.id, tokenId: 1, amount, route: [payer.id, hub.id, user.id],
    deliveryMode: 'trusted', trustedGatewayEntityId: hub.id,
  },
}], timestamp);

describe.each([{ side: 'LEFT', userIsLeft: true }, { side: 'RIGHT', userIsLeft: false }])('a $side payee is offline', ({ userIsLeft }) => {
  test.each([{ restarted: false }, { restarted: true }])('the hub holds the money until the payee returns, hub restarted: $restarted', async ({ restarted }) => {
    const net = await openNet(userIsLeft);
    const { hub, user, payer } = net;
    const before = [balance(payer, hub), balance(hub, payer), balance(user, hub)] as const;

    const answers = await deliver(net, await trusted(net, 500n, START + 1), START + 1);
    // Everything for the payee is lost: the wallet is closed.
    await settle(net, answers.filter(({ to }) => to !== user.id), START + 1);
    expect([balance(payer, hub), balance(hub, payer), balance(user, hub)]).toEqual([before[0] - 500n, before[1] + 500n, before[2]]);
    expect(accountOf(hub, user).pendingFrame?.accountTxs.map(tx => tx.type)).toEqual(['direct_payment']);

    if (restarted) restart(hub, user);
    await settle(net, await resend(net, START + 86_400_000), START + 86_400_000);
    expect([balance(payer, hub), balance(user, hub), balance(hub, user)]).toEqual([before[0] - 500n, before[2] + 500n, -before[2] - 500n]);
    expect([accountOf(hub, user).pendingFrame, accountOf(hub, user).mempool]).toEqual([undefined, []]);
    expectActive(net);
  });
});
