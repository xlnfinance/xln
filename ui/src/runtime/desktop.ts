export type DesktopRecoveryFile = {
	lookupKey: string;
	height: number;
	bytes: number;
	savedAt: number;
};

export type DesktopRecoveryStatus = {
	dir: string;
	customDir: string | null;
	files: DesktopRecoveryFile[];
	latestHeight: number;
};

export type FullNodeStatus = 'unconfigured' | 'invalid-directory' | 'missing-runtime' | 'starting' | 'running' | 'stopped' | 'failed';

export type XlnDesktopApi = {
	platform: 'desktop';
	stackOrigin: string;
	shell?: 'electron';
	onWalletAction?: (listener: (action: string) => void) => () => void;
	getVersion?: () => Promise<string>;
	getFullNodeStatus?: () => Promise<FullNodeStatus>;
	getRecoveryStatus?: () => Promise<DesktopRecoveryStatus>;
	saveRecoveryBundle?: (payload: {
		lookupKey: string;
		height: number;
		bundleJson: string;
	}) => Promise<{ ok: boolean; height: number; path: string; skipped?: string }>;
	pickRecoveryDir?: () => Promise<{ canceled: boolean; dir: string }>;
};

export function getDesktopBridge(): XlnDesktopApi | null {
	if (typeof window === 'undefined') return null;
	const candidate = (window as { xlnDesktop?: XlnDesktopApi }).xlnDesktop;
	return candidate && typeof candidate === 'object' ? candidate : null;
}
