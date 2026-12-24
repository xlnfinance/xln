import { decodeUsdReferenceTokens } from '@xln/core/jurisdiction/adapter/kernel/jurisdiction-loader';
import { resolveTokenUsdAnchor, type AnchoredToken } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import { asTokenId } from '@xln/core/protocol/units';
import type { UsdReferenceToken } from '@xln/core/protocol/config/jurisdiction-config';
import type { Stack } from './hosted';
import type { WalletView } from './views';

const DOLLAR_MICROS = 1_000_000n;

/**
 * The dollar of a network: an asset that its own configuration names with a dollar rate of one. Test money, the first
 * Account and the examples are counted in it. Several: the one listed first. None: null, and the screen says so.
 */
export function moneyAsset(references: readonly UsdReferenceToken[] | undefined): AnchoredToken | null {
  let money: AnchoredToken | null = null;
  for (const { tokenId } of references ?? []) {
    const anchor = resolveTokenUsdAnchor(references, asTokenId(tokenId));
    if (anchor.kind === 'anchored' && anchor.usdMicros === DOLLAR_MICROS && (!money || anchor.tokenId < money.tokenId)) money = anchor;
  }
  return money;
}

/** The dollar of the network of the Entity on the screen. Undefined while its state is still loading. */
export function walletMoney(wallet: WalletView): AnchoredToken | null | undefined {
  const jurisdiction = wallet.frame?.activeEntity?.core?.config.jurisdiction;
  return jurisdiction && moneyAsset(jurisdiction.usdReferenceTokens);
}

/** The same before a wallet exists, from the record of the network as the site serves it. */
export function stackMoney(stack: Stack, key: string): AnchoredToken | null {
  const networks = stack.jurisdictionsPayload?.['jurisdictions'] as Record<string, { tokens?: unknown }> | undefined;
  const tokens = networks?.[key]?.tokens;
  return tokens === undefined ? null : moneyAsset(decodeUsdReferenceTokens(tokens, `JURISDICTION_${key}_TOKENS`));
}
