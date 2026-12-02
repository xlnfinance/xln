export const prerender = true;
export const ssr = false;

export const load = () => ({
	chrome: 'hidden' as const,
	skipDeployLabel: true,
});
