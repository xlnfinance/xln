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

export const nodeMessages = {
	checking: 'Checking the local XLNC node…',
	unknown: 'Local XLNC status is unavailable.',
	unconfigured: 'Set up an XLNC observer on this computer to start it with the wallet.',
	'invalid-directory': 'Check the absolute path in XLNC_HOME and the network profile inside it.',
	'missing-runtime': 'This installation is missing the XLNC launcher. Reinstall the full desktop app.',
	starting: 'Starting the local XLNC observer…',
	running: 'The local XLNC observer is running. Check sync progress in the network details.',
	stopped: 'The local XLNC observer stopped. Quit and reopen the app to restart it.',
	failed: 'The local XLNC observer failed. Check your network connection, profile, Java and Besu, then quit and reopen the app.',
} satisfies Record<FullNodeStatus | 'checking' | 'unknown', string>;

/** A test observer can already run before mainnet opens. Omit setup prompts until launch. */
export function fullNodeMessage(launched: boolean, status: keyof typeof nodeMessages | undefined): string | null {
	if (status === undefined) return launched
		? 'Browsers and extensions use RPC. Run a full node on your computer to verify XLNC blocks locally.'
		: null;
	if (!launched && (status === 'checking' || status === 'unconfigured')) return null;
	return nodeMessages[status];
}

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
