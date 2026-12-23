const { paymentNotification } = require('./security.cjs');

function unreadUpdate(previous, values, hidden) {
	const [count] = values;
	if (values.length !== 1 || !Number.isSafeInteger(count) || count < 0 || count === previous) return null;
	// A fresh renderer replaces the lost projection without replaying its notifications.
	return { count, notify: hidden && previous !== null && count > previous };
}

function trayStatus(unread, stopped) {
	if (stopped) return {
		title: 'stopped',
		hint: 'This Mac is no longer receiving payments. Choose Open Xln Wallet and unlock your wallet to resume.',
		payload: null,
	};
	const payload = unread ? paymentNotification(unread) : null;
	return { title: unread ? String(unread) : '', hint: payload?.body ?? 'Open Xln Wallet', payload };
}

// This menu never opens a wallet on the user's behalf. At login even the
// renderer stays unloaded until the user chooses Open or follows a link.
function loginMenuItem(app, dialog) {
	return {
		label: 'Open at Login',
		type: 'checkbox',
		checked: app.getLoginItemSettings().openAtLogin,
		click: item => {
			try {
				app.setLoginItemSettings({ openAtLogin: item.checked });
				const actual = app.getLoginItemSettings();
				item.checked = actual.openAtLogin;
				if (actual.status === 'requires-approval') {
					dialog.showErrorBox('Xln Wallet needs approval', 'Allow Xln Wallet in System Settings → General → Login Items.');
				}
			} catch (error) {
				item.checked = app.getLoginItemSettings().openAtLogin;
				dialog.showErrorBox('Xln Wallet could not change login settings', error.message);
			}
		},
	};
}

function walletActions(openAction) {
	return ['Pay', 'Receive', 'Swap'].map(label => ({ label, click: () => openAction(label.toLowerCase()) }));
}

function installWalletTray({ iconPath, baseUrl, getWindow, showWallet, openAction, isExiting }) {
	const { app, dialog, ipcMain, Menu, nativeImage, Notification, Tray } = require('electron');
	const mac = process.platform === 'darwin';
	const icon = nativeImage.createFromPath(iconPath);
	if (mac) {
		if (icon.isEmpty() || icon.getSize().width !== 18 || !icon.getScaleFactors().includes(2)) throw new Error('XLN_TRAY_ICON_INVALID');
		icon.setTemplateImage(true);
	}
	const tray = new Tray(icon);
	const menu = Menu.buildFromTemplate([
		{ label: 'Open Xln Wallet', click: showWallet },
		{ type: 'separator' },
		...walletActions(openAction),
		{ type: 'separator' },
		{ label: 'Hide Xln Wallet', click: () => getWindow()?.hide() },
		{ type: 'separator' },
		...(mac && app.isPackaged ? [loginMenuItem(app, dialog)] : []),
		{ label: 'Quit Xln Wallet…', click: () => app.quit() },
	]);
	tray.setContextMenu(menu);
	if (!mac) tray.on('click', showWallet);

	let unread = 0;
	let notice = null;
	let timer = null;
	const inBackground = win => !win.isVisible() || !win.isFocused();
	function refresh(stopped = false) {
		const { title, hint, payload } = trayStatus(unread ?? 0, stopped);
		if (mac) tray.setTitle(title);
		tray.setToolTip(hint);
		if (stopped) return dialog.showErrorBox('Xln Wallet stopped', hint);
		return payload;
	}
	refresh();
	ipcMain.on('xln-desktop-unread-count', (event, ...values) => {
		const win = getWindow();
		if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) return;
		if (!event.senderFrame?.url.startsWith(baseUrl + '/')) return;
		const update = unreadUpdate(unread, values, inBackground(win));
		if (!update) return;
		clearNotice();
		unread = update.count;
		const payload = refresh();
		if (!update.notify || !payload || !Notification.isSupported()) return;
		// The menu is current immediately. Only the system banner is debounced.
		timer = setTimeout(() => {
			timer = null;
			if (win !== getWindow() || win.isDestroyed() || !inBackground(win)) return;
			notice = new Notification(payload);
			notice.on('click', showWallet);
			notice.on('failed', (_event, error) => console.error('XLN_NOTIFICATION_FAILED', error));
			notice.show();
		}, 250);
	});
	function clearNotice() {
		clearTimeout(timer);
		timer = null;
		notice?.close();
		notice = null;
	}
	// Normal window close hides the renderer. Only actual window loss gets
	// here. Keep the tray alive so the user can reopen at the manual gate.
	app.on('window-all-closed', () => {
		if (isExiting() || tray.isDestroyed()) return;
		clearNotice();
		unread = null;
		refresh(true);
	});
	app.on('browser-window-created', () => {
		// Reopening clears only the stopped label. Read state belongs to the wallet.
		if (unread === null) refresh();
	});
	app.on('will-quit', () => {
		clearNotice();
		tray.destroy();
	});
	return tray;
}

module.exports = { walletActions, installWalletTray, trayStatus, unreadUpdate };
