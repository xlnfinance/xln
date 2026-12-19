import { getCrossJurisdictionRouteRemainingAmounts } from '../../../core/extensions/cross-j/orderbook';
import { serializeTaggedJson } from '../../../core/protocol/serialization';
import type { CrossJurisdictionSwapRoute } from '../../../core/types/cross-jurisdiction';
import { entityCommandActions, readFrameDraft, signFrame } from './account';
import type { AccountFrameDraft, EntityCommandRequest } from './account';
import { assertCrossJCurrent, crossJDeadline, signBeforeCrossJDeadline } from './signing/cross-j-deadline';
import { hosted } from '../hosted';
import type { PreparedFrame } from '../hosted';
import type { Offer, Targets } from './terms';
import { signTyped } from '../metamask';
import type { Wallet } from '../metamask';

type BoundCommand = EntityCommandRequest & { entityId: string };
type BoundFrame = PreparedFrame & { entityId: string };
export type CrossStatus = {
  runId: string;
  status: string;
  accountPairReady?: boolean;
  accountPairExpired: boolean;
  next?: 'hubCover';
  route?: CrossJurisdictionSwapRoute;
};
type CrossPair<T> = [target: T, source: T];
export type CrossDraft =
  | { kind: 'commands'; route: CrossJurisdictionSwapRoute; commands: CrossPair<BoundCommand>; signatures: string[] }
  | { kind: 'frames'; lane: 'intent' | 'accounts'; expiresAt: number | null; frames: CrossPair<AccountFrameDraft> };

function assertRoute(route: CrossJurisdictionSwapRoute, offer: Offer, targets: Targets) {
  const { terms } = offer;
  const { source, target } = route;
  if (
    source.entityId !== targets.source.entityId ||
    source.counterpartyEntityId !== targets.source.hubEntityId ||
    source.tokenId !== targets.source.tokenId ||
    source.amount !== terms.amount ||
    target.entityId !== targets.target.hubEntityId ||
    target.counterpartyEntityId !== targets.target.entityId ||
    target.tokenId !== targets.target.tokenId ||
    target.amount !== terms.targetGross ||
    route.priceTicks !== terms.priceTicks ||
    !route.expiresAt ||
    route.expiresAt > terms.expiresAt
  )
    throw new Error('The Cross-J route does not match the authorized accounts, quote and deadline.');
  crossJDeadline(true, route);
}

function assertPair<T extends { entityId: string }>(entries: T[], targets: Targets): asserts entries is CrossPair<T> {
  if (
    entries.length !== 2 ||
    entries[0]?.entityId !== targets.target.entityId ||
    entries[1]?.entityId !== targets.source.entityId
  ) {
    throw new Error('The hosted Cross-J request does not match the two bound Entities.');
  }
}

export async function prepareCross(targets: Targets, offer: Offer): Promise<CrossDraft> {
  const { route, commands } = await hosted<{ route: CrossJurisdictionSwapRoute; commands: BoundCommand[] }>(
    'cross-j/prepare',
    { entityId: targets.source.entityId },
  );
  assertRoute(route, offer, targets);
  assertPair(commands, targets);
  return { kind: 'commands', route, commands, signatures: [] };
}

export async function progressCrossCommand(
  wallet: Wallet,
  targets: Targets,
  draft: Extract<CrossDraft, { kind: 'commands' }>,
): Promise<CrossDraft> {
  const index = draft.signatures.length;
  const binding = index === 0 ? targets.target : targets.source;
  const request = draft.commands[index];
  if (!request) throw new Error('The Cross-J signing pair is already complete.');
  const actions = entityCommandActions(request, binding, wallet);
  const [action] = actions;
  if (
    actions.length !== 1 ||
    action?.type !== 'prepareCrossJurisdictionSwap' ||
    serializeTaggedJson(action.data.route) !== serializeTaggedJson(draft.route)
  )
    throw new Error('The signed intent must contain the exact authorized Cross-J route.');
  const expiresAt = crossJDeadline(true, draft.route);
  const signature = await signBeforeCrossJDeadline(expiresAt, check =>
    signTyped(wallet, binding, request, undefined, check),
  );
  const signatures = [...draft.signatures, signature];
  if (signatures.length === 1) return { ...draft, signatures };
  assertCrossJCurrent(expiresAt);
  const { route, frames } = await hosted<{ route: CrossJurisdictionSwapRoute; frames: BoundFrame[] }>(
    'cross-j/verify',
    {
      entityId: targets.source.entityId,
      commands: draft.commands.map(({ entityId, digest }, i) => ({ entityId, digest, signature: signatures[i] })),
    },
  );
  if (
    serializeTaggedJson(route) !== serializeTaggedJson(draft.route) ||
    frames.some((frame, i) => frame.digest !== draft.commands[i]?.digest)
  ) {
    throw new Error('The prepared frames do not certify the signed Cross-J route.');
  }
  assertPair(frames, targets);
  assertCrossJCurrent(expiresAt);
  return {
    kind: 'frames',
    lane: 'intent',
    expiresAt,
    frames: [readFrameDraft(frames[0], targets.target), readFrameDraft(frames[1], targets.source)],
  };
}

export async function prepareCrossAccounts(targets: Targets): Promise<CrossDraft> {
  const { opening, route, frames } = await hosted<{
    opening: boolean;
    route: CrossJurisdictionSwapRoute;
    frames: BoundFrame[];
  }>('cross-j/accounts/prepare', { entityId: targets.source.entityId });
  assertPair(frames, targets);
  return {
    kind: 'frames',
    lane: 'accounts',
    expiresAt: crossJDeadline(opening, route),
    frames: [readFrameDraft(frames[0], targets.target), readFrameDraft(frames[1], targets.source)],
  };
}

function frameReady(frame: AccountFrameDraft) {
  return frame.submission.signatures.length === frame.proofs.length;
}

export function nextCrossFrame(draft: Extract<CrossDraft, { kind: 'frames' }>) {
  return draft.frames.find(frame => !frameReady(frame));
}

export async function progressCrossFrame(
  wallet: Wallet,
  targets: Targets,
  draft: Extract<CrossDraft, { kind: 'frames' }>,
): Promise<CrossDraft | null> {
  const [target, source] = draft.frames;
  const next = nextCrossFrame(draft);
  if (next) {
    const signed = await signBeforeCrossJDeadline(draft.expiresAt, check => signFrame(wallet, next, check));
    return { ...draft, frames: next === target ? [signed, source] : [target, signed] };
  }
  const endpoint = draft.lane === 'intent' ? 'cross-j/commit' : 'cross-j/accounts/commit';
  assertCrossJCurrent(draft.expiresAt);
  await hosted(endpoint, {
    entityId: targets.source.entityId,
    frames: [target.submission, source.submission],
  });
  return null;
}

export function crossClosed(status: CrossStatus | null) {
  if (status?.status !== 'settled' || status.route?.status !== 'settled') return false;
  const { sourceRemaining, targetRemaining } = getCrossJurisdictionRouteRemainingAmounts(status.route);
  return sourceRemaining === 0n && targetRemaining === 0n;
}
