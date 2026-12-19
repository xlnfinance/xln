import { decodeUint768 } from '@xln/core/protocol/crypto/abi-money';
import { deriveDisputeTokenFinalization } from '@xln/core/protocol/dispute/finalization';
import { hostedJAdapter } from '../../runtime/financial/move';
import type { AccountTokenView } from '../../runtime/views';

type Reserve = { amount: bigint; debt: bigint };
export type Snapshot = { block: number; balances: Map<number, Reserve> };

export async function readReserves(
  entityId: string,
  signerId: string,
  peer: string,
  tokens: AccountTokenView[],
  depository: string,
  chainId: number,
): Promise<Snapshot> {
  const adapter = await hostedJAdapter(entityId, signerId);
  const [block, registry, network] = await Promise.all([
    adapter.provider.getBlock('latest'),
    adapter.getTokenRegistry(),
    adapter.provider.getNetwork(),
  ]);
  if (
    !block?.hash ||
    !depository ||
    adapter.addresses.depository.toLowerCase() !== depository.toLowerCase() ||
    Number(network.chainId) !== chainId
  )
    throw new Error('RESERVE_SNAPSHOT_DOMAIN');
  const balances = new Map<number, Reserve>();
  const options = { blockTag: block.number };
  for (const { tokenId, derived } of tokens) {
    if (!derived.outPeerCredit && !derived.inOwnCredit) continue;
    // Entity share reserves may be locked even with zero outstanding debt.
    const asset = registry.find(entry => entry.tokenId === tokenId);
    if (!asset || asset.tokenType === 2) throw new Error('RESERVE_SNAPSHOT_UNSUPPORTED');
    const debtor = derived.outPeerCredit > 0n ? peer : entityId;
    const [amount, debt] = await Promise.all([
      adapter.depository._reserves(debtor, tokenId, options),
      adapter.depository.debtOutstanding(debtor, tokenId, options),
    ]);
    balances.set(tokenId, { amount: BigInt(amount), debt: decodeUint768(debt) });
  }
  const anchor = await adapter.provider.getBlock(block.number);
  if (block.hash !== anchor?.hash) throw new Error('RESERVE_SNAPSHOT_CHANGED');
  return { block: block.number, balances };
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
