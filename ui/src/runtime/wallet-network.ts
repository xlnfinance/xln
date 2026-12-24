import { getJurisdictionIdentityRef } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import type { RuntimeAdapterEntitySummary } from '@xln/core/node/api/public/runtime-module';
import type { WalletView } from './views';

/**
 * Whether an Entity lives on the network of the wallet on the screen. Another computer may show the same network under
 * another name, so only its chain and contracts decide. An Entity that has not published its network is not ruled out.
 */
export function onWalletNetwork({ jurisdiction }: Pick<RuntimeAdapterEntitySummary, 'jurisdiction'>, { frame }: Pick<WalletView, 'frame'>): boolean {
  const theirs = getJurisdictionIdentityRef(jurisdiction);
  const own = getJurisdictionIdentityRef(frame?.activeEntity?.core?.config.jurisdiction);
  return !theirs || !own || theirs === own;
}
