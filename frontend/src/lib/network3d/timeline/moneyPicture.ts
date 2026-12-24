/**
 * What the table shows of the money, as comparable text, and which recorded frames change
 * none of it. A committed frame may only pass a signature on: the story folds such frames
 * into the step before, and the switch "Every recorded frame" still shows each of them.
 */

import type { Delta, RuntimeAdapterGraphFrame } from '@xln/core/node/api/public/runtime-module';
import { mergeRuntimeGraphProjections, projectRuntimeGraphFrame } from '../runtimeGraphProjection';
import { materializeRuntimeGraphReplicas } from '../runtimeGraphRender';
import { canonicalAccountId } from './networkCueFocus';
import { deriveNetworkStepMotion, reachedChain } from './networkStepMotion';
import type { NetworkTrail } from './networkTimelineSource';

type AccountMoney = { state: { deltas: ReadonlyMap<number, Delta> }; activeDispute?: unknown };
type MoneyHolder = {
  entityId?: string;
  state?: { reserves?: unknown; accounts?: ReadonlyMap<string, AccountMoney> | null } | null;
};
type MoneyHolders = ReadonlyMap<string, MoneyHolder>;

export const holderOf = (key: string, replica: MoneyHolder): string => String(replica.entityId || key.split(':')[0] || '').toLowerCase();

const inText = (value: unknown): string => JSON.stringify(value, (_, part: unknown) => (typeof part === 'bigint' ? String(part) : part));

/** Everything about an account that its bar shows. A currency without money or credit has no bar. */
const accountMoney = (account: AccountMoney): unknown[] => [
  Boolean(account.activeDispute),
  [...account.state.deltas].flatMap(([tokenId, { collateral, ondelta, offdelta, leftCreditLimit, rightCreditLimit, leftHold, rightHold }]) => {
    const shown = [collateral, ondelta + offdelta, leftCreditLimit, rightCreditLimit, leftHold, rightHold];
    return shown.some((amount) => amount !== 0n) ? [[tokenId, ...shown]] : [];
  }),
];

const accountPictures = (replicas: MoneyHolders): Map<string, string> => new Map([...replicas].flatMap(([key, replica]) => (
  [...(replica.state?.accounts ?? [])].map(([peer, account]): [string, string] => [canonicalAccountId(holderOf(key, replica), peer), inText(accountMoney(account))])
)));

/** Everything about the money that the table shows. Equal pictures need no motion. */
export const moneyPicture = (replicas: MoneyHolders): string => inText([
  // The newest copy of an account may lie with either bank; it is the same account.
  [...accountPictures(replicas)].sort(([left], [right]) => left.localeCompare(right)),
  [...replicas].map(([key, replica]) => [
    holderOf(key, replica),
    replica.state?.reserves instanceof Map ? [...replica.state.reserves] : replica.state?.reserves,
    (replica.state as { debts?: unknown } | null | undefined)?.debts,
  ]),
]);

/** Ids of the accounts whose bars differ between two frames. */
export const changedAccounts = (before: MoneyHolders, after: MoneyHolders): string[] => {
  if (before.size === 0) return [];
  const old = accountPictures(before);
  return [...accountPictures(after)].filter(([id, picture]) => old.get(id) !== picture).map(([id]) => id);
};

/** Heights of the frames that move no money, bring no bank and reach no chain. */
export const stillHeights = (trail: Pick<NetworkTrail, 'runtimeId' | 'index' | 'frames' | 'activity'>): ReadonlySet<number> => {
  const still = new Set<number>();
  const open = (frame: RuntimeAdapterGraphFrame) => {
    const projections = [projectRuntimeGraphFrame(frame, { runtimeId: trail.runtimeId, adapterKind: 'browser' })];
    return { projections, picture: moneyPicture(materializeRuntimeGraphReplicas(mergeRuntimeGraphProjections(projections, 'height'))) };
  };
  let before: ReturnType<typeof open> | null = null;
  for (const { height } of trail.index.frames) {
    const now = open(trail.frames[String(height)]!);
    const activity = trail.activity.filter((event) => Number(event.height) === height);
    if (before?.picture === now.picture && !reachedChain(deriveNetworkStepMotion({
      key: String(height), previous: before.projections, current: now.projections, activity,
    }))) still.add(height);
    before = now;
  }
  return still;
};
