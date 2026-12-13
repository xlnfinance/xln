import type { JurisdictionConfig } from '../../../entity/types';
import { connectJurisdictionAdapter } from './jurisdiction';

export const debugFundReserves = async (
  jurisdiction: JurisdictionConfig,
  entityId: string,
  tokenId: number,
  amount: string,
) => {
  const jadapter = await connectJurisdictionAdapter(jurisdiction);
  const events = await jadapter.debugFundReserves(entityId, tokenId, BigInt(amount));
  return { events };
};
