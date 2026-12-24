import { create } from 'zustand';

/** When the person asked for each cancel. Once the hub has signed the request, no committed record names that moment. */
export const useCancelRequests = create<{
	askedAt: Readonly<Record<string, number>>;
	ask: (orderId: string) => void;
	forget: (orderId: string) => void;
}>(set => ({
	askedAt: {},
	ask: orderId => set(({ askedAt }) => ({ askedAt: { ...askedAt, [orderId]: Date.now() } })),
	forget: orderId => set(({ askedAt: { [orderId]: _forgotten, ...askedAt } }) => ({ askedAt })),
}));
