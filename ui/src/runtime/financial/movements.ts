import { useMemo } from 'react';
import type { RuntimeAdapterReadQuery, RuntimeActivityEvent } from '@xln/core/node/api/public/runtime-module';
import { useAdapterRead } from '../hooks';

/** Record types read for this wallet; `movement.technical` separates money from protocol records. */
export const USER_ACTIVITY_TYPES = ['payment', 'htlc', 'swap', 'cross_swap', 'lending', 'settlement', 'account', 'j_event', 'j_batch'];

export { walletMovements } from './movement-projection';
export type { Movement } from './movement-projection';
import { walletMovements, type Movement } from './movement-projection';
import { useDirectTransfers, withDirectTransfers } from './direct-transfers';

type ActivityPage = {
	events?: RuntimeActivityEvent[];
	latestHeight?: number;
	nextBeforeHeight?: number | null;
	availability?: 'complete' | 'partial';
	unavailableThroughHeight?: number;
};

export function useMovements(
	entityId: string | null,
	types: readonly string[],
	limit: number,
	accountIds: readonly string[],
	filters: RuntimeAdapterReadQuery = {},
): {
	nextBeforeHeight: number | null;
	/** Frames through this height are not on this device (e.g. before a restore). */
	unavailableThroughHeight: number;
	partial: boolean;
	movements: Movement[];
	loading: boolean;
	error: string | null;
	refresh: () => void;
} {
	const query = useMemo(() => ({ ...filters, limit, types: [...types], ...(entityId ? { entityId } : {}) }), [entityId, limit, types, filters]);
	const page = useAdapterRead<ActivityPage>(entityId ? 'activity' : null, query);
	const accountsKey = accountIds.join(',');
	const recorded = useMemo(
		() => walletMovements(page.data?.events ?? [], entityId, accountsKey ? accountsKey.split(',') : []),
		[page.data, entityId, accountsKey],
	);
	const direct = useDirectTransfers(types.includes('j_batch') ? entityId : null);
	const movements = useMemo(
		() => (page.data ? withDirectTransfers(recorded, direct, query, page.data.nextBeforeHeight ?? null) : recorded),
		[page.data, recorded, direct, query],
	);
	return {
		movements,
		loading: page.loading,
		error: page.error,
		refresh: page.refresh,
		nextBeforeHeight: page.data?.nextBeforeHeight ?? null,
		unavailableThroughHeight: page.data?.unavailableThroughHeight ?? 0,
		partial: page.data?.availability === 'partial',
	};
}
