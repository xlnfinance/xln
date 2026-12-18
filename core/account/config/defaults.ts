import { asTokenId, type TokenId } from '../../protocol/units';
import type { JurisdictionConfig } from '../../protocol/config/jurisdiction-config';
import type { RebalancePolicy } from '../../types/finance/rebalance';
import {
  requireCatalogAnchor,
  usdMicrosToAnchoredAmount,
  usdMicrosToTokenAmount,
  wholeUsdToAnchoredAmount,
  type AnchoredToken,
  type TokenUsdAnchor,
} from '../../jurisdiction/machine/config/usd-reference-rate';

export const DEFAULT_ACCOUNT_TOKEN_IDS = [asTokenId(1), asTokenId(3), asTokenId(2)] as const; // USDC, USDT, WETH

type TokenlessHubRawOverrides = {
  c2rWithdrawSoftLimit?: bigint;
  rebalanceBaseFee?: bigint;
  rebalanceGasFee?: bigint;
};

export const tokenlessHubRawOverrideFields = (config: TokenlessHubRawOverrides): string[] =>
  [
    config.rebalanceBaseFee !== undefined ? 'rebalanceBaseFee' : '',
    config.c2rWithdrawSoftLimit !== undefined ? 'c2rWithdrawSoftLimit' : '',
    config.rebalanceGasFee !== undefined ? 'rebalanceGasFee' : '',
  ].filter(Boolean);

export const assertNoTokenlessHubRawOverrides = (config: TokenlessHubRawOverrides): void => {
  const forbidden = tokenlessHubRawOverrideFields(config);
  if (forbidden.length > 0) {
    throw new Error(`HUB_REBALANCE_TOKENLESS_RAW_OVERRIDE_FORBIDDEN:${forbidden.join(',')}`);
  }
};

// Default rebalance policy and fees exist only for anchored tokens: a token id
// with a reference row in the Entity's committed config
// (`entityTokenUsdAnchors`). Account deltas may hold any u16 token id (genesis
// add_delta, tokens the Foundation listed after genesis), so every hub
// rebalance path resolves the anchor before pricing one.
//
// The `...ForToken(tokenId)` forms price by the built-in catalog slot alone.
// They are for callers outside an Entity frame (UI valuation, development
// tooling); inside a frame use the anchor forms with `entityTokenUsdAnchors`.
//
// Protocol USD amounts; each converts to raw token units through the one
// committed reference rate (usd-reference-rate.ts). Rust twins:
// `entity-kernel` hub_rebalance/open_account/credit_request, runtime inbound_genesis.
const DEFAULT_REBALANCE_POLICY_USD = { r2cRequestSoftLimit: 500n, hardLimit: 10_000n, maxFee: 15n } as const;
const REBALANCE_BASE_FEE_USD_MICROS = 100_000n; // $0.10
const CREDIT_REQUEST_CAP_USD = 0n;

const policyFromWholeUsd = (
  anchor: AnchoredToken,
  usd: { r2cRequestSoftLimit: bigint; hardLimit: bigint; maxFee: bigint },
): RebalancePolicy => {
  const r2cRequestSoftLimit = wholeUsdToAnchoredAmount(anchor, usd.r2cRequestSoftLimit);
  const hardLimit = wholeUsdToAnchoredAmount(anchor, usd.hardLimit);
  const maxAcceptableFee = wholeUsdToAnchoredAmount(anchor, usd.maxFee);
  if (r2cRequestSoftLimit <= 0n || hardLimit < r2cRequestSoftLimit) {
    throw new Error(`REBALANCE_POLICY_USD_INVALID:token=${anchor.tokenId}`);
  }
  return { r2cRequestSoftLimit, hardLimit, maxAcceptableFee };
};

export const getDefaultRebalancePolicy = (anchor: AnchoredToken): RebalancePolicy =>
  policyFromWholeUsd(anchor, DEFAULT_REBALANCE_POLICY_USD);

export const getDefaultRebalanceBaseFee = (anchor: AnchoredToken): bigint =>
  usdMicrosToAnchoredAmount(anchor, REBALANCE_BASE_FEE_USD_MICROS);

export const getDefaultRebalancePolicyForToken = (tokenId: TokenId): RebalancePolicy =>
  getDefaultRebalancePolicy(requireCatalogAnchor(tokenId));

export const getDefaultRebalanceBaseFeeForToken = (tokenId: TokenId): bigint =>
  usdMicrosToTokenAmount(tokenId, REBALANCE_BASE_FEE_USD_MICROS);

/**
 * Largest automatic credit line a hub grants in answer to a committed
 * `credit_request`. Disabled (`0n`) in canonical consensus to prevent
 * unauthenticated sybil drains; credit lines are granted explicitly by hub
 * governance (`set_credit_limit`) or an off-chain policy service (e.g.
 * testnet Hashcash CreditOfficer). `undefined` for an unanchored token: a USD
 * cap has no amount in a token with no reference rate.
 */
export const getCreditRequestCap = (anchor: TokenUsdAnchor): bigint | undefined =>
  anchor.kind === 'anchored' ? wholeUsdToAnchoredAmount(anchor, CREDIT_REQUEST_CAP_USD) : undefined;

const wholeUsd = (tokenId: TokenId, value: number): bigint => {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`REBALANCE_POLICY_USD_INVALID:token=${tokenId}:value=${String(value)}`);
  }
  return BigInt(Math.floor(value));
};

/**
 * Both sides seed byte-identical Account rebalance policy from committed
 * jurisdiction config. No UI or ambient Runtime defaults enter this path.
 */
export const resolveJurisdictionRebalanceDefaults = (
  jurisdiction: JurisdictionConfig | undefined,
  anchor: AnchoredToken,
): RebalancePolicy => {
  const raw = jurisdiction?.rebalancePolicyUsd;
  if (!raw) return getDefaultRebalancePolicy(anchor);
  return policyFromWholeUsd(anchor, {
    r2cRequestSoftLimit: wholeUsd(anchor.tokenId, raw.r2cRequestSoftLimit),
    hardLimit: wholeUsd(anchor.tokenId, raw.hardLimit),
    maxFee: wholeUsd(anchor.tokenId, raw.maxFee),
  });
};
