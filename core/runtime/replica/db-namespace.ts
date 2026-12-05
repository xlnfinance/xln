/** Normalize a runtime storage namespace identifier without node dependencies. */
export const normalizeDbNamespace = (value: string): string => value.trim().toLowerCase();
