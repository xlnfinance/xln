/**
 * Two people share an Account without a hub. One raises the credit line while the browser of the other dies, so the
 * signed frame is lost. The other comes back and pays. Consensus answers neither frame on its own: LEFT ignores the
 * frame of RIGHT and waits for an ACK, because one proposal is published once. The Account goes on only when a side
 * that holds an unanswered frame sends it again, which is what the edge "the peer is reachable again" is for.
 */
import { describe, expect, test } from 'bun:test';

import { deliver, type Net, openNet, type Party, accountOf, local, pay, restart, type Sent, settle, START } from '../../helpers/consensus/entity-net';

const LINE = 200n;

/** What the Runtime does for a peer that is reachable again. */
const peerIsBack = (net: Net, party: Party, peer: Party, timestamp: number): Promise<Sent[]> => deliver(net, [{ to: party.id, txs: [{
  type: 'proposeAccountsNow', data: { version: 1, proposerSignerId: party.signer, counterparties: [peer.id] },
}] }], timestamp);

const lineGivenBy = (giver: Party, peer: Party): bigint => {
  const account = accountOf(giver, peer);
  const delta = account.state.deltas.get(1)!;
  return giver.id === account.state.leftEntity ? delta.rightCreditLimit : delta.leftCreditLimit;
};

describe.each([
  { seller: 'LEFT', userIsLeft: true }, { seller: 'RIGHT', userIsLeft: false },
])('a $seller seller raises the line and the buyer dies before the frame arrives', ({ userIsLeft }) => {
  /** The seller is the user of the net, the buyer is the other side of the same Account. */
  const stuck = async (): Promise<{ net: Net; seller: Party; buyer: Party; height: number }> => {
    const net = await openNet(userIsLeft);
    const { user: seller, hub: buyer } = net;
    const height = accountOf(seller, buyer).currentHeight;
    const lost = await local(net.env, seller, [{ type: 'extendCredit', data: {
      counterpartyEntityId: buyer.id, tokenId: 1, amount: LINE,
    } }], START + 1);
    expect(lost).toHaveLength(1);
    restart(buyer, seller);
    const paid = await pay(net, buyer, seller, 7n, START + 2);
    await settle(net, await deliver(net, paid, START + 3), START + 3);
    return { net, seller, buyer, height };
  };

  test('both sides wait for each other and nothing is on the wire', async () => {
    const { seller, buyer, height } = await stuck();
    if (!userIsLeft) {
      // LEFT paid, so its frame wins and RIGHT signs the raise again above it.
      expect(accountOf(seller, buyer).currentHeight).toBeGreaterThan(height);
      return;
    }
    expect([accountOf(seller, buyer).currentHeight, accountOf(buyer, seller).currentHeight]).toEqual([height, height]);
    expect(accountOf(seller, buyer).pendingFrame?.accountTxs.map(tx => tx.type)).toEqual(['set_credit_limit']);
    expect(accountOf(buyer, seller).pendingFrame?.accountTxs.map(tx => tx.type)).toEqual(['direct_payment']);
  });

  test.each([{ first: 'seller' }, { first: 'buyer' }])('the unanswered frames settle once both peers are reachable again, $first first', async ({ first }) => {
    const { net, seller, buyer } = await stuck();
    const order = first === 'seller' ? [[seller, buyer], [buyer, seller]] as const : [[buyer, seller], [seller, buyer]] as const;
    let at = START + 60_000;
    for (const [party, peer] of order) await settle(net, await peerIsBack(net, party, peer, at += 1), at);
    for (const [party, peer] of order) {
      const account = accountOf(party, peer);
      expect([account.pendingFrame, account.mempool.length]).toEqual([undefined, 0]);
    }
    expect(accountOf(seller, buyer).currentFrame.stateHash).toBe(accountOf(buyer, seller).currentFrame.stateHash);
    expect(lineGivenBy(seller, buyer)).toBe(LINE);
  });
});
