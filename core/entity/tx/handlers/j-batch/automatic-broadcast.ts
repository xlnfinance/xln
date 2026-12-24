import type { EntityTx } from '../../../../types/entity-tx';

type Broadcast = Extract<EntityTx, { type: 'j_broadcast' }>;

/** The send that the Entity asks for by itself. It leaves every ordinary operation that the person has not signed. */
export const automaticBroadcast = (): Broadcast => ({ type: 'j_broadcast', data: { automatic: true } });

/** A send that the person signed, or that the Hub asks for to carry out its own rebalancing. */
export const isExplicitBroadcast = (tx: EntityTx): boolean => tx.type === 'j_broadcast' && tx.data.automatic !== true;
