import {
  deriveSwapNetAuthorization,
  isLeftEntity,
  planSwapCommand,
} from '../../../core/runtime.ts';
import { prepareSwapOrderForDimensions } from '../../../core/books/swap/types';
import type { CliSession } from '../session';
import { submitQueued } from '../session';
import { findAccount } from '../accounts';
import { formatAmount, requireToken } from '../presentation/tokens';
import { ensureCliProfiles } from '../profile-barrier';

export const placeSwap = async (
  session: CliSession,
  args: {
    hubEntityId: string;
    giveTokenId: number;
    wantTokenId: number;
    giveAmount: bigint;
    wantAmount: bigint;
  },
): Promise<number> => {
  const hubEntityId = args.hubEntityId.toLowerCase();
  const accountReplica = findAccount(session.env, session.entityId, hubEntityId);
  if (!accountReplica) throw new Error(`No account with hub ${hubEntityId}. Open it first.`);
  await ensureCliProfiles(session, [hubEntityId], 'CLI_SWAP');
  const hubProfile = session.env.gossip.getProfiles().find(
    profile => String(profile.entityId || '').toLowerCase() === hubEntityId,
  );
  if (!hubProfile || hubProfile.metadata?.isHub !== true) {
    throw new Error(`CLI_SWAP_HUB_PROFILE_UNAVAILABLE:${hubEntityId}`);
  }

  const dimensions = {
    giveTokenDecimals: requireToken(session, args.giveTokenId).decimals,
    wantTokenDecimals: requireToken(session, args.wantTokenId).decimals,
  };
  const preparedOrder = prepareSwapOrderForDimensions(
    args.giveTokenId,
    args.wantTokenId,
    args.giveAmount,
    args.wantAmount,
    dimensions,
  );
  if (!preparedOrder) throw new Error('CLI_SWAP_ORDER_TOO_SMALL');
  const priceTicks = preparedOrder.priceTicks;
  const feeBps = hubProfile.metadata.swapTakerFeeBps;
  if (typeof feeBps !== 'number' || !Number.isSafeInteger(feeBps) || feeBps < 0 || feeBps > 10_000) {
    throw new Error('SWAP_FEE_POLICY_UNAVAILABLE');
  }
  const swapNetAuthorization = deriveSwapNetAuthorization(
    preparedOrder.effectiveWant,
    feeBps,
  );

  // hubSignerId is the hub's validator id from gossip when known; for same-j
  // capacity planning the source account state is what matters. Use hub entity
  // id as a stable non-empty binder matching frontend when hub signer unknown.
  const hubSignerId = hubEntityId;
  const plan = planSwapCommand({
    mode: 'same',
    logicalTimestamp: session.env.state.timestamp,
    logicalHeight: session.env.state.height,
    routeValue: `same:${args.giveTokenId}/${args.wantTokenId}`,
    giveTokenId: args.giveTokenId,
    wantTokenId: args.wantTokenId,
    giveAmount: args.giveAmount,
    priceTicks,
    ...dimensions,
    ...swapNetAuthorization,
    source: {
      entityId: session.entityId,
      signerId: session.signerId,
      hubEntityId,
      hubSignerId,
      jurisdiction: session.jurisdictionName,
      account: accountReplica.state,
    },
  });

  if (plan.mode !== 'same') throw new Error(`CLI_SWAP_PLAN_MODE_MISMATCH:${plan.mode}`);
  return submitQueued(session.env, plan.runtimeInput, 'swap', 45_000);
};

type OwnOffer = { hubEntityId: string; offerId: string; words: string };

const ownOffers = (session: CliSession): OwnOffer[] => {
  const replica = [...session.env.state.eReplicas.values()].find(entry => entry.state.entityId === session.entityId);
  return [...replica?.state.accounts ?? []].flatMap(([hubEntityId, { state }]) => [...state.swapOffers.values()]
    .filter(offer => offer.makerIsLeft === isLeftEntity(session.entityId, hubEntityId))
    .map(offer => ({
      hubEntityId, offerId: offer.offerId,
      words: `${offer.offerId}  give ${formatAmount(session, offer.giveAmount, offer.giveTokenId)} for ${formatAmount(session, offer.wantAmount, offer.wantTokenId)}  hub ${hubEntityId}`,
    })));
};

export const formatOrders = (session: CliSession): string => {
  const offers = ownOffers(session);
  return offers.length > 0 ? offers.map(offer => offer.words).join('\n') : 'You have no open orders.';
};

/** The Hub withdraws an order at the request of its owner. What it filled before that stays filled. */
export const cancelOrder = async (session: CliSession, offerId: string): Promise<number> => {
  const offers = ownOffers(session).filter(offer => offer.offerId === offerId);
  const [offer] = offers;
  if (!offer) throw new Error(`You have no open order ${offerId}. Look at \`xln orders\`.`);
  if (offers.length > 1) throw new Error(`Two hubs have an order ${offerId}.`);
  return submitQueued(session.env, { runtimeTxs: [], entityInputs: [{
    entityId: session.entityId, signerId: session.signerId,
    entityTxs: [{ type: 'proposeCancelSwap', data: { counterpartyEntityId: offer.hubEntityId, offerId } }],
  }] }, 'cancel-order');
};
