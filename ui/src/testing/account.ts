import type { JurisdictionConfig } from '@xln/core/protocol/config/jurisdiction-config';
import {
  creditorRiskTransitionError,
  evaluateAccountCreditorPolicy,
  normalizeAccountCreditPolicyRecord,
} from '@xln/core/account/credit-policy';
import type { AccountCreditorEvaluation } from '@xln/core/account/credit-policy/types';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { deriveDelta } from '@xln/core/account/utils';
import { asTokenId } from '@xln/core/protocol/units';
import type { AccountReplica, Delta } from '@xln/core/types/account';
import { accountNetBalance } from '@xln/frontend/lib/utils/ui/accountBalance';
import type { TokenCatalogEntry } from '../runtime/token-meta';
import type { AccountTokenView } from '../runtime/views';

const LEFT = `0x${'11'.repeat(32)}`;
const RIGHT = `0x${'22'.repeat(32)}`;

/** Tokens 1 to 3 have a committed dollar rate. Every other id has none. */
export const usdReferenceTokens: NonNullable<JurisdictionConfig['usdReferenceTokens']> = (['USDC', 'WETH', 'USDT'] as const).map((asset, index) => ({
  asset,
  tokenId: index + 1,
  address: `0x${String(index + 1).repeat(40)}`,
}));

/** Token 4 is a listed token without a rate. */
export const catalog: readonly TokenCatalogEntry[] = ['USDC', 'WETH', 'USDT', 'SHARE'].map((symbol, index) => ({
  tokenId: asTokenId(index + 1),
  symbol,
  name: symbol,
  decimals: asTokenDecimals(symbol === 'WETH' ? 18 : 6),
}));

/** One token of an Account as the wallet projects it for one side. */
export function lane(tokenId: number, terms: Partial<Delta> = {}, isLeft = true): AccountTokenView {
  const delta: Delta = {
    tokenId,
    collateral: 0n,
    ondelta: 0n,
    offdelta: 0n,
    leftCreditLimit: 0n,
    rightCreditLimit: 0n,
    leftAllowance: 0n,
    rightAllowance: 0n,
    leftHold: 0n,
    rightHold: 0n,
    ...terms,
  };
  const derived = deriveDelta(delta, isLeft);
  return { tokenId, delta, derived, signed: accountNetBalance(derived) };
}

const accountOf = (rows: readonly Delta[]): AccountReplica => {
  const deltas: ReadonlyMap<number, Delta> = new Map(rows.map(delta => [delta.tokenId, delta]));
  return { state: { leftEntity: LEFT, rightEntity: RIGHT, deltas } } as AccountReplica;
};

type OwnLimits = { caps?: Record<number, bigint>; isLeft?: boolean };

const entityWith = (usdCreditLimitMinor: bigint | null, { caps = {}, isLeft = true }: OwnLimits) => {
  const [entityId, peer] = isLeft ? [LEFT, RIGHT] : [RIGHT, LEFT];
  const record = normalizeAccountCreditPolicyRecord({ usdCreditLimitMinor, tokenHardLimits: caps }, 1);
  return { peer, state: { entityId, config: { jurisdiction: { usdReferenceTokens } }, accountCreditPolicies: { [peer]: record } } };
};

/** The limits that one side set for the other, judged by the engine itself. */
export function limitsOf(
  tokens: readonly AccountTokenView[],
  usdCreditLimitMinor: bigint | null,
  own: OwnLimits = {},
): AccountCreditorEvaluation {
  const { peer, state } = entityWith(usdCreditLimitMinor, own);
  const accounts = new Map([[peer, accountOf(tokens.map(token => token.delta))]]);
  return evaluateAccountCreditorPolicy({ ...state, timestamp: 1, accounts }, peer);
}

/** Why the engine of the left side refuses the frame in which the right side locks `amount` for it. */
export function lockRefusal(
  tokens: readonly AccountTokenView[],
  usdCreditLimitMinor: bigint | null,
  caps: Record<number, bigint>,
  tokenId: number,
  amount: bigint,
): string | undefined {
  const { peer, state } = entityWith(usdCreditLimitMinor, { caps });
  const before = tokens.map(token => token.delta);
  const after = before.map(delta => (delta.tokenId === tokenId ? { ...delta, rightHold: delta.rightHold + amount } : delta));
  return creditorRiskTransitionError(state, peer, accountOf(before), accountOf(after));
}
