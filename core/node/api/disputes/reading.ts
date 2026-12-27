/** What a dispute over an Account would pay, from the signed state and one block of the chain. Every wallet uses this. */
import type { JAdapter } from '../../../jurisdiction/adapter/types';
import { decodeUint768 } from '../../../protocol/crypto/abi-money';
import type { DisputeTokenFinalization } from '../../../protocol/dispute/finalization';
import type { DisputePreview } from '../../../protocol/dispute/preview';
import type { AccountReplica } from '../../../types/account';

/** A reveal at any time counts, as it does for a dispute that starts now. */
const LATEST = 2n ** 256n - 1n;

export type Reserve = { amount: bigint; debt: bigint };
type AtBlock = { adapter: JAdapter; registry: Awaited<ReturnType<JAdapter['getTokenRegistry']>>; options: { blockTag: number } };

/** Every answer of the chain from one block, and from the contracts of this Account. */
export async function atOneBlock<T>(
  adapter: JAdapter,
  depository: string,
  chainId: number,
  read: (at: AtBlock) => Promise<T>,
): Promise<T & { block: number }> {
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

export async function reserveOf({ adapter, options }: AtBlock, entityId: string, tokenId: number): Promise<Reserve> {
  const [amount, debt] = await Promise.all([
    adapter.depository._reserves(entityId, tokenId, options),
    adapter.depository.debtOutstanding(entityId, tokenId, options),
  ]);
  return { amount: BigInt(amount), debt: decodeUint768(debt) };
}

/** `lockable` are shares and unlisted tokens: their Reserve can refuse to pay even without a debt. */
export type DisputeReading = Readonly<{
  block: number;
  preview: DisputePreview;
  /** Hypothetical settlement if open unexpired HTLC secrets are revealed before timeout. */
  previewIfRevealed?: DisputePreview | undefined;
  lockable: ReadonlySet<number>;
}>;

/** What a dispute over the present signed state of this Account would pay if it started now. */
export async function readAccountDispute(adapter: JAdapter, account: AccountReplica): Promise<DisputeReading> {
  const { disputeEvidenceKeys, previewDispute } = await import('../../../protocol/dispute/preview');
  const { buildCanonicalProofBatches } = await import('../../../protocol/dispute/proof-builder');
  const { domain, leftEntity, rightEntity, deltas } = account.state;
  const { secrets, ladders } = disputeEvidenceKeys(account);
  const tokenIds = [...deltas.keys()];
  return atOneBlock(adapter, domain.depositoryAddress, domain.chainId, async at => {
    const { depository } = at.adapter;
    const [reserves, revealedAt, ladderFill] = await Promise.all([
      Promise.all(tokenIds.map(async tokenId => {
        const [left, right] = await Promise.all([reserveOf(at, leftEntity, tokenId), reserveOf(at, rightEntity, tokenId)]);
        return [tokenId, { left, right }] as const;
      })),
      Promise.all(secrets.map(async hash => [hash, BigInt(await depository.secretReveals(hash, at.options))] as const)),
      Promise.all(ladders.map(async hash => [hash, Number(await depository.hashLadderReveals(hash, LATEST, at.options))] as const)),
    ]);
    const startedAtMs = Date.now();
    const reserveMap = new Map(reserves);
    const revealedMap = new Map(revealedAt);
    const ladderMap = new Map(ladderFill);
    const preview = previewDispute(account, {
      reserves: reserveMap, revealedAt: revealedMap, ladderFill: ladderMap, startedAtMs,
    });
    let previewIfRevealed: DisputePreview | undefined;
    if (preview.open.payments > 0) {
      const nowSec = BigInt(Math.floor(startedAtMs / 1000));
      const hypothetical = new Map(revealedMap);
      let added = false;
      for (const batch of buildCanonicalProofBatches(account)) {
        for (const payment of batch.payments) {
          const current = hypothetical.get(payment.hash) ?? 0n;
          const deadline = BigInt(payment.revealedUntilTimestamp);
          if (current === 0n && deadline >= nowSec) {
            hypothetical.set(payment.hash, nowSec > 0n ? nowSec : 1n);
            added = true;
          }
        }
      }
      if (added) {
        previewIfRevealed = previewDispute(account, {
          reserves: reserveMap, revealedAt: hypothetical, ladderFill: ladderMap, startedAtMs,
        });
      }
    }
    return {
      preview,
      ...(previewIfRevealed ? { previewIfRevealed } : {}),
      lockable: new Set(tokenIds.filter(tokenId => (at.registry.find(entry => entry.tokenId === tokenId)?.tokenType ?? 2) === 2)),
    };
  });
}

/** One token of a settled dispute as one side sees it. */
export type Lane = Readonly<{
  /** Collateral for each side. */
  mine: bigint;
  theirs: bigint;
  /** The claim beyond collateral, and who has to pay it. `short` is `paid` plus `debt`. */
  weOwe: boolean;
  short: bigint;
  paid: bigint;
  debt: bigint;
}>;

export function laneOf(result: DisputeTokenFinalization, isLeft: boolean): Lane {
  const { collateralAllocation: split, shortfall, reservePaid, newDebt } = result;
  const leftOwes = shortfall.leftToRight > 0n;
  const way = leftOwes ? 'leftToRight' : 'rightToLeft';
  return {
    mine: isLeft ? split.left : split.right,
    theirs: isLeft ? split.right : split.left,
    weOwe: shortfall[way] > 0n && leftOwes === isLeft,
    short: shortfall[way],
    paid: reservePaid[way],
    debt: newDebt[way],
  };
}
