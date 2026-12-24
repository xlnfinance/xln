import { resolveTokenUsdAnchor } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import { asTokenId } from '@xln/core/protocol/units';
import { useAccountDoc, useEntityCore } from '../runtime/views';

/** Stands beside every control that raises the limit of one token. A token without a committed rate has no dollar value. */
export function OutsideUsdLimit({ entityId, hubId, tokenId }: { entityId: string; hubId: string; tokenId: number }) {
  const core = useEntityCore(entityId);
  const policy = useAccountDoc(entityId, hubId)?.creditorPolicy;
  if (!core || !policy || policy.usdCreditLimitMinor === null) return null;
  const { kind } = resolveTokenUsdAnchor(core.config.jurisdiction?.usdReferenceTokens, asTokenId(tokenId));
  return kind === 'unanchored' ? <p className="note">Not counted in your dollar limit</p> : null;
}
