import { zeroPadValue } from 'ethers';
import { isLeftEntity } from '../../../account/utils';
import type { EntityTx } from '../../../types/entity-tx';

export const buildExternalPayoutSettlement = (
  entityId: string, eoa: string, hub: string, amount: bigint,
): Extract<EntityTx, { type: 'settle_propose' }> => ({
  type: 'settle_propose',
  data: {
    counterpartyEntityId: hub,
    executorIsLeft: isLeftEntity(entityId, hub),
    memo: 'asset-c2r',
    ops: [{ type: 'c2r', tokenId: 1, amount }],
    continuation: {
      broadcast: true,
      actions: [{ type: 'r2e', receivingEntity: zeroPadValue(eoa, 32).toLowerCase(), tokenId: 1, amount }],
    },
  },
});
