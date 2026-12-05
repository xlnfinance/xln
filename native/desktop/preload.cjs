const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('xlnDesktop', {
	platform: 'desktop',
	shell: 'electron',
	notifyPaymentWake(payload) {
		return ipcRenderer.invoke('xln-desktop-notify-payment-wake', payload);
	},
	getVersion() {
		return ipcRenderer.invoke('xln-desktop-version');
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
