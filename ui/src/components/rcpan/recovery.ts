import { decodeUint768 } from '@xln/core/protocol/crypto/abi-money';
import { deriveDisputeTokenFinalization } from '@xln/core/protocol/dispute/finalization';
import { hostedJAdapter } from '../../runtime/financial/move';
import type { DisputePreview } from '@xln/core/protocol/dispute/preview';
import type { AccountTokenView, AccountView, WalletView } from '../../runtime/views';

/** A reveal at any time counts, as it does for a dispute that starts now. */
const LATEST = 2n ** 256n - 1n;

type Reserve = { amount: bigint; debt: bigint };
export type Snapshot = { block: number; balances: Map<number, Reserve> };

type Adapter = Awaited<ReturnType<typeof hostedJAdapter>>;
type AtBlock = { adapter: Adapter; registry: Awaited<ReturnType<Adapter['getTokenRegistry']>>; options: { blockTag: number } };

/** Every answer of the chain from one block, and from the contracts of this Account. */
async function atOneBlock<T>(
  { entityId, signerId }: Pick<WalletView, 'entityId' | 'signerId'>,
  depository: string,
  chainId: number,
  read: (at: AtBlock) => Promise<T>,
): Promise<T & { block: number }> {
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
  const answer = await read({ adapter, registry, options: { blockTag: block.number } });
  const anchor = await adapter.provider.getBlock(block.number);
  if (block.hash !== anchor?.hash) throw new Error('RESERVE_SNAPSHOT_CHANGED');
  return { ...answer, block: block.number };
}

async function reserveOf({ adapter, options }: AtBlock, entityId: string, tokenId: number): Promise<Reserve> {
  const [amount, debt] = await Promise.all([
    adapter.depository._reserves(entityId, tokenId, options),
    adapter.depository.debtOutstanding(entityId, tokenId, options),
  ]);
  return { amount: BigInt(amount), debt: decodeUint768(debt) };
}

export const readReserves = (
  entityId: string,
  signerId: string,
  peer: string,
  tokens: AccountTokenView[],
  depository: string,
  chainId: number,
): Promise<Snapshot> => atOneBlock({ entityId, signerId }, depository, chainId, async at => {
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

/** `lockable` are shares and unlisted tokens: their Reserve can refuse to pay even without a debt. */
export type DisputeReading = Readonly<{ block: number; preview: DisputePreview; lockable: ReadonlySet<number> }>;

/**
 * What a dispute that starts now would pay. It takes the whole signed Account from the runtime of this wallet,
 * because the view of a screen holds only a sample of its payments, orders and loans.
 */
export async function readDispute(wallet: Pick<WalletView, 'entityId' | 'signerId'>, view: AccountView): Promise<DisputeReading> {
  const [{ getEmbeddedEnv }, { disputeEvidenceKeys, previewDispute }] = await Promise.all([
    import('../../runtime/adapter'), import('@xln/core/protocol/dispute/preview'),
  ]);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const replica = [...getEmbeddedEnv()?.state.eReplicas.values() ?? []]
    .find(entry => same(entry.entityId, wallet.entityId) && same(entry.signerId, wallet.signerId));
  const account = replica?.state.accounts.get(view.counterpartyId);
  if (!account) throw new Error('DISPUTE_PREVIEW_NEEDS_A_LOCAL_ACCOUNT');
  const { domain, leftEntity, rightEntity, deltas } = account.state;
  const { secrets, ladders } = disputeEvidenceKeys(account);
  const tokenIds = [...deltas.keys()];
  return atOneBlock(wallet, domain.depositoryAddress, domain.chainId, async at => {
    const { depository } = at.adapter;
    const [reserves, revealedAt, ladderFill] = await Promise.all([
      Promise.all(tokenIds.map(async tokenId => {
        const [left, right] = await Promise.all([reserveOf(at, leftEntity, tokenId), reserveOf(at, rightEntity, tokenId)]);
        return [tokenId, { left, right }] as const;
      })),
      Promise.all(secrets.map(async hash => [hash, BigInt(await depository.secretReveals(hash, at.options))] as const)),
      Promise.all(ladders.map(async hash => [hash, Number(await depository.hashLadderReveals(hash, LATEST, at.options))] as const)),
    ]);
    return {
      preview: previewDispute(account, {
        reserves: new Map(reserves), revealedAt: new Map(revealedAt), ladderFill: new Map(ladderFill), startedAtMs: Date.now(),
      }),
      lockable: new Set(tokenIds.filter(tokenId => (at.registry.find(entry => entry.tokenId === tokenId)?.tokenType ?? 2) === 2)),
    };
  });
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
