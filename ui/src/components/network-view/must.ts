/** What the screen cannot be drawn without. A missing piece is a broken recording or a mistake here, and says which. */
export const must = <Value>(value: Value | null | undefined, what: string): Value => {
	if (value === null || value === undefined) throw new Error(`NETWORK_VIEW_MISSING:${what}`);
	return value;
};
