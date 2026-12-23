import {
  accountTransitionView,
  beginAccountTransition,
  discardAccountTransition,
  publishAccountTransition,
} from '../../../account/state/candidate-overlay';
import { handleSwapResolve } from '../../../account/tx/handlers/swap/resolve/index';
import { markWorkingOrderbookOffer, type NormalizedOrderbookOffer } from '../../../books/swap/swap-execution';
import {
  SWAP_LOT_SCALE,
  getStaticSwapTokenDimensions,
  getSwapExactQuoteLotMultipleAtPriceForDimensions,
} from '../../../books/swap/types';
import { processOrderbookSwaps } from '../../../entity/tx/handlers/account/index';
import type { AccountReplica, AccountTx } from '../../../types/account';
import { catalogTokenRegistry } from '../../helpers/j-replica';

/** Named accounts, markets and the committed-frame drivers of the orderbook matching suites. */
export const TESTNET_STACK = `stack:31337:0x${'11'.repeat(20)}`;

export const TRON_STACK = `stack:31338:0x${'22'.repeat(20)}`;

export const CROSS_WETH_USDC_PAIR = `cross:${TESTNET_STACK}:2/${TRON_STACK}:1`;

export const CROSS_USDC_USDC_PAIR = `cross:${TESTNET_STACK}:1/${TRON_STACK}:1`;

const fixtureEntityId = (byte: string): string => `0x${byte.repeat(32)}`;

export const HUB_ENTITY = fixtureEntityId('01');
export const ALICE = fixtureEntityId('02');
export const MAKER_ACCOUNT = fixtureEntityId('03');
export const MAKER_ACCOUNT_ONE = fixtureEntityId('04');
export const MAKER_ACCOUNT_TWO = fixtureEntityId('05');
export const ALICE_MAKER_ACCOUNT = fixtureEntityId('06');
export const ALICE_TAKER_ACCOUNT = fixtureEntityId('07');
export const ASK_MAKER_ACCOUNT = fixtureEntityId('08');
export const BID_MAKER_ACCOUNT = fixtureEntityId('09');
export const BOB_MAKER_ACCOUNT = fixtureEntityId('0a');
export const FAR_MAKER_ACCOUNT = fixtureEntityId('0b');
export const NEAR_MAKER_ACCOUNT = fixtureEntityId('0c');
export const NEW_TAKER_ACCOUNT = fixtureEntityId('0d');
export const TAKER_ACCOUNT = fixtureEntityId('0e');
export const MAKER_ENTITY = fixtureEntityId('0f');
export const TAKER_ENTITY = fixtureEntityId('10');
export const FIXTURE_PEER = fixtureEntityId('11');
export const MAKER_ONE = fixtureEntityId('12');
export const MAKER_TWO = fixtureEntityId('13');
export const BOB = fixtureEntityId('14');

export const orderKey = (entityId: string, offerId: string): string => `${entityId}:${offerId}`;

export const exactWethBaseAmount = (priceTicks: bigint, minimumLots: bigint): bigint => {
  const multiple = getSwapExactQuoteLotMultipleAtPriceForDimensions(18, 6, priceTicks);
  return ((minimumLots + multiple - 1n) / multiple) * multiple * SWAP_LOT_SCALE;
};

export const withZeroFeeTestAuthorization = <T extends { wantAmount: bigint }>(
  offer: T,
): T & {
  maxFee: bigint;
  minNetReceive: bigint;
} => ({
  maxFee: 0n,
  minNetReceive: offer.wantAmount,
  ...getStaticSwapTokenDimensions(Number(Reflect.get(offer, 'giveTokenId')), Number(Reflect.get(offer, 'wantTokenId'))),
  ...offer,
});

export const processCommittedOrderbookSwaps = (
  state: Parameters<typeof processOrderbookSwaps>[0],
  offers: NormalizedOrderbookOffer[],
  options?: Omit<Parameters<typeof processOrderbookSwaps>[2], 'tokenRegistry'>,
) =>
  processOrderbookSwaps(
    state,
    offers.map(offer => markWorkingOrderbookOffer(withZeroFeeTestAuthorization(offer))),
    { tokenRegistry: catalogTokenRegistry, ...options },
  );

export const applyFixtureSwapResolve = async (
  account: AccountReplica,
  tx: Extract<AccountTx, { type: 'swap_resolve' }>,
  byLeft: boolean,
) => {
  const owner = beginAccountTransition(account);
  try {
    const result = await handleSwapResolve(accountTransitionView(owner), tx, byLeft, 1);
    if (!result.ok) {
      discardAccountTransition(owner);
      return result;
    }
    publishAccountTransition(account, owner);
    return result;
  } catch (error) {
    if (owner.lifecycle.status === 'active') discardAccountTransition(owner);
    throw error;
  }
};
