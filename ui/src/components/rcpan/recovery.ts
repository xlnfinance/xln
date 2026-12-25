import { deriveDisputeTokenFinalization } from '@xln/core/protocol/dispute/finalization';
import { hostedJAdapter } from '../../runtime/financial/move';
import { atOneBlock, readAccountDispute, reserveOf, type DisputeReading, type Reserve } from '@xln/core/node/api/disputes/reading';
import type { AccountTokenView, AccountView, WalletView } from '../../runtime/views';

export type { DisputeReading };
export type Snapshot = { block: number; balances: Map<number, Reserve> };

export const readReserves = async (
  entityId: string,
  signerId: string,
  peer: string,
  tokens: AccountTokenView[],
  depository: string,
  chainId: number,
): Promise<Snapshot> => atOneBlock(await hostedJAdapter(entityId, signerId), depository, chainId, async at => {
  const balances = new Map<number, Reserve>();
  for (const { tokenId, derived } of tokens) {
    if (!derived.outPeerCredit && !derived.inOwnCredit) continue;
    // Entity share reserves may be locked even with zero outstanding debt.
    const asset = at.registry.find(entry => entry.tokenId === tokenId);
    if (!asset || asset.tokenType === 2) throw new Error('RESERVE_SNAPSHOT_UNSUPPORTED');
    balances.set(tokenId, await reserveOf(at, derived.outPeerCredit > 0n ? peer : entityId, tokenId));
  }
  return { balances };
});

/** The whole signed Account comes from the runtime of this wallet: the view of a screen holds only a sample of it. */
export async function readDispute(wallet: Pick<WalletView, 'entityId' | 'signerId'>, view: AccountView): Promise<DisputeReading> {
  const { getEmbeddedEnv } = await import('../../runtime/adapter');
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const replica = [...getEmbeddedEnv()?.state.eReplicas.values() ?? []]
    .find(entry => same(entry.entityId, wallet.entityId) && same(entry.signerId, wallet.signerId));
  const account = replica?.state.accounts.get(view.counterpartyId);
  if (!account) throw new Error('DISPUTE_PREVIEW_NEEDS_A_LOCAL_ACCOUNT');
  return readAccountDispute(await hostedJAdapter(wallet.entityId, wallet.signerId), account);
}

// A reserve can pay only debt in its own token. Aggregate after settlement.
export function recovery(token: AccountTokenView, isLeft: boolean, reserve?: Reserve) {
  const { tokenId, delta, derived } = token;
  const weOwe = derived.inOwnCredit > 0n;
  const payerLeft = weOwe === isLeft;
  const amount = reserve?.amount ?? 0n;
  const debt = reserve?.debt ?? 0n;
  const result = deriveDisputeTokenFinalization({
    tokenId,
    collateral: delta.collateral,
    ondelta: delta.ondelta,
    offdelta: delta.offdelta,
    leftReserve: payerLeft ? amount : 0n,
    rightReserve: payerLeft ? 0n : amount,
    existingDebtOutstanding: { left: payerLeft ? debt : 0n, right: payerLeft ? 0n : debt },
  });
  const paid = isLeft
    ? result.reservePaid.rightToLeft - result.reservePaid.leftToRight
    : result.reservePaid.leftToRight - result.reservePaid.rightToLeft;
  const collateral = isLeft ? result.collateralAllocation.left : result.collateralAllocation.right;
  const known = Boolean(reserve) || !(derived.outPeerCredit || derived.inOwnCredit);
  const available = amount > debt ? amount - debt : 0n;
  return {
    estimate: known ? collateral + paid : null,
    collateral,
    peerNeed: derived.outPeerCredit,
    ourNeed: derived.inOwnCredit,
    peerFree: reserve && !weOwe ? available : null,
    ourFree: reserve && weOwe ? available : null,
    atRisk: known ? (isLeft ? result.newDebt.rightToLeft : result.newDebt.leftToRight) : null,
    unpaid: known ? (isLeft ? result.newDebt.leftToRight : result.newDebt.rightToLeft) : null,
  };
}
