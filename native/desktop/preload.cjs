const { contextBridge, ipcRenderer } = require('electron');

let focused = false;
const listeners = new Set();
ipcRenderer.on('xln-wallet-focus', (_event, value) => {
	focused = value === true;
	for (const listener of listeners) listener(focused);
});

contextBridge.exposeInMainWorld('xlnDesktop', {
	platform: 'desktop',
	shell: 'electron',
	stackOrigin: ipcRenderer.sendSync('xln-desktop-stack-origin'),
	onWalletAction(listener) {
		const receive = (_event, action) => listener(action);
		ipcRenderer.on('xln-wallet-action', receive);
		return () => ipcRenderer.removeListener('xln-wallet-action', receive);
	},
	onWalletFocus(listener) {
		listeners.add(listener);
		listener(focused);
		return () => listeners.delete(listener);
	},
	setUnreadCount(count) {
		if (arguments.length !== 1 || !Number.isSafeInteger(count) || count < 0) throw new TypeError('XLN_DESKTOP_COUNT_INVALID');
		ipcRenderer.send('xln-desktop-unread-count', count);
	},
	getVersion() {
		return ipcRenderer.invoke('xln-desktop-version');
	},
	getFullNodeStatus() {
		return ipcRenderer.invoke('xln-desktop-full-node-status');
	},
	getStackInfo() {
		return ipcRenderer.invoke('xln-desktop-stack-info');
	},
	keychainStatus() {
		return ipcRenderer.invoke('xln-desktop-keychain-status');
	},
	encryptSecret(plaintext) {
		return ipcRenderer.invoke('xln-desktop-keychain-encrypt', plaintext);
	},
	decryptSecret(ciphertextBase64) {
		return ipcRenderer.invoke('xln-desktop-keychain-decrypt', ciphertextBase64);
	},
	getRecoveryStatus() {
		return ipcRenderer.invoke('xln-desktop-recovery-status');
	},
	saveRecoveryBundle(payload) {
		return ipcRenderer.invoke('xln-desktop-save-recovery-bundle', payload);
	},
	pickRecoveryDir() {
		return ipcRenderer.invoke('xln-desktop-pick-recovery-dir');
	},
});

ipcRenderer.on('xln-desktop-deeplink', (_event, url) => {
	window.dispatchEvent(new CustomEvent('xln-native-deeplink', {
		detail: { url, source: 'desktop-protocol' },
	}));
});

window.addEventListener('DOMContentLoaded', () => {
	window.dispatchEvent(new CustomEvent('xln-native-ready', {
		detail: { platform: 'desktop', shell: 'electron' },
	}));
});
