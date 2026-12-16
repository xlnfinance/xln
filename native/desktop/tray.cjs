const { app, dialog, ipcMain, Menu, nativeImage, Notification, Tray } = require('electron');
const { paymentNotification } = require('./security.cjs');

// This menu never opens a wallet on the user's behalf. At login even the
// renderer stays unloaded until the user chooses Open or follows a link.
function loginMenuItem() {
	return {
		label: 'Start XLN at login (locked)',
		type: 'checkbox',
		checked: app.getLoginItemSettings().openAtLogin,
		click: item => {
			try {
				app.setLoginItemSettings({ openAtLogin: item.checked });
				const actual = app.getLoginItemSettings();
				item.checked = actual.openAtLogin;
				if (actual.status === 'requires-approval') {
					dialog.showErrorBox('XLN needs approval', 'Allow XLN in System Settings → General → Login Items.');
				}
			} catch (error) {
				item.checked = app.getLoginItemSettings().openAtLogin;
				dialog.showErrorBox('XLN could not change login settings', error.message);
			}
		},
	};
}

function installWalletTray({ iconPath, baseUrl, getWindow, showWallet }) {
	const mac = process.platform === 'darwin';
	const tray = new Tray(mac ? nativeImage.createEmpty() : nativeImage.createFromPath(iconPath));
	const menu = Menu.buildFromTemplate([
		{ label: 'Open XLN', click: showWallet },
		{ label: 'Hide wallet', click: () => getWindow()?.hide() },
		{ type: 'separator' },
		...(mac && app.isPackaged ? [loginMenuItem()] : []),
		{ label: 'Quit XLN…', click: () => app.quit() },
	]);
	tray.setContextMenu(menu);
	if (!mac) tray.on('click', showWallet);

	let unread = 0;
	let notice = null;
	let timer = null;
	function refresh() {
		const payload = unread ? paymentNotification(unread) : null;
		if (mac) tray.setTitle(unread ? `XLN · ${unread}` : 'XLN');
		tray.setToolTip(payload?.body ?? 'Open XLN');
		if (!payload || !Notification.isSupported()) return;
		notice?.close();
		notice = new Notification(payload);
		notice.on('click', showWallet);
		notice.on('failed', (_event, error) => console.error('XLN_NOTIFICATION_FAILED', error));
		notice.show();
	}
	refresh();
	ipcMain.on('xln-desktop-payment-received', event => {
		const win = getWindow();
		if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) return;
		if (!event.senderFrame.url.startsWith(baseUrl + '/') || (win.isVisible() && win.isFocused())) return;
		unread++;
		// One native update for a burst of committed receipts, no idle polling.
		timer ??= setTimeout(() => {
			timer = null;
			refresh();
		}, 250);
	});
	app.on('browser-window-focus', (_event, win) => {
		if (win !== getWindow() || !unread) return;
		unread = 0;
		clearTimeout(timer);
		timer = null;
		notice?.close();
		notice = null;
		refresh();
	});
	app.on('will-quit', () => {
		clearTimeout(timer);
		tray.destroy();
	});
	return tray;
}

module.exports = { installWalletTray };
